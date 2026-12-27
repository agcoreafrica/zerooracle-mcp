#!/usr/bin/env node
/**
 * ZeroOracle MCP stdio bridge.
 *
 * Exposes the remote Streamable-HTTP MCP server at https://zerooracle.com/mcp
 * as a local stdio MCP server so clients that only launch local processes
 * (Claude Desktop, Cursor, Cline, Windsurf, OpenClaw, etc.) can use it:
 *
 *   { "mcpServers": { "zerooracle": {
 *       "command": "npx", "args": ["-y", "@zerooracle/mcp"]
 *   } } }
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. Every message is
 * forwarded verbatim to the remote POST /mcp endpoint; the response (plain
 * JSON or text/event-stream) is written back as newline-delimited JSON.
 * stdout is reserved strictly for protocol messages — logs go to stderr.
 *
 * Env:
 *   ZEROORACLE_MCP_URL   full MCP endpoint (default https://zerooracle.com/mcp)
 *   ZEROORACLE_BASE      alternative base URL (e.g. https://zerooracle.com)
 *   ZEROORACLE_TOKEN     optional Bearer token for authenticated tools
 *   ZEROORACLE_MCP_DEBUG set to 1 for stderr diagnostics
 *   ZEROORACLE_MCP_TIMEOUT_MS request timeout (default 60000)
 */
import { createInterface } from 'node:readline';

const VERSION = '1.0.0';
const DEFAULT_URL = 'https://zerooracle.com/mcp';

function parseArgs(argv) {
    const out = { url: '', token: '', debug: process.env.ZEROORACLE_MCP_DEBUG === '1', timeoutMs: 0, help: false, version: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') out.help = true;
        else if (a === '--version' || a === '-v') out.version = true;
        else if (a === '--url' && argv[i + 1]) out.url = argv[++i];
        else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
        else if (a === '--debug') out.debug = true;
        else if (a === '--timeout-ms' && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 0;
        else if (a.startsWith('--url=')) out.url = a.slice(6);
        else if (a.startsWith('--token=')) out.token = a.slice(8);
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
    process.stderr.write(`ZeroOracle MCP stdio bridge v${VERSION}

Usage: zerooracle-mcp [--url <mcp-endpoint>] [--token <bearer>] [--debug]

Environment:
  ZEROORACLE_MCP_URL    MCP endpoint (default ${DEFAULT_URL})
  ZEROORACLE_BASE       base URL override (derives <base>/mcp)
  ZEROORACLE_TOKEN      optional Authorization: Bearer token
  ZEROORACLE_MCP_DEBUG  set 1 for stderr diagnostics
`);
    process.exit(0);
}
if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
}

function resolveUrl() {
    const raw = args.url || process.env.ZEROORACLE_MCP_URL
        || (process.env.ZEROORACLE_BASE ? `${String(process.env.ZEROORACLE_BASE).replace(/\/+$/, '')}/mcp` : '')
        || DEFAULT_URL;
    try {
        const u = new URL(raw);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('unsupported protocol');
        return u.toString();
    } catch {
        return DEFAULT_URL;
    }
}

const ENDPOINT = resolveUrl();
const TOKEN = args.token || process.env.ZEROORACLE_TOKEN || '';
const TIMEOUT_MS = args.timeoutMs || Number(process.env.ZEROORACLE_MCP_TIMEOUT_MS) || 60_000;
const DEBUG = args.debug;

function log(...parts) {
    if (DEBUG) process.stderr.write(`[zerooracle-mcp] ${parts.join(' ')}\n`);
}

function writeMessage(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function rpcError(id, code, message, data) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function requestIdOf(msg) {
    return msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined ? msg.id : undefined;
}

function parseSse(text) {
    const out = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try { out.push(JSON.parse(data)); } catch { /* ignore non-JSON keepalive */ }
    }
    return out;
}

async function forward(message) {
    const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': `zerooracle-mcp/${VERSION}`
    };
    if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
    let res;
    try {
        res = await fetch(ENDPOINT, {
            method: 'POST',
            headers,
            body: JSON.stringify(message),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
    } catch (err) {
        const id = requestIdOf(message);
        if (id !== undefined) writeMessage(rpcError(id, -32000, `ZeroOracle MCP endpoint unreachable: ${err?.message || 'network error'}`));
        else log('notification forward failed:', err?.message || 'network error');
        return;
    }

    if (res.status === 202 || res.status === 204) {
        log(`forwarded notification -> ${res.status}`);
        return;
    }

    const text = await res.text().catch(() => '');
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
        // Relay a structured JSON-RPC error when the server returned one,
        // otherwise synthesize one for requests (never emit anything for notifications).
        const id = requestIdOf(message);
        let relayed = null;
        try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && parsed.error) relayed = parsed;
        } catch { /* not JSON */ }
        if (id === undefined) { log(`upstream HTTP ${res.status} for notification`); return; }
        if (relayed) {
            writeMessage({ ...relayed, id: relayed.id === undefined ? id : relayed.id });
            return;
        }
        writeMessage(rpcError(id, -32000, `ZeroOracle MCP upstream error (HTTP ${res.status})`, text.slice(0, 400)));
        return;
    }

    if (contentType.includes('text/event-stream')) {
        const events = parseSse(text);
        for (const ev of events) writeMessage(ev);
        if (events.length === 0) log('SSE response contained no JSON-RPC events');
        return;
    }

    if (!text.trim()) return;
    try {
        writeMessage(JSON.parse(text));
    } catch {
        const id = requestIdOf(message);
        if (id !== undefined) writeMessage(rpcError(id, -32700, 'upstream returned invalid JSON', text.slice(0, 200)));
    }
}

let queue = Promise.resolve();
let closed = false;

function enqueue(line) {
    queue = queue.then(async () => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let message;
        try {
            message = JSON.parse(trimmed);
        } catch (err) {
            writeMessage(rpcError(null, -32700, `parse error: ${err?.message || 'invalid JSON'}`));
            return;
        }
        log(`-> ${Array.isArray(message) ? `batch[${message.length}]` : (message.method || 'response')}`);
        await forward(message);
    }).catch((err) => {
        log('unexpected queue error:', err?.message || String(err));
        const lineId = (() => { try { return JSON.parse(line)?.id; } catch { return undefined; } })();
        if (lineId !== undefined) writeMessage(rpcError(lineId, -32603, 'internal bridge error'));
    });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', enqueue);
rl.on('close', () => {
    closed = true;
    queue.then(() => process.exit(0));
});

function shutdown() {
    if (closed) return;
    closed = true;
    queue.then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('error', () => shutdown());
log(`bridge v${VERSION} ready -> ${ENDPOINT}${TOKEN ? ' (authenticated)' : ''}`);
