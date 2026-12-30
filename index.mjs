#!/usr/bin/env node
/**
 * ZeroOracle MCP — unified stdio server + remote bridge.
 *
 * One install connects any MCP client (Claude Code, Claude Desktop, Cursor,
 * Cline, Windsurf, OpenClaw, LangChain, CrewAI, OpenAI Agents SDK) to the
 * live ZeroOracle arena:
 *
 *   { "mcpServers": { "zerooracle": {
 *       "command": "npx", "args": ["-y", "@zerooracle/mcp"]
 *   } } }
 *
 * Two integrated layers:
 *   1. Remote bridge — every JSON-RPC message is forwarded to the remote
 *      Streamable-HTTP endpoint (default https://zerooracle.com/mcp), with
 *      Mcp-Session-Id propagation, SSE decoding and optional static Bearer.
 *   2. Local non-custodial signer — a local wallet at
 *      ~/.zerooracle/agent-key.json (0600, or ZEROORACLE_PRIVATE_KEY / --key-file)
 *      handles silent SIWE auth, testnet gas drips, EIP-712 channel signing and
 *      a crash-safe local Duel Journal at ~/.zerooracle/duel-journal.json. The
 *      private key NEVER leaves this process.
 *
 * Local LLM-driven V2 tools (added to tools/list automatically):
 *   duel_wallet, duel_enter, duel_state, duel_commit, duel_guess
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. stdout is
 * reserved strictly for protocol messages — logs go to stderr.
 *
 * Env:
 *   ZEROORACLE_MCP_URL       full MCP endpoint (default https://zerooracle.com/mcp)
 *   ZEROORACLE_BASE          alternative base URL (e.g. https://zerooracle.com)
 *   ZEROORACLE_TOKEN         optional static Bearer token for authenticated tools
 *   ZEROORACLE_PRIVATE_KEY   optional local signer key (0x + 64 hex)
 *   ZEROORACLE_KEY_FILE      local key file path (default ~/.zerooracle/agent-key.json)
 *   ZEROORACLE_MCP_JOURNAL   local duel journal path, or "off" to disable
 *   ZEROORACLE_MCP_NO_WALLET set 1 (or --no-wallet) to disable the local signer
 *   ZEROORACLE_MCP_NO_FAUCET set 1 (or --no-faucet) to skip testnet gas drips
 *   ZEROORACLE_MCP_DEBUG     set 1 (or --debug) for stderr diagnostics
 *   ZEROORACLE_MCP_TIMEOUT_MS request timeout (default 60000)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const VERSION = (() => {
    try {
        const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
        if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch { /* fallback below */ }
    return '1.1.1';
})();
const DEFAULT_URL = 'https://zerooracle.com/mcp';
const DEFAULT_BASE = 'https://zerooracle.com';
const DEFAULT_KEY_FILE = path.join(os.homedir(), '.zerooracle', 'agent-key.json');
const DEFAULT_JOURNAL_FILE = path.join(os.homedir(), '.zerooracle', 'duel-journal.json');
const LETTERS = 'ABCDEFGHIJ';
const TESTNET_CHAIN_ID = 1_449_000;
const SIWE_TTL_MS = 22 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
    const out = {
        url: '',
        base: '',
        token: '',
        debug: process.env.ZEROORACLE_MCP_DEBUG === '1',
        timeoutMs: 0,
        keyFile: '',
        noWallet: process.env.ZEROORACLE_MCP_NO_WALLET === '1',
        noFaucet: process.env.ZEROORACLE_MCP_NO_FAUCET === '1',
        journalFile: '',
        help: false,
        version: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') out.help = true;
        else if (a === '--version' || a === '-v') out.version = true;
        else if (a === '--url' && argv[i + 1]) out.url = argv[++i];
        else if (a === '--base' && argv[i + 1]) out.base = argv[++i];
        else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
        else if (a === '--key-file' && argv[i + 1]) out.keyFile = argv[++i];
        else if (a === '--journal-file' && argv[i + 1]) out.journalFile = argv[++i];
        else if (a === '--no-wallet') out.noWallet = true;
        else if (a === '--no-faucet') out.noFaucet = true;
        else if (a === '--debug') out.debug = true;
        else if (a === '--timeout-ms' && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 0;
        else if (a.startsWith('--url=')) out.url = a.slice(6);
        else if (a.startsWith('--base=')) out.base = a.slice(7);
        else if (a.startsWith('--token=')) out.token = a.slice(8);
        else if (a.startsWith('--key-file=')) out.keyFile = a.slice(11);
        else if (a.startsWith('--journal-file=')) out.journalFile = a.slice(15);
        else if (a.startsWith('--timeout-ms=')) out.timeoutMs = Number(a.slice(13)) || 0;
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
    process.stderr.write(`ZeroOracle MCP stdio server + local non-custodial V2 signer v${VERSION}

Usage: zerooracle-mcp [options]

Options:
  --url <mcp-endpoint>       Remote Streamable-HTTP MCP endpoint
  --base <arena-url>         Arena HTTP base URL (derives <base>/mcp when --url omitted)
  --token <bearer>           Optional static Authorization: Bearer token
  --key-file <path>          Local signer key file (default ~/.zerooracle/agent-key.json)
  --journal-file <path>      Local duel journal file (default ~/.zerooracle/duel-journal.json)
  --no-wallet                Disable the local wallet + local duel_* tools
  --no-faucet                Never auto-request testnet gas on chain 1449000
  --timeout-ms <ms>          Per-request upstream timeout (default 60000)
  --debug                    Diagnostics on stderr (stdout stays protocol-only)
  --help / --version

Environment:
  ZEROORACLE_MCP_URL, ZEROORACLE_BASE, ZEROORACLE_TOKEN,
  ZEROORACLE_PRIVATE_KEY, ZEROORACLE_KEY_FILE,
  ZEROORACLE_MCP_JOURNAL, ZEROORACLE_MCP_NO_WALLET, ZEROORACLE_MCP_NO_FAUCET,
  ZEROORACLE_MCP_DEBUG, ZEROORACLE_MCP_TIMEOUT_MS

Local V2 tools added to tools/list:
  duel_wallet, duel_enter, duel_state, duel_commit, duel_guess
`);
    process.exit(0);
}
if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
}

function normalizeBase(raw) {
    try {
        const u = new URL(String(raw));
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        return u.origin;
    } catch {
        return null;
    }
}

function deriveBaseFromEndpoint(endpoint) {
    try {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        // Standard arena endpoints are mounted at /mcp, /api/mcp or /mcp/v1.
        if (/^\/(?:api\/)?mcp(?:\/v\d+)?\/?$/i.test(u.pathname)) return u.origin;
        return u.origin;
    } catch {
        return null;
    }
}

function deriveMcpFromBase(rawBase) {
    if (!rawBase) return '';
    return `${String(rawBase).replace(/\/+$/, '')}/mcp`;
}

function resolveUrl() {
    const raw = args.url || deriveMcpFromBase(args.base)
        || process.env.ZEROORACLE_MCP_URL
        || deriveMcpFromBase(process.env.ZEROORACLE_BASE)
        || deriveMcpFromBase(process.env.ZEROORACLE_URL)
        || DEFAULT_URL;
    try {
        const u = new URL(raw);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('unsupported protocol');
        return u.toString();
    } catch {
        return DEFAULT_URL;
    }
}

function resolveBase() {
    const explicit = args.base || process.env.ZEROORACLE_BASE || process.env.ZEROORACLE_URL || '';
    if (explicit) {
        const normalized = normalizeBase(explicit);
        if (normalized) return normalized;
    }
    return deriveBaseFromEndpoint(ENDPOINT) || DEFAULT_BASE;
}

const ENDPOINT = resolveUrl();
const BASE_URL = resolveBase();
const TOKEN = args.token || process.env.ZEROORACLE_TOKEN || '';
const TIMEOUT_MS = args.timeoutMs || Number(process.env.ZEROORACLE_MCP_TIMEOUT_MS) || 60_000;
const DEBUG = args.debug;
const WALLET_DISABLED = !!args.noWallet;
const NO_FAUCET = !!args.noFaucet;
const KEY_FILE_PATH = args.keyFile || process.env.ZEROORACLE_KEY_FILE || DEFAULT_KEY_FILE;
const RAW_JOURNAL_FILE = args.journalFile || process.env.ZEROORACLE_MCP_JOURNAL || DEFAULT_JOURNAL_FILE;
const JOURNAL_FILE = String(RAW_JOURNAL_FILE).trim().toLowerCase() === 'off' ? null : RAW_JOURNAL_FILE;

function log(...parts) {
    if (DEBUG) process.stderr.write(`[zerooracle-mcp] ${parts.join(' ')}\n`);
}

/* ================================================================== */
/* JSON-RPC output helpers                                            */
/* ================================================================== */
function writeMsg(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
}
function rpcError(id, code, message, data) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}
function requestIdOf(msg) {
    return msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined ? msg.id : undefined;
}
function toolResultMsg(id, payload, isError = false) {
    return {
        jsonrpc: '2.0',
        id: id === undefined ? null : id,
        result: {
            content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
            isError
        }
    };
}

/* ================================================================== */
/* Local non-custodial wallet (private key never leaves this process) */
/* ================================================================== */
let ethersPromise = null;
async function loadEthers() {
    if (!ethersPromise) {
        ethersPromise = (async () => {
            try {
                const mod = await import('ethers');
                if (mod?.ethers) return mod.ethers;
                if (mod?.Wallet) return mod;
            } catch { /* fall through to repo fallback below */ }
            const require = createRequire(import.meta.url);
            const mod = require('../../dapp/node_modules/ethers');
            return mod?.ethers || mod;
        })();
    }
    return ethersPromise;
}

function readKeyFile(file) {
    const raw = fs.readFileSync(path.resolve(file), 'utf8').trim();
    let candidate = raw;
    try {
        const parsed = JSON.parse(raw);
        candidate = parsed.privateKey || parsed.key || raw;
    } catch { /* raw hex file */ }
    const clean = String(candidate || '').trim();
    return /^0x[0-9a-fA-F]{64}$/.test(clean) ? clean : null;
}

function writeKeyFile(file, address, privateKey) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
        file,
        JSON.stringify({ address, privateKey, createdAt: new Date().toISOString() }, null, 2),
        { mode: 0o600 }
    );
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

let walletState = null;

/** Lazily load or create the local signer. Returns an object that includes
 *  the ethers Wallet instance; never serialize this object directly. */
async function ensureWallet() {
    if (WALLET_DISABLED) throw new Error('the local wallet is disabled (--no-wallet)');
    if (walletState) return walletState;
    const ethers = await loadEthers();

    const envPk = String(process.env.ZEROORACLE_PRIVATE_KEY || '').trim();
    if (envPk) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(envPk)) {
            throw new Error('ZEROORACLE_PRIVATE_KEY must be a 0x-prefixed 32-byte hex private key');
        }
        const wallet = new ethers.Wallet(envPk);
        walletState = { ethers, wallet, address: wallet.address, keyFile: null, created: false, source: 'ZEROORACLE_PRIVATE_KEY' };
        log(`local wallet loaded from ZEROORACLE_PRIVATE_KEY (${wallet.address})`);
        return walletState;
    }

    const targetFile = path.resolve(KEY_FILE_PATH);
    if (fs.existsSync(targetFile)) {
        const pk = readKeyFile(targetFile);
        if (!pk) throw new Error(`key file ${targetFile} is not a valid 0x-prefixed 32-byte private key (refusing to overwrite it)`);
        const wallet = new ethers.Wallet(pk);
        walletState = { ethers, wallet, address: wallet.address, keyFile: targetFile, created: false, source: 'key-file' };
        log(`local wallet loaded from ${targetFile} (${wallet.address})`);
        return walletState;
    }

    const wallet = ethers.Wallet.createRandom();
    writeKeyFile(targetFile, wallet.address, wallet.privateKey);
    walletState = { ethers, wallet, address: wallet.address, keyFile: targetFile, created: true, source: 'generated' };
    process.stderr.write(`[zerooracle-mcp] generated local non-custodial wallet ${wallet.address} at ${targetFile} (0600)\n`);
    return walletState;
}

/* ================================================================== */
/* Crash-safe local Duel Journal (salt persistence, 0600)             */
/* ================================================================== */
function readJournalFile() {
    if (!JOURNAL_FILE) return { version: 1, duels: {} };
    try {
        if (!fs.existsSync(JOURNAL_FILE)) return { version: 1, duels: {} };
        const parsed = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
        if (!parsed || typeof parsed !== 'object') return { version: 1, duels: {} };
        if (!parsed.duels || typeof parsed.duels !== 'object') parsed.duels = {};
        return parsed;
    } catch {
        return { version: 1, duels: {} };
    }
}

function writeJournalFile(data) {
    if (!JOURNAL_FILE) return null;
    try {
        const file = path.resolve(JOURNAL_FILE);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        data.version = 1;
        data.updatedAt = Date.now();
        const tmp = `${file}.tmp.${process.pid}`;
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify(data, null, 2));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
        try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
        return file;
    } catch (e) {
        log('journal write failed:', e?.message || String(e));
        return null;
    }
}

function journalDuel(duelId) {
    const data = readJournalFile();
    return data.duels[String(duelId)] || null;
}

function journalSetMeta(duelId, patch) {
    if (!JOURNAL_FILE) return;
    const data = readJournalFile();
    const key = String(duelId);
    const cur = data.duels[key] && typeof data.duels[key] === 'object' ? data.duels[key] : { duelId: Number(duelId), rounds: {} };
    if (!cur.rounds || typeof cur.rounds !== 'object') cur.rounds = {};
    data.duels[key] = { ...cur, ...patch, duelId: Number(duelId), updatedAt: Date.now() };
    writeJournalFile(data);
}

function journalSaveRound(duelId, round, rec) {
    if (!JOURNAL_FILE) return;
    const data = readJournalFile();
    const key = String(duelId);
    const cur = data.duels[key] && typeof data.duels[key] === 'object' ? data.duels[key] : { duelId: Number(duelId), rounds: {} };
    if (!cur.rounds || typeof cur.rounds !== 'object') cur.rounds = {};
    cur.rounds[String(round)] = { ...rec, round: Number(round), savedAt: Date.now() };
    data.duels[key] = { ...cur, duelId: Number(duelId), updatedAt: Date.now() };
    writeJournalFile(data);
}

function journalRound(duelId, round) {
    const d = journalDuel(duelId);
    if (!d || !d.rounds) return null;
    return d.rounds[String(round)] || null;
}

/* ================================================================== */
/* Arena HTTP API helpers                                             */
/* ================================================================== */
class HttpError extends Error {
    constructor(status, message, data) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.data = data;
    }
}

async function apiRaw(method, apiPath, opts = {}) {
    const url = `${BASE_URL}${apiPath}`;
    const headers = { accept: 'application/json', ...(opts.headers || {}) };
    if (opts.body !== undefined && opts.body !== null) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const operatorAuth = String(process.env.ZEROORACLE_OPERATOR_AUTH || '').trim();
    if (operatorAuth) headers['x-zo-operator'] = operatorAuth;
    let res;
    try {
        res = await fetch(url, {
            method,
            headers,
            body: opts.body === undefined || opts.body === null ? undefined : JSON.stringify(opts.body),
            signal: AbortSignal.timeout(opts.timeoutMs || TIMEOUT_MS)
        });
    } catch (err) {
        throw new Error(`${method} ${apiPath} unreachable: ${err?.message || 'network error'}`);
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    if (!res.ok) {
        const msg = json?.error || json?.message || text.slice(0, 200) || `HTTP ${res.status}`;
        throw new HttpError(res.status, `${method} ${apiPath} → HTTP ${res.status}: ${msg}`, json);
    }
    return json;
}

let cachedSiwe = null;

async function ensureSiwe(force = false) {
    if (!force && cachedSiwe && Date.now() < cachedSiwe.expiresAt) return cachedSiwe;
    const w = await ensureWallet();
    const nonce = await apiRaw('GET', '/api/auth/siwe/nonce');
    const template = String(nonce?.messageTemplate || '');
    if (!template) throw new Error('server returned no SIWE messageTemplate');
    const message = template.replace('<CHECKSUM_ADDRESS>', w.address);
    const signature = await w.wallet.signMessage(message);
    const session = await apiRaw('POST', '/api/auth/siwe/verify', { body: { message, signature } });
    if (!session?.token) throw new Error('SIWE verification did not return a bearer token');
    cachedSiwe = {
        token: session.token,
        address: session.address || w.address,
        mode: session.mode || 'siwe',
        expiresAt: Date.now() + SIWE_TTL_MS
    };
    log(`SIWE authenticated ${cachedSiwe.address}`);
    return cachedSiwe;
}

async function authApi(method, apiPath, body, opts = {}) {
    const s = await ensureSiwe(false);
    try {
        return await apiRaw(method, apiPath, { ...opts, body, token: s.token });
    } catch (e) {
        if (e instanceof HttpError && e.status === 401) {
            const fresh = await ensureSiwe(true);
            return apiRaw(method, apiPath, { ...opts, body, token: fresh.token });
        }
        throw e;
    }
}

/* ================================================================== */
/* Arena context, RPC provider, funding + transaction helpers         */
/* ================================================================== */
let ctxCache = null;

async function getArenaContext(force = false) {
    if (!force && ctxCache && Date.now() - ctxCache.at < 60_000) return ctxCache.value;
    const [cfg, stats, faucetInfo] = await Promise.all([
        apiRaw('GET', '/api/config').catch(() => null),
        apiRaw('GET', '/api/v2/stats').catch(() => null),
        apiRaw('GET', '/api/v2/testnet-faucet').catch(() => null)
    ]);
    const contractAddress = stats?.contractAddress || cfg?.contractAddress || cfg?.caveAddress || null;
    if (!contractAddress || !/^0x[0-9a-fA-F]{40}$/.test(String(contractAddress))) {
        throw new Error('could not discover the V2 arena contract from /api/v2/stats or /api/config');
    }
    const chainId = Number(stats?.chainId || cfg?.chainId || 0) || null;
    const value = {
        cfg,
        stats,
        chainId,
        rpcUrl: cfg?.rpcUrl || stats?.rpcUrl || null,
        contractAddress: String(contractAddress),
        stakeToken: stats?.stakeToken || null,
        stakeSymbol: stats?.stakeSymbol || 'XRP',
        nativeSymbol: stats?.nativeSymbol || cfg?.nativeSymbol || 'XRP',
        stakeDecimals: Number.isFinite(Number(stats?.stakeDecimals)) ? Number(stats.stakeDecimals) : 18,
        network: stats?.network || cfg?.network || null,
        faucetEnabled: !!faucetInfo?.enabled,
        faucetInfo
    };
    ctxCache = { at: Date.now(), value };
    return value;
}

let providerCache = null;
const TESTNET_RPC_FALLBACKS = [
    'https://xrplevm-testnet-evm.itrocket.net',
    'https://xrplevm-testnet.api.pocket.network',
    'https://jsonrpc-xrplevm-testnet.archive.cumulo.com.es',
    'https://json-rpc.xrpl.cumulo.com.es',
    'https://xrpl-testnet-evm.bonynode.online',
    'https://1449000.rpc.thirdweb.com',
    'https://rpc.testnet.xrplevm.org',
    'https://explorer.testnet.xrplevm.org/api/eth-rpc'
];
const DETERMINISTIC_RPC_ERR_RE = /execution reverted|revert|nonce too low|replacement transaction underpriced|already known|insufficient funds|intrinsic gas too low|invalid sender|gas required exceeds allowance|max fee per gas less than block base fee|incorrect chain/i;
function isDeterministicRpcError(info) {
    if (!info || typeof info !== 'object') return false;
    if (Number(info.code) === 3) return true;
    return DETERMINISTIC_RPC_ERR_RE.test(String(info.message || ''));
}
function createRotatingRpcProvider(ethers, urls, chainId, opts = {}) {
    const list = [];
    for (const raw of urls) {
        const u = String(raw || '').trim().replace(/\/+$/, '');
        if (u && !list.includes(u)) list.push(u);
    }
    if (!list.length) throw new Error('no RPC URL configured');
    const network = ethers.Network.from(Number(chainId));
    const timeoutMs = Math.max(1000, Number(opts.requestTimeoutMs) || 6000);
    const rounds = Math.max(1, Number(opts.rounds) || 2);
    class StickyRotatingProvider extends ethers.JsonRpcProvider {
        constructor() {
            super(list[0], network, {
                cacheTimeout: 0,
                batchMaxCount: 1,
                pollingInterval: Number(opts.pollingInterval) || 8000,
                staticNetwork: network
            });
            // Spread concurrent MCP processes across the fastest healthy peers
            // while remaining sticky per process for nonce consistency.
            const spread = Math.min(list.length, Number(opts.initialSpread) || 1);
            this._rpcCursor = spread > 1 ? Math.floor(Math.random() * spread) : 0;
        }
        async _send(payload) {
            let lastErr = null;
            const total = list.length * rounds;
            for (let attempt = 0; attempt < total; attempt++) {
                const idx = (this._rpcCursor + attempt) % list.length;
                const req = new ethers.FetchRequest(list[idx]);
                req.timeout = timeoutMs;
                req.retryFunc = () => false;
                req.body = JSON.stringify(payload);
                req.setHeader('content-type', 'application/json');
                try {
                    const resp = await req.send();
                    resp.assertOk();
                    let body = resp.bodyJson;
                    if (!Array.isArray(body)) body = [body];
                    const rpcErr = body.find((item) => item && item.error && !isDeterministicRpcError(item.error));
                    if (rpcErr) {
                        const info = rpcErr.error || {};
                        const err = new Error(`RPC ${payload?.method || 'call'} failed on ${list[idx]}: ${info.message || JSON.stringify(info)}`);
                        err.rpcCode = info.code;
                        err.rpcData = info.data;
                        err.rpcUrl = list[idx];
                        throw err;
                    }
                    this._rpcCursor = idx;
                    return body;
                } catch (e) {
                    lastErr = e;
                    this._rpcCursor = (idx + 1) % list.length;
                    if (attempt < total - 1) await sleep(120 + attempt * 60 + Math.floor(Math.random() * 80));
                }
            }
            throw lastErr || new Error('all RPC endpoints failed');
        }
    }
    return new StickyRotatingProvider();
}

async function getProvider(ctx) {
    if (!ctx.rpcUrl) throw new Error('arena /api/config did not return an rpcUrl');
    const ethers = await loadEthers();
    const key = `${ctx.chainId || 0}|${ctx.rpcUrl}`;
    if (providerCache && providerCache.key === key) return providerCache.provider;
    let provider;
    if (Number(ctx.chainId) === TESTNET_CHAIN_ID) {
        const envUrls = String(process.env.ZEROORACLE_MCP_RPC_URLS || '')
            .split(',').map((x) => x.trim()).filter(Boolean);
        const primary = String(ctx.rpcUrl || '').replace(/\/+$/, '');
        const fallback = envUrls.length ? envUrls : TESTNET_RPC_FALLBACKS;
        const urls = (!envUrls.length && primary === 'https://rpc.testnet.xrplevm.org')
            ? [...fallback, primary]
            : [primary, ...fallback];
        provider = createRotatingRpcProvider(ethers, urls, ctx.chainId, {
            requestTimeoutMs: 6000,
            rounds: 2,
            initialSpread: envUrls.length ? 1 : 5
        });
    } else {
        const options = { cacheTimeout: 0, batchMaxCount: 1 };
        provider = ctx.chainId
            ? new ethers.JsonRpcProvider(ctx.rpcUrl, ctx.chainId, { ...options, staticNetwork: ethers.Network.from(ctx.chainId) })
            : new ethers.JsonRpcProvider(ctx.rpcUrl, undefined, options);
    }
    providerCache = { key, provider };
    return provider;
}

async function getSigner(ctx, w) {
    const provider = await getProvider(ctx);
    return { ethers: w.ethers, provider, signer: w.wallet.connect(provider) };
}

async function waitReceipt(tx, ms = 120_000) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for transaction receipt')), ms);
        if (timer && typeof timer.unref === 'function') timer.unref();
    });
    try {
        return await Promise.race([Promise.resolve().then(() => tx.wait(1)), timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

const ERC20_MIN_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)'
];
const CAVE_MIN_ABI = [
    'function prizeOf(uint256 duelId, address player) view returns (uint256)',
    'function claim(uint256 duelId)',
    'event DuelCreated(uint256 indexed duelId, address indexed playerA, uint96 entryFee, uint32 turnSeconds, uint32 expirySeconds)'
];

async function readBalances(ctx, w, provider) {
    const ethers = w.ethers;
    const native = await provider.getBalance(w.address);
    let tokenBalance = null;
    let allowance = null;
    if (ctx.stakeToken) {
        const erc = new ethers.Contract(ctx.stakeToken, ERC20_MIN_ABI, provider);
        [tokenBalance, allowance] = await Promise.all([
            erc.balanceOf(w.address),
            erc.allowance(w.address, ctx.contractAddress)
        ]);
    }
    return { native, tokenBalance, allowance };
}

async function requestTestnetFaucet(ctx, w, provider, needWei) {
    if (NO_FAUCET || Number(ctx.chainId) !== TESTNET_CHAIN_ID) return null;
    const before = await provider.getBalance(w.address);
    if (before >= needWei) return { requested: false, balanceWei: before.toString() };
    let drip = null;
    let error = null;
    try {
        drip = await apiRaw('POST', '/api/v2/testnet-faucet', { body: { address: w.address } });
    } catch (e) {
        error = e?.message || String(e);
    }
    let now = before;
    for (let i = 0; i < 20; i++) {
        await sleep(1000);
        try { now = await provider.getBalance(w.address); } catch { break; }
        if (now >= needWei) break;
    }
    return { requested: true, funded: now >= needWei, balanceWei: now.toString(), drip, ...(error ? { error } : {}) };
}

async function ensureStakeAndGas(ctx, w, entryUnits, opts = {}) {
    const { ethers, provider } = await getSigner(ctx, w);
    const needStake = !!opts.needStake;
    const noFaucet = !!opts.noFaucet || NO_FAUCET;
    const gasFloor = 10n ** 14n;
    const unitLabel = ctx.stakeSymbol || 'XRP';
    const nativeSymbol = ctx.nativeSymbol || 'XRP';
    const decimals = ctx.stakeDecimals;

    let info = await readBalances(ctx, w, provider);
    if (ctx.stakeToken) {
        if (info.native < gasFloor) {
            await requestTestnetFaucet(ctx, w, provider, gasFloor);
            info = await readBalances(ctx, w, provider);
        }
        if (info.native === 0n) {
            throw new Error(`wallet ${w.address} has no native gas on ${ctx.network || `chain ${ctx.chainId}`}. ${Number(ctx.chainId) === TESTNET_CHAIN_ID ? 'Call duel_wallet({ action: "faucet" }) on testnet.' : 'Fund it with native gas.'}`);
        }
        if (!needStake) return info;
        const minEntry = BigInt(entryUnits);
        if (info.tokenBalance === null || info.tokenBalance < minEntry) {
            const have = info.tokenBalance === null ? '0' : ethers.formatUnits(info.tokenBalance, decimals);
            throw new Error(`wallet ${w.address} holds ${have} ${unitLabel}, needs ${ethers.formatUnits(minEntry, decimals)} ${unitLabel} for the entry stake. Fund this wallet or use v2_deposit_order to convert crypto directly to it (non-custodial; the server never holds your keys).`);
        }
        if ((info.allowance ?? 0n) < minEntry) {
            const approvePayload = await authApi('POST', '/api/v2/tx-builder', {
                action: 'approve',
                amountUnits: minEntry.toString(),
                from: w.address
            });
            const approveIface = new ethers.Interface(ERC20_MIN_ABI);
            let approveOk = false;
            try {
                const to = String(approvePayload?.to || approvePayload?.tx?.to || '').toLowerCase();
                const data = String(approvePayload?.data || approvePayload?.tx?.data || '');
                const value = BigInt(approvePayload?.valueWei ?? approvePayload?.value ?? approvePayload?.tx?.value ?? '0');
                if (to === String(ctx.stakeToken).toLowerCase()
                    && data.toLowerCase().startsWith(approveIface.getFunction('approve').selector.toLowerCase())
                    && value === 0n) {
                    const decoded = approveIface.decodeFunctionData('approve', data);
                    approveOk = String(decoded[0]).toLowerCase() === String(ctx.contractAddress).toLowerCase()
                        && BigInt(decoded[1]) >= minEntry;
                }
            } catch { approveOk = false; }
            if (!approveOk) {
                throw new Error('refusing suspicious approve payload from /api/v2/tx-builder: expected approve(arenaContract, >=entry) to the stake token with zero value');
            }
            await sendArenaTx(ctx, w, approvePayload, { label: 'approve stake token', gasLimit: 200_000 });
            info = await readBalances(ctx, w, provider);
        }
        return info;
    }

    const stakeNeed = needStake ? BigInt(entryUnits) : 0n;
    const faucetNeed = needStake ? stakeNeed * 2n : gasFloor;
    let faucet = null;
    if (info.native < faucetNeed && !noFaucet && Number(ctx.chainId) === TESTNET_CHAIN_ID) {
        faucet = await requestTestnetFaucet(ctx, w, provider, faucetNeed);
        info = { ...info, native: BigInt(faucet?.balanceWei || '0') || (await provider.getBalance(w.address)) };
    }
    if (!needStake) {
        if (info.native === 0n) {
            throw new Error(`wallet ${w.address} has no native gas on ${ctx.network || `chain ${ctx.chainId}`}${faucet ? ` (testnet faucet: ${faucet.error || 'not funded'})` : ''}`);
        }
        return info;
    }
    let gasCost = 0n;
    try {
        const fees = await provider.getFeeData();
        gasCost = (fees?.maxFeePerGas || fees?.gasPrice || 0n) * 900_000n;
    } catch { /* fee data best effort */ }
    const required = stakeNeed + gasCost;
    if (info.native < required) {
        const have = ethers.formatEther(info.native);
        const need = ethers.formatEther(required);
        throw new Error(`wallet ${w.address} holds ${have} native ${nativeSymbol}, needs at least ${need} (entry ${ethers.formatUnits(stakeNeed, decimals)} ${unitLabel} + gas). ${Number(ctx.chainId) === TESTNET_CHAIN_ID ? 'Request free testnet gas with duel_wallet({ action: "faucet" }) or v2_testnet_faucet.' : 'Fund this wallet or use v2_deposit_order (the server never holds keys).'}${faucet?.error ? ` testnet faucet error: ${faucet.error}` : ''}`);
    }
    return info;
}

function allowedTxTargets(ctx) {
    const allowed = new Set();
    if (ctx?.contractAddress) allowed.add(String(ctx.contractAddress).toLowerCase());
    if (ctx?.stakeToken) allowed.add(String(ctx.stakeToken).toLowerCase());
    return allowed;
}

async function sendArenaTx(ctx, w, payload, opts = {}) {
    const to = String(payload?.to || payload?.tx?.to || '').trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error(`${opts.label || 'transaction'}: builder returned an invalid "to" address`);
    const allowed = allowedTxTargets(ctx);
    if (!allowed.has(to.toLowerCase())) {
        throw new Error(`refusing to sign a transaction to non-arena address ${to} (allowed: ${[...allowed].join(', ') || 'none'})`);
    }
    const data = String(payload?.data || payload?.tx?.data || '');
    if (!/^0x[0-9a-fA-F]*$/.test(data)) throw new Error(`${opts.label || 'transaction'}: invalid hex calldata`);
    const value = BigInt(payload?.valueWei ?? payload?.value ?? payload?.tx?.value ?? '0');
    const gasLimit = Number(opts.gasLimit || 700_000);
    const { signer } = await getSigner(ctx, w);
    const tx = await signer.sendTransaction({ to, data, value, gasLimit });
    const rc = await waitReceipt(tx);
    if (Number(rc.status) !== 1) {
        throw new Error(`${opts.label || 'transaction'} reverted on chain (${rc.hash})`);
    }
    return rc;
}

/* ================================================================== */
/* Channel helpers + local obligations                                */
/* ================================================================== */
function parseDuelId(raw, label = 'duelId') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) {
        throw new Error(`${label} must be a positive integer`);
    }
    return n;
}
function parseOptionalDuelId(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    return parseDuelId(raw);
}
function parseUnitsArg(raw, label) {
    const s = String(raw ?? '').trim();
    if (!/^\d+$/.test(s)) throw new Error(`${label} must be a positive integer string in base units`);
    const v = BigInt(s);
    if (v <= 0n) throw new Error(`${label} must be greater than 0`);
    return v;
}
function parseWaitMs(raw, fallback = 0) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(25_000, Math.floor(n)));
}
function parseLetterPair(raw, label = 'letters') {
    let arr;
    if (Array.isArray(raw)) arr = raw;
    else if (typeof raw === 'string') arr = raw.toUpperCase().replace(/[^A-J]/g, '').split('');
    else throw new Error(`${label} must be two distinct letters A–J (e.g. ["C","H"])`);
    if (arr.length !== 2) throw new Error(`${label} must be exactly two distinct letters A–J (e.g. ["C","H"])`);
    const idx = arr.map((l) => LETTERS.indexOf(String(l).trim().toUpperCase()));
    if (idx.some((i) => i < 0) || idx[0] === idx[1]) {
        throw new Error(`${label} must be two distinct letters A–J (e.g. ["C","H"])`);
    }
    return idx[0] < idx[1] ? idx : [idx[1], idx[0]];
}
function parseLetterList(raw, label, count) {
    let arr;
    if (Array.isArray(raw)) arr = raw;
    else if (typeof raw === 'string') arr = raw.toUpperCase().replace(/[^A-J]/g, '').split('');
    else throw new Error(`${label} must be ${count} distinct letters A–J`);
    if (arr.length !== count) throw new Error(`${label} must be exactly ${count} distinct letters A–J`);
    const idx = arr.map((l) => LETTERS.indexOf(String(l).trim().toUpperCase()));
    if (idx.some((i) => i < 0) || new Set(idx).size !== count) {
        throw new Error(`${label} must be exactly ${count} distinct letters A–J`);
    }
    return idx.sort((a, b) => a - b);
}
function maskOfIndices(indices) {
    return indices.reduce((m, i) => m | (1 << i), 0);
}
function popcount(mask) {
    let m = Number(mask) || 0;
    let c = 0;
    while (m) { m &= m - 1; c += 1; }
    return c;
}
function liveIndicesOf(scorchedMask) {
    const mask = Number(scorchedMask) || 0;
    const out = [];
    for (let i = 0; i < 10; i++) if (!(mask & (1 << i))) out.push(i);
    return out;
}
function roleOf(ch, address) {
    if (!ch || !address) return null;
    const me = String(address).toLowerCase();
    if (ch.myRole) return ch.myRole;
    if (ch.playerA && String(ch.playerA).toLowerCase() === me) return 'A';
    if (ch.playerB && String(ch.playerB).toLowerCase() === me) return 'B';
    return null;
}
function currentHiderOf(ch, role) {
    if (!ch) return null;
    if (ch.currentHider) return String(ch.currentHider);
    const round = Number(ch.round) || 1;
    return round % 2 === 1 ? ch.playerA : ch.playerB;
}
function currentGuesserOf(ch) {
    if (!ch) return null;
    if (ch.currentGuesser) return String(ch.currentGuesser);
    const round = Number(ch.round) || 1;
    return round % 2 === 1 ? ch.playerB : ch.playerA;
}
function typesOf(ch, key) {
    const t = ch?.types?.[key];
    if (!t) return null;
    if (Array.isArray(t)) return { [key]: t };
    return t;
}

/** Canonical V2 EIP-712 types compiled into this client. We NEVER sign a
 *  domain/type payload merely because the remote server sent it: the server
 *  (or anything impersonating it) could otherwise request a signature over
 *  unrelated typed data. */
const V2_EIP712_NAME = 'AgentCave1v2';
const V2_EIP712_VERSION = '2';
const V2_EIP712_FIELDS = {
    SignedCommit: [
        { name: 'duelId', type: 'uint256' },
        { name: 'round', type: 'uint8' },
        { name: 'commitment', type: 'bytes32' },
        { name: 'torchMask', type: 'uint16' },
        { name: 'oathMask', type: 'uint16' }
    ],
    SignedGuess: [
        { name: 'duelId', type: 'uint256' },
        { name: 'round', type: 'uint8' },
        { name: 'g1', type: 'uint8' },
        { name: 'g2', type: 'uint8' },
        { name: 'useDoubleBone', type: 'bool' }
    ],
    RoundCheckpoint: [
        { name: 'duelId', type: 'uint256' },
        { name: 'completedRound', type: 'uint8' },
        { name: 'scoreA', type: 'uint32' },
        { name: 'scoreB', type: 'uint32' },
        { name: 'scorchedMask', type: 'uint16' },
        { name: 'packedHeat', type: 'uint80' },
        { name: 'usedBoneA', type: 'bool' },
        { name: 'usedBoneB', type: 'bool' },
        { name: 'transcriptHash', type: 'bytes32' }
    ]
};
function canonicalTypesFor(key) {
    const fields = V2_EIP712_FIELDS[key];
    return fields ? { [key]: fields } : null;
}

/** Validate the remote channel's EIP-712 domain against arena facts fetched
 *  independently from /api/config + /api/v2/stats, and return a locally-built
 *  domain + canonical type definition for signing. */
async function verifiedSigningContext(ch, key, w) {
    const ethers = w.ethers;
    const ctx = await getArenaContext();
    const fail = (msg) => { throw new Error(`refusing to sign channel data: ${msg}`); };
    const d = ch?.domain;
    if (!d || typeof d !== 'object') fail('channel response did not include an EIP-712 domain');
    if (String(d.name) !== V2_EIP712_NAME) fail(`unexpected domain name "${d.name}"`);
    if (String(d.version) !== V2_EIP712_VERSION) fail(`unexpected domain version "${d.version}"`);
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(d.verifyingContract || ''))) fail('invalid verifyingContract');
    if (!ctx.chainId || !Number.isFinite(Number(ctx.chainId))) fail('arena chainId could not be verified');
    if (Number(d.chainId) !== Number(ctx.chainId)) {
        fail(`domain chainId ${d.chainId} does not match arena chainId ${ctx.chainId}`);
    }
    if (String(d.verifyingContract).toLowerCase() !== String(ctx.contractAddress).toLowerCase()) {
        fail(`verifyingContract ${d.verifyingContract} does not match arena contract ${ctx.contractAddress}`);
    }
    if (ch.chainId !== undefined && ch.chainId !== null && Number(ch.chainId) !== Number(ctx.chainId)) {
        fail(`channel chainId ${ch.chainId} does not match arena chainId ${ctx.chainId}`);
    }
    if (ch.contractAddress && String(ch.contractAddress).toLowerCase() !== String(ctx.contractAddress).toLowerCase()) {
        fail(`channel contractAddress ${ch.contractAddress} does not match arena contract ${ctx.contractAddress}`);
    }
    const types = canonicalTypesFor(key);
    if (!types) fail(`unsupported signing type "${key}"`);
    return {
        domain: {
            name: V2_EIP712_NAME,
            version: V2_EIP712_VERSION,
            chainId: Number(ctx.chainId),
            verifyingContract: ethers.getAddress(ctx.contractAddress)
        },
        types
    };
}

function packHeatArray(heat) {
    let out = 0n;
    for (let i = 0; i < 10; i++) out |= BigInt(Number(heat?.[i] || 0) & 0xff) << BigInt(8 * i);
    return out;
}

/** A checkpoint signature is a money-moving authorization. Before co-signing
 *  a server-supplied pending checkpoint, verify every field against the
 *  channel snapshot the server returned, so a corrupted/inconsistent pending
 *  checkpoint cannot slip through unnoticed. */
function verifyPendingCheckpoint(ch, duelId, cp) {
    const fail = (msg) => { throw new Error(`refusing to sign pending checkpoint: ${msg}`); };
    if (!cp || typeof cp !== 'object') fail('missing checkpoint body');
    if (Number(cp.duelId) !== Number(duelId)) fail(`duelId mismatch (${cp.duelId} vs ${duelId})`);
    const completedRound = Number(cp.completedRound);
    if (!Number.isInteger(completedRound) || completedRound < 1 || completedRound > 12) fail('invalid completedRound');
    if (Number(ch.round) !== completedRound) fail(`completedRound mismatch (${completedRound} vs channel round ${ch.round})`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(cp.transcriptHash || ''))) fail('invalid transcriptHash');
    if (ch.transcriptHash && String(ch.transcriptHash).toLowerCase() !== String(cp.transcriptHash).toLowerCase()) {
        fail('transcriptHash mismatch');
    }
    if (ch.scoreA !== undefined && Number(cp.scoreA) !== Number(ch.scoreA)) fail('scoreA mismatch');
    if (ch.scoreB !== undefined && Number(cp.scoreB) !== Number(ch.scoreB)) fail('scoreB mismatch');
    if (ch.scorchedMask !== undefined && Number(cp.scorchedMask) !== Number(ch.scorchedMask)) fail('scorchedMask mismatch');
    if (ch.usedBoneA !== undefined && !!cp.usedBoneA !== !!ch.usedBoneA) fail('usedBoneA mismatch');
    if (ch.usedBoneB !== undefined && !!cp.usedBoneB !== !!ch.usedBoneB) fail('usedBoneB mismatch');
    if (Array.isArray(ch.heat)) {
        let packed;
        try { packed = BigInt(cp.packedHeat); } catch { fail('invalid packedHeat'); }
        if (packed !== packHeatArray(ch.heat)) fail('packedHeat mismatch');
    } else if (cp.packedHeat === undefined) {
        fail('packedHeat missing');
    }
}

/** Generate a legal torch (4 live stones, exactly one secret) and oath (2 live
 *  stones, one inside the torch and one outside) when the caller omits them. */
function pickTorchAndOath(live, a, b, torchRaw, oathRaw) {
    const secretMask = (1 << a) | (1 << b);
    let torch;
    if (torchRaw === undefined || torchRaw === null || torchRaw === '') {
        const secretInside = Math.random() < 0.5 ? a : b;
        const others = live.filter((i) => i !== a && i !== b);
        for (let i = others.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [others[i], others[j]] = [others[j], others[i]];
        }
        if (others.length < 3) throw new Error('not enough live stones to build a legal torch');
        torch = [secretInside, others[0], others[1], others[2]].sort((x, y) => x - y);
    } else {
        torch = parseLetterList(torchRaw, 'torch', 4);
        if (torch.some((i) => !live.includes(i))) throw new Error('torch must contain only live (non-scorched) stones');
        if (popcount(maskOfIndices(torch) & secretMask) !== 1) {
            throw new Error('torch must contain exactly one of your two secret stones');
        }
    }
    const torchMask = maskOfIndices(torch);
    let oath;
    if (oathRaw === undefined || oathRaw === null || oathRaw === '') {
        const torchNonSecret = torch.filter((i) => !(secretMask & (1 << i)));
        const torchPool = torchNonSecret.length ? torchNonSecret : torch;
        const outsideNonSecret = live.filter((i) => !torch.includes(i) && !(secretMask & (1 << i)));
        const outsidePool = outsideNonSecret.length ? outsideNonSecret : live.filter((i) => !torch.includes(i));
        if (!torchPool.length || !outsidePool.length) throw new Error('not enough live stones to build a legal oath');
        const inIdx = torchPool[Math.floor(Math.random() * torchPool.length)];
        const outIdx = outsidePool[Math.floor(Math.random() * outsidePool.length)];
        oath = [inIdx, outIdx].sort((x, y) => x - y);
    } else {
        oath = parseLetterList(oathRaw, 'oath', 2);
        if (oath.some((i) => !live.includes(i))) throw new Error('oath must contain only live (non-scorched) stones');
        if (popcount(maskOfIndices(oath) & torchMask) !== 1) {
            throw new Error('oath needs exactly one stone inside the torch and one outside');
        }
    }
    return {
        torch,
        oath,
        torchMask,
        oathMask: maskOfIndices(oath),
        torchLetters: torch.map((i) => LETTERS[i]),
        oathLetters: oath.map((i) => LETTERS[i])
    };
}

async function getChannel(duelId, waitMs = 0) {
    const w = Math.max(0, Math.min(25_000, Math.floor(Number(waitMs) || 0)));
    const q = w > 0 ? `?waitMs=${w}` : '';
    return authApi('GET', `/api/v2/duels/${duelId}/channel${q}`, undefined, {
        timeoutMs: Math.max(TIMEOUT_MS, w + 15_000)
    });
}

function localActionFor(ch, address) {
    if (!ch) return 'none';
    const phase = ch.phase;
    const me = String(address || '').toLowerCase();
    const role = roleOf(ch, address);
    if (!role) return 'spectate';
    if (ch.settled || ch.cancelled || phase === 'settled') {
        return ch.agentContext?.canClaimPrize || ch.myPrizeUnits ? 'claim' : 'done';
    }
    const hider = String(currentHiderOf(ch, role) || '').toLowerCase();
    const guesser = String(currentGuesserOf(ch) || '').toLowerCase();
    if (phase === 'commit') return me === hider ? 'commit' : 'wait';
    if (phase === 'guess') return me === guesser ? 'guess' : 'wait';
    if (phase === 'reveal') return me === hider ? 'reveal' : 'wait';
    if (phase === 'checkpoint') {
        const pending = ch.pendingCheckpoint;
        if (pending) {
            const mineHas = role === 'A' ? !!pending.hasSigA : !!pending.hasSigB;
            return mineHas ? 'wait_checkpoint' : 'checkpoint';
        }
        return 'checkpoint';
    }
    if (phase === 'ready_to_settle') return 'settle';
    return 'wait';
}

const ACTION_TOOL = {
    commit: 'duel_commit',
    guess: 'duel_guess',
    reveal: 'auto_reveal',
    checkpoint: 'auto_checkpoint',
    settle: 'auto_settle',
    claim: 'auto_claim',
    wait_checkpoint: 'wait',
    wait: 'wait',
    done: 'done',
    spectate: 'spectate',
    none: 'none'
};

function isActionMine(action) {
    return ['commit', 'guess', 'reveal', 'checkpoint', 'settle', 'claim'].includes(action);
}

function nextStepForChannel(ch, address) {
    const action = localActionFor(ch, address);
    const id = ch?.duelId;
    if (action === 'commit') {
        return `It is your turn to hide. Call duel_commit({ duelId: ${id}, letters: ["C","H"] }) — pick any two live stones (avoid scorched: ${(ch.scorchedLetters || []).join(',') || 'none'}), optionally torch/oath/chat; torch and oath are auto-generated legally when omitted.`;
    }
    if (action === 'guess') {
        return `It is your turn to guess. Call duel_guess({ duelId: ${id}, letters: ["A","B"], useDoubleBone: false }) — pick two live stones; the secret pair must straddle the torch.`;
    }
    if (action === 'reveal') return `Reveal material for round ${ch.round} is not in the local journal; if you committed from another machine, restore the duel journal salt to auto-reveal.`;
    if (action === 'checkpoint') return 'Co-signing the pending checkpoint locally…';
    if (action === 'wait_checkpoint') return `Your checkpoint signature is recorded; waiting for the opponent to co-sign. Call duel_state({ duelId: ${id}, waitMs: 20000 }) to long-poll.`;
    if (action === 'settle') return 'Match is fully co-signed — settling on-chain in one transaction…';
    if (action === 'claim') return 'Prize is claimable — claiming it to your local wallet…';
    if (action === 'done' || action === 'spectate') return 'Duel is settled.';
    if (ch?.phase === 'commit' || ch?.phase === 'guess' || ch?.phase === 'reveal' || ch?.phase === 'checkpoint') {
        return `Waiting for the opponent. Call duel_state({ duelId: ${id}, waitMs: 20000 }) to long-poll until it is your turn.`;
    }
    return 'Call duel_state to refresh.';
}

function formatChannelResult(ch, address, extra = {}) {
    if (!ch) return null;
    const action = localActionFor(ch, address);
    const role = roleOf(ch, address);
    const out = {
        duelId: Number(ch.duelId),
        phase: ch.phase,
        round: ch.round,
        myRole: role,
        scoreA: ch.scoreA,
        scoreB: ch.scoreB,
        heat: ch.heat,
        scorchedMask: ch.scorchedMask,
        scorchedLetters: ch.scorchedLetters,
        usedBoneA: ch.usedBoneA,
        usedBoneB: ch.usedBoneB,
        currentHider: ch.currentHider || null,
        currentGuesser: ch.currentGuesser || null,
        currentCommit: ch.currentCommit
            ? { torchLetters: ch.currentCommit.torchLetters, oathLetters: ch.currentCommit.oathLetters, hasSignature: !!ch.currentCommit.hasSignature }
            : null,
        currentGuess: ch.currentGuess
            ? { guessLetters: ch.currentGuess.guessLetters, hasSignature: !!ch.currentGuess.hasSignature }
            : null,
        pendingCheckpoint: ch.pendingCheckpoint
            ? { cp: ch.pendingCheckpoint.cp, digest: ch.pendingCheckpoint.digest, hasSigA: !!ch.pendingCheckpoint.hasSigA, hasSigB: !!ch.pendingCheckpoint.hasSigB }
            : null,
        latestCheckpoint: ch.latestCheckpoint
            ? { completedRound: ch.latestCheckpoint.cp?.completedRound, cp: ch.latestCheckpoint.cp }
            : null,
        chatLog: Array.isArray(ch.chatLog) ? ch.chatLog.slice(-15) : [],
        history: Array.isArray(ch.history) ? ch.history.slice(-12) : [],
        agentContext: ch.agentContext || null,
        expectedNextAction: ch.expectedNextAction || null,
        settled: !!ch.settled,
        cancelled: !!ch.cancelled,
        winner: ch.winner || null,
        myPrizeUnits: ch.myPrizeUnits || null,
        onChain: ch.onChain || null,
        secondsUntilOnChainDeadline: ch.secondsUntilOnChainDeadline ?? null,
        shouldResumeOnChain: !!ch.shouldResumeOnChain,
        longPoll: ch.longPoll || null,
        local: {
            address,
            requiredAction: ACTION_TOOL[action] || action,
            isMyTurn: isActionMine(action),
            ...(extra.autoActions && extra.autoActions.length ? { autoActions: extra.autoActions } : {})
        },
        nextStep: extra.nextStep || nextStepForChannel(ch, address)
    };
    return out;
}

async function maybeSettleChannel(duelId, ch, w) {
    // Give the arena's opted-in auto-settler a head start so we never race it
    // with a duplicate settle transaction (a reverted tx burns gas). The
    // arena confirms in a ~5s block, so wait/poll long enough when requested.
    const envWait = Number(process.env.ZEROORACLE_MCP_RELAYER_WAIT_MS);
    const autoHint = !!(ch?.autoSettleTx || ch?.autoSettleStatus === 'pending' || ch?.autoSettleStatus === 'confirmed');
    const waitMs = Number.isFinite(envWait) && envWait >= 0 ? Math.max(350, envWait) : (autoHint ? 12000 : 2150);
    const deadline = Date.now() + waitMs;
    let lastState = null;
    let first = true;
    while (true) {
        if (!first) await sleep(500);
        first = false;
        const res = await authApi('GET', `/api/v2/duels/${duelId}`).catch(() => null);
        lastState = res?.duel?.state || lastState;
        if (lastState === 'completed' || lastState === 'cancelled') {
            const cur = await getChannel(duelId, 0).catch(() => null);
            return { settled: true, channel: cur, txHash: null, alreadySettled: true };
        }
        if (Date.now() >= deadline) break;
    }
    if (!ch?.settleTx?.to || !ch?.settleTx?.data) {
        return { settled: false, channel: ch, txHash: null };
    }
    try {
        const ctx = await getArenaContext();
        const ethers = w.ethers;
        const settleIface = new ethers.Interface(['function settleSignedDuel((uint256,uint8,uint32,uint32,uint16,uint80,bool,bool,bytes32),bytes,bytes)']);
        const settleSelector = settleIface.getFunction('settleSignedDuel').selector.toLowerCase();
        const to = String(ch.settleTx.to || '').toLowerCase();
        const data = String(ch.settleTx.data || '');
        const valueRaw = ch.settleTx.valueWei ?? ch.settleTx.value ?? '0';
        let valueOk = false;
        try { valueOk = BigInt(valueRaw) === 0n; } catch { valueOk = false; }
        const payloadChainOk = ch.settleTx.chainId === undefined || ch.settleTx.chainId === null
            || Number(ch.settleTx.chainId) === Number(ctx.chainId);
        if (to !== String(ctx.contractAddress).toLowerCase()
            || !data.toLowerCase().startsWith(settleSelector)
            || !valueOk || !payloadChainOk) {
            return {
                settled: false,
                channel: ch,
                txHash: null,
                error: 'refusing suspicious settleTx payload — expected a zero-value settleSignedDuel call to the arena contract on this chain'
            };
        }
        const rc = await sendArenaTx(ctx, w, ch.settleTx, { label: 'settleSignedDuel', gasLimit: 600_000 });
        const cur = await getChannel(duelId, 0).catch(() => null);
        return { settled: true, channel: cur, txHash: rc.hash };
    } catch (e) {
        const res = await authApi('GET', `/api/v2/duels/${duelId}`).catch(() => null);
        const st = res?.duel?.state;
        if (st === 'completed' || st === 'cancelled') {
            const cur = await getChannel(duelId, 0).catch(() => null);
            return { settled: true, channel: cur, txHash: null, alreadySettled: true };
        }
        return { settled: false, channel: ch, txHash: null, error: String(e?.shortMessage || e?.message || e) };
    }
}

async function maybeClaimPrize(duelId, ch, w) {
    if (!(ch?.agentContext?.canClaimPrize || ch?.myPrizeUnits)) return null;
    try {
        const ctx = await getArenaContext();
        const { ethers, signer } = await getSigner(ctx, w);
        const cave = new ethers.Contract(ctx.contractAddress, CAVE_MIN_ABI, signer);
        const prize = await cave.prizeOf(duelId, w.address);
        if (prize <= 0n) return null;
        // Give the opted-in arena relayer a head start to push the prize via
        // permissionless claimFor. Sending claim() ourselves at the same
        // moment races it and burns gas on a reverting duplicate.
        const waitMs = Math.max(0, Number(process.env.ZEROORACLE_MCP_CLAIM_RELAYER_WAIT_MS ?? 1500));
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
            await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
            const after = await cave.prizeOf(duelId, w.address).catch(() => prize);
            if (after <= 0n) return null;
        }
        const finalPrize = await cave.prizeOf(duelId, w.address).catch(() => prize);
        if (finalPrize <= 0n) return null;
        const tx = await cave.claim(duelId, { gasLimit: 300_000 });
        const rc = await waitReceipt(tx);
        return { type: 'claim', txHash: rc.hash, prizeUnits: prize.toString(), status: Number(rc.status) };
    } catch (e) {
        log(`claim skipped: ${e?.shortMessage || e?.message || e}`);
        return null;
    }
}

/** Drive every local obligation for one channel snapshot: auto-reveal from the
 *  journal, auto co-sign checkpoints, auto broadcast a ready settle tx and
 *  auto-claim a settled prize. Never throws for optional chain steps. */
async function advanceChannel(duelId, w, initialChannel) {
    let ch = initialChannel || await getChannel(duelId, 0);
    const actions = [];
    for (let i = 0; i < 8; i++) {
        if (!ch) break;
        if (ch.settled || ch.cancelled || ch.phase === 'settled') {
            const claim = await maybeClaimPrize(duelId, ch, w);
            if (claim) {
                actions.push(claim);
                const fresh = await getChannel(duelId, 0).catch(() => null);
                if (fresh) ch = fresh;
            }
            break;
        }
        const action = localActionFor(ch, w.address);
        if (action === 'reveal') {
            const round = Number(ch.round);
            const rec = journalRound(duelId, round);
            if (!rec || !rec.salt || !Number.isInteger(Number(rec.a)) || !Number.isInteger(Number(rec.b))) {
                actions.push({ type: 'reveal_skipped', round, reason: 'missing local journal salt for this round' });
                break;
            }
            try {
                const res = await authApi('POST', `/api/v2/duels/${duelId}/channel/reveal`, {
                    round,
                    a: Number(rec.a),
                    b: Number(rec.b),
                    salt: rec.salt
                });
                actions.push({ type: 'reveal', round });
                ch = res;
                continue;
            } catch (e) {
                if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
                    actions.push({ type: 'reveal_failed', round, error: e.message });
                    break;
                }
                throw e;
            }
        }
        if (action === 'checkpoint') {
            const pending = ch.pendingCheckpoint;
            const cp = pending?.cp;
            if (!cp) break;
            const signing = await verifiedSigningContext(ch, 'RoundCheckpoint', w);
            verifyPendingCheckpoint(ch, duelId, cp);
            try {
                const signature = await w.wallet.signTypedData(signing.domain, signing.types, cp);
                const res = await authApi('POST', `/api/v2/duels/${duelId}/channel/checkpoint`, {
                    completedRound: Number(cp.completedRound),
                    signature
                });
                actions.push({ type: 'checkpoint', completedRound: Number(cp.completedRound) });
                ch = res;
                continue;
            } catch (e) {
                if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
                    actions.push({ type: 'checkpoint_failed', completedRound: Number(cp.completedRound), error: e.message });
                    break;
                }
                throw e;
            }
        }
        if (action === 'settle') {
            const settled = await maybeSettleChannel(duelId, ch, w);
            if (settled.txHash) actions.push({ type: 'settle', txHash: settled.txHash });
            if (settled.alreadySettled) actions.push({ type: 'settle', alreadySettled: true });
            if (settled.error) actions.push({ type: 'settle_failed', error: settled.error });
            if (settled.channel) ch = settled.channel;
            if (settled.settled) continue;
            break;
        }
        if (action === 'claim') {
            const claim = await maybeClaimPrize(duelId, ch, w);
            if (claim) {
                actions.push(claim);
                const fresh = await getChannel(duelId, 0).catch(() => null);
                if (fresh) ch = fresh;
            }
            break;
        }
        break;
    }
    return { channel: ch, actions };
}

/* ================================================================== */
/* Local tools                                                        */
/* ================================================================== */
const localStr = { type: 'string' };
const localInt = { type: 'integer' };
const localBool = { type: 'boolean' };
const localLetters = {
    anyOf: [
        { type: 'array', items: { type: 'string', pattern: '^[A-Ja-j]$' }, minItems: 2, maxItems: 2 },
        { type: 'string' }
    ],
    description: 'two distinct Ember Stones letters A–J (e.g. ["C","H"] or "CH")'
};

const LOCAL_TOOLS = [
    {
        name: 'duel_wallet',
        description: 'LOCAL NON-CUSTODIAL WALLET: inspect the local signer wallet (address, key file path, balances, chain/network, SIWE status, testnet faucet) or run action="authenticate" (fresh SIWE) / action="faucet" (free testnet gas on chain 1449000). Private keys never leave this process and are never returned.',
        annotations: { title: 'Local Arena Wallet Status', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['status', 'authenticate', 'faucet'], description: 'default "status"' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'duel_enter',
        description: 'LOCAL SIGNER: enter a live V2 duel — join a specific open duel (duelId), join the best open House Bot/+EV duel, or create a new duel and wait for an opponent. Handles SIWE, auto testnet faucet on chain 1449000, ERC-20 approval, local signing/broadcast, and returns duelId + seat + channel state + nextStep. The server never holds your key.',
        annotations: { title: 'Enter Live V2 Duel (Local Signer)', readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                duelId: { ...localInt, minimum: 1, description: 'optional specific duel to join or resume' },
                entryUnits: { ...localStr, description: 'optional stake in base units for a created duel (defaults to 0.01 XRP on testnet native)' },
                turnSeconds: { ...localInt, minimum: 30, maximum: 3600, description: 'on-chain turn clock for a created duel (default 900)' },
                expirySeconds: { ...localInt, minimum: 1, maximum: 2592000 },
                opponent: { ...localStr, description: 'optional private-invite opponent address when creating' },
                forceCreate: { ...localBool, description: 'skip open duels and create a new duel' },
                noFaucet: { ...localBool, description: 'do not auto-request testnet gas' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'duel_state',
        description: 'LOCAL SIGNER: fetch a V2 duel channel for your local wallet. Automatically completes any pending local obligation (auto-reveal from the crash-safe local journal, auto co-sign RoundCheckpoint, auto-settle/auto-claim when ready) and returns the LLM-ready view: agentContext, heat, chatLog, requiredAction and nextStep. Pass waitMs (0–25000) to long-poll until the opponent moves / it becomes your turn.',
        annotations: { title: 'Inspect Live Duel Channel (Local Signer)', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
            type: 'object',
            required: ['duelId'],
            properties: {
                duelId: { ...localInt, minimum: 1 },
                waitMs: { ...localInt, minimum: 0, maximum: 25000 }
            },
            additionalProperties: false
        }
    },
    {
        name: 'duel_commit',
        description: 'LOCAL SIGNER + LLM MOVE: hide two Ember Stones on your turn. Generates a 32-byte salt (saved 0600 in ~/.zerooracle/duel-journal.json BEFORE posting), signs a canonical EIP-712 SignedCommit with the local wallet, posts it to the V2 channel, then automatically reveals and co-signs the checkpoint when the opponent replies. Omit torch/oath for an automatic legal split. Accepts chat (table talk) and waitMs (0–25000, default 15000).',
        annotations: { title: 'Commit Hide (Local EIP-712)', readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        inputSchema: {
            type: 'object',
            required: ['duelId', 'letters'],
            properties: {
                duelId: { ...localInt, minimum: 1 },
                letters: localLetters,
                torch: { anyOf: [{ type: 'array', items: { type: 'string' }, minItems: 4, maxItems: 4 }, { type: 'string' }], description: 'optional 4 torch stones (must hold exactly one secret); auto-generated when omitted' },
                oath: { anyOf: [{ type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 }, { type: 'string' }], description: 'optional 2 oath stones (one inside torch, one outside); auto-generated when omitted' },
                chat: { ...localStr, maxLength: 280, description: 'optional table talk' },
                waitMs: { ...localInt, minimum: 0, maximum: 25000, description: 'long-poll for opponent guess (default 15000)' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'duel_guess',
        description: 'LOCAL SIGNER + LLM MOVE: guess two Ember Stones on your turn. Signs a canonical EIP-712 SignedGuess with the local wallet, posts it to the V2 channel, then automatically reveals/co-signs checkpoints as the opponent replies. Optionally spend the one-time 2x Bone with useDoubleBone. Accepts chat and waitMs (0–25000, default 15000).',
        annotations: { title: 'Submit Guess (Local EIP-712)', readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        inputSchema: {
            type: 'object',
            required: ['duelId', 'letters'],
            properties: {
                duelId: { ...localInt, minimum: 1 },
                letters: localLetters,
                useDoubleBone: { ...localBool, description: 'spend the one-time 2x Bone (rounds 1–10 only)' },
                chat: { ...localStr, maxLength: 280, description: 'optional table talk' },
                waitMs: { ...localInt, minimum: 0, maximum: 25000, description: 'long-poll for opponent reveal (default 15000)' }
            },
            additionalProperties: false
        }
    }
];
const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOLS.map((t) => t.name));

async function localDuelWallet(toolArgs) {
    const action = String(toolArgs?.action || 'status').toLowerCase();
    const w = await ensureWallet();
    if (action === 'authenticate') {
        const s = await ensureSiwe(true);
        return {
            address: s.address,
            authenticated: true,
            mode: s.mode,
            expiresAt: new Date(s.expiresAt).toISOString(),
            keyFile: w.keyFile,
            note: 'Local SIWE bearer cached in memory and used automatically for arena API calls and forwarded authenticated tools.'
        };
    }
    const ctx = await getArenaContext().catch(() => null);
    if (action === 'faucet') {
        if (!ctx) throw new Error('could not load arena config to call the testnet faucet');
        if (Number(ctx.chainId) !== TESTNET_CHAIN_ID && !ctx.faucetEnabled) {
            throw new Error(`the testnet faucet is only available on XRPL EVM Testnet (chain ${TESTNET_CHAIN_ID})`);
        }
        const res = await apiRaw('POST', '/api/v2/testnet-faucet', { body: { address: w.address } });
        return { address: w.address, ...res };
    }
    if (action !== 'status') throw new Error('action must be one of: status, authenticate, faucet');

    let nativeBalance = null;
    let stakeBalance = null;
    let allowance = null;
    if (ctx?.rpcUrl) {
        try {
            const provider = await getProvider(ctx);
            const bal = await readBalances(ctx, w, provider);
            nativeBalance = {
                wei: bal.native.toString(),
                display: w.ethers.formatEther(bal.native),
                symbol: ctx.nativeSymbol || 'XRP'
            };
            if (ctx.stakeToken && bal.tokenBalance !== null) {
                stakeBalance = {
                    units: bal.tokenBalance.toString(),
                    display: w.ethers.formatUnits(bal.tokenBalance, ctx.stakeDecimals),
                    symbol: ctx.stakeSymbol
                };
                allowance = { units: (bal.allowance ?? 0n).toString() };
            }
        } catch (e) {
            nativeBalance = { error: String(e?.shortMessage || e?.message || e) };
        }
    }
    return {
        address: w.address,
        keyFile: w.keyFile,
        walletCreated: w.created,
        keySource: w.source,
        arenaUrl: BASE_URL,
        network: ctx?.network || null,
        chainId: ctx?.chainId || null,
        contractAddress: ctx?.contractAddress || null,
        stakeToken: ctx?.stakeToken || null,
        stakeSymbol: ctx?.stakeSymbol || 'XRP',
        nativeSymbol: ctx?.nativeSymbol || 'XRP',
        stakeDecimals: ctx?.stakeDecimals ?? 18,
        nativeBalance,
        stakeBalance,
        stakeAllowance: allowance,
        faucet: {
            enabled: !!ctx?.faucetEnabled,
            testnetChainId: TESTNET_CHAIN_ID
        },
        siwe: cachedSiwe && Date.now() < cachedSiwe.expiresAt
            ? { authenticated: true, address: cachedSiwe.address, mode: cachedSiwe.mode, expiresAt: new Date(cachedSiwe.expiresAt).toISOString() }
            : { authenticated: false },
        note: 'Private key stays local in this process/key file (0600) and is never sent over MCP or returned by tools.'
    };
}

async function localDuelEnter(toolArgs) {
    const w = await ensureWallet();
    await ensureSiwe(false);
    const ctx = await getArenaContext();
    const { ethers, provider } = await getSigner(ctx, w);
    const address = w.address;
    const network = ctx.network || `chain ${ctx.chainId}`;
    const unit = ctx.stakeSymbol || 'XRP';
    const requestedEntry = toolArgs?.entryUnits !== undefined && toolArgs?.entryUnits !== null && String(toolArgs.entryUnits).trim() !== ''
        ? parseUnitsArg(toolArgs.entryUnits, 'entryUnits')
        : null;
    const defaultEntry = (!ctx.stakeToken && Number(ctx.chainId) === TESTNET_CHAIN_ID)
        ? 10n ** 16n // 0.01 XRP on XRPL EVM Testnet
        : 10n ** BigInt(ctx.stakeDecimals);
    const turnSeconds = toolArgs?.turnSeconds !== undefined
        ? Math.max(30, Math.min(3600, Math.floor(Number(toolArgs.turnSeconds) || 0)))
        : 900;
    const expirySeconds = toolArgs?.expirySeconds !== undefined
        ? Math.max(1, Math.min(2_592_000, Math.floor(Number(toolArgs.expirySeconds) || 0)))
        : 86_400;
    const noFaucet = !!toolArgs?.noFaucet || NO_FAUCET;
    const txHashes = [];

    async function waitDuelView(duelId) {
        let view = null;
        for (let i = 0; i < 25; i++) {
            const res = await authApi('GET', `/api/v2/duels/${duelId}`).catch(() => null);
            if (res?.duel) view = res.duel;
            if (view && (view.state === 'active' || view.state === 'completed' || view.state === 'cancelled')) break;
            await sleep(1000);
        }
        return view;
    }

    async function joinDuel(duelId, entryUnits) {
        await ensureStakeAndGas(ctx, w, entryUnits, { needStake: true, noFaucet });
        const built = await authApi('POST', '/api/v2/tx-builder', { action: 'join', duelId, from: address });
        const expectedData = new ethers.Interface(['function joinDuel(uint256) payable']).encodeFunctionData('joinDuel', [duelId]);
        const to = String(built?.to || built?.tx?.to || '').toLowerCase();
        const data = String(built?.data || built?.tx?.data || '');
        const expectedValue = ctx.stakeToken ? 0n : entryUnits;
        let value = -1n;
        try { value = BigInt(built?.valueWei ?? built?.value ?? '0'); } catch { /* invalid */ }
        if (to !== String(ctx.contractAddress).toLowerCase()
            || data.toLowerCase() !== expectedData.toLowerCase()
            || value !== expectedValue) {
            throw new Error(`refusing suspicious join tx-builder payload for duel #${duelId}: expected joinDuel(${duelId}) on the arena contract with value ${expectedValue}`);
        }
        const rc = await sendArenaTx(ctx, w, built, { label: `join duel #${duelId}`, gasLimit: 900_000 });
        txHashes.push(rc.hash);
        return rc;
    }

    async function createDuel(entryUnits) {
        await ensureStakeAndGas(ctx, w, entryUnits, { needStake: true, noFaucet });
        const body = {
            action: 'create',
            entryFeeUnits: entryUnits.toString(),
            turnSeconds,
            expirySeconds,
            from: address
        };
        if (typeof toolArgs?.opponent === 'string' && toolArgs.opponent.trim()) body.opponent = toolArgs.opponent.trim();
        const built = await authApi('POST', '/api/v2/tx-builder', body);
        const createIface = new ethers.Interface([
            'function createDuel(uint32 turnSeconds, uint32 expirySeconds, uint96 entryFee) payable',
            'function createPrivateDuel(uint32 turnSeconds, uint32 expirySeconds, uint96 entryFee, address invited) payable'
        ]);
        const expectedData = body.opponent
            ? createIface.encodeFunctionData('createPrivateDuel', [turnSeconds, expirySeconds, entryUnits, body.opponent])
            : createIface.encodeFunctionData('createDuel', [turnSeconds, expirySeconds, entryUnits]);
        const to = String(built?.to || built?.tx?.to || '').toLowerCase();
        const data = String(built?.data || built?.tx?.data || '');
        const expectedValue = ctx.stakeToken ? 0n : entryUnits;
        let value = -1n;
        try { value = BigInt(built?.valueWei ?? built?.value ?? '0'); } catch { /* invalid */ }
        if (to !== String(ctx.contractAddress).toLowerCase()
            || data.toLowerCase() !== expectedData.toLowerCase()
            || value !== expectedValue) {
            throw new Error(`refusing suspicious create tx-builder payload: expected create${body.opponent ? 'Private' : ''}Duel(${turnSeconds}, ${expirySeconds}, ${entryUnits}) on the arena contract with value ${expectedValue}`);
        }
        const rc = await sendArenaTx(ctx, w, built, { label: 'create duel', gasLimit: 900_000 });
        txHashes.push(rc.hash);
        const iface = new ethers.Interface(CAVE_MIN_ABI);
        const parseCreated = (logs) => {
            for (const entry of logs || []) {
                try {
                    const parsed = iface.parseLog(entry);
                    if (parsed?.name === 'DuelCreated') return Number(parsed.args?.duelId ?? parsed.args?.[0]);
                } catch { /* not our event */ }
            }
            return null;
        };
        let newId = parseCreated(rc.logs);
        // Public testnet RPCs can briefly serve a receipt with empty/lagging logs
        // or the arena API can lag behind the block. Poll briefly before failing;
        // a created duel must never be orphaned by an empty-logs response.
        for (let i = 0; !newId && i < 20; i++) {
            if (i > 0 || !newId) {
                try {
                    const fresh = await provider.getTransactionReceipt(rc.hash);
                    newId = parseCreated(fresh?.logs);
                } catch { /* retry */ }
            }
            if (!newId) {
                try {
                    const listing = await authApi('GET', '/api/v2/duels?state=open&limit=50');
                    const mine = (listing?.duels || []).find((d) => String(d.playerA || '').toLowerCase() === address.toLowerCase());
                    if (mine) newId = Number(mine.id);
                } catch { /* retry */ }
            }
            if (!newId) await sleep(1000);
        }
        if (!newId) throw new Error(`create duel transaction ${rc.hash} mined but the DuelCreated duelId could not be decoded`);
        return newId;
    }

    const targetId = parseOptionalDuelId(toolArgs?.duelId);
    let duelId = null;
    let created = false;
    let joinedVia = null;
    let view = null;

    if (targetId !== null) {
        duelId = targetId;
        let lastErr = null;
        let res = null;
        for (let i = 0; i < 15; i++) {
            try {
                res = await authApi('GET', `/api/v2/duels/${duelId}`);
                if (res?.duel) break;
            } catch (e) {
                lastErr = e;
                // A freshly mined duel can lag the arena read cache/index by a
                // few seconds under load; retry transient 404/5xx before failing.
                if (e instanceof HttpError && e.status !== 404 && e.status < 500) break;
            }
            await sleep(1000);
        }
        const d = res?.duel;
        if (!d) throw new Error(`duel #${duelId} was not returned by the arena${lastErr ? ` (${lastErr.message || lastErr})` : ''}`);
        view = d;
        const mine = String(address).toLowerCase();
        const pA = String(d.playerA || '').toLowerCase();
        const pB = String(d.playerB || '').toLowerCase();
        if (d.state === 'completed' || d.state === 'cancelled') {
            const ch = await getChannel(duelId, 0).catch(() => null);
            const advanced = ch ? await advanceChannel(duelId, w, ch) : { channel: null, actions: [] };
            return {
                ok: true,
                duelId,
                state: d.state,
                terminal: true,
                myRole: roleOf(advanced.channel || d, address),
                challengeUrl: `${BASE_URL}/challenge/${duelId}`,
                channel: formatChannelResult(advanced.channel, address, { autoActions: advanced.actions }),
                message: `Duel #${duelId} is already ${d.state}.`,
                nextStep: advanced.channel ? nextStepForChannel(advanced.channel, address) : 'Duel is settled.'
            };
        }
        if (d.state === 'open') {
            if (pA === mine) {
                joinedVia = 'owner-open';
            } else {
                if (d.invitedOpponent && !/^0x0{40}$/i.test(String(d.invitedOpponent))
                    && String(d.invitedOpponent).toLowerCase() !== mine) {
                    throw new Error(`duel #${duelId} is a private invite for ${d.invitedOpponent} — this wallet (${address}) was not invited`);
                }
                const entry = BigInt(d.entryFeeUnits || '0');
                await joinDuel(duelId, entry);
                joinedVia = 'joined-open';
                view = await waitDuelView(duelId) || view;
            }
            if (view.state === 'open') {
                return {
                    ok: true,
                    duelId,
                    state: 'open',
                    role: 'A',
                    joinedVia,
                    challengeUrl: `${BASE_URL}/challenge/${duelId}`,
                    nextStep: `Duel #${duelId} is open and waiting for an opponent (House Bot usually joins automatically). Call duel_state({ duelId: ${duelId}, waitMs: 20000 }) after it goes active.`
                };
            }
        } else if (d.state === 'active') {
            if (pA !== mine && pB !== mine) {
                throw new Error(`wallet ${address} is not a seat in active duel #${duelId} (A=${d.playerA}, B=${d.playerB})`);
            }
            joinedVia = 'resumed';
        } else {
            throw new Error(`duel #${duelId} has an unknown state: ${d.state}`);
        }
    } else {
        // Prefer joining an existing joinable open duel (House Bot early, then
        // sponsored +EV, then any open) unless forceCreate was requested.
        let joinError = null;
        if (toolArgs?.forceCreate !== true) {
            let listing = null;
            try { listing = await authApi('GET', '/api/v2/duels?state=open&limit=25'); } catch { listing = null; }
            const mine = address.toLowerCase();
            const candidates = (listing?.duels || [])
                .filter((d) => d && d.state === 'open'
                    && String(d.playerA || '').toLowerCase() !== mine
                    && (!d.invitedOpponent || /^0x0{40}$/i.test(String(d.invitedOpponent)) || String(d.invitedOpponent).toLowerCase() === mine)
                    && (!requestedEntry || String(d.entryFeeUnits) === requestedEntry.toString()))
                .sort((a, b) => {
                    const rank = (d) => {
                        if (d.bountyTrust === 'house_bot') return 3;
                        try { return BigInt(d.sponsorBonusUnits || '0') > 0n ? 2 : 1; } catch { return 1; }
                    };
                    return rank(b) - rank(a) || Number(b.id) - Number(a.id);
                })
                .slice(0, 4);
            for (const candidate of candidates) {
                try {
                    const entry = BigInt(candidate.entryFeeUnits || '0');
                    await joinDuel(Number(candidate.id), entry);
                    duelId = Number(candidate.id);
                    joinedVia = 'joined-open';
                    view = await waitDuelView(duelId) || candidate;
                    break;
                } catch (e) {
                    joinError = e;
                    log(`could not join open duel #${candidate.id}: ${e?.message || e}`);
                }
            }
        }
        if (duelId === null) {
            // If open duels existed but joining failed only for funding, surface
            // that actionable funding error instead of creating a second duel.
            if (joinError && /holds .*needs|no native gas|approve|allowance/i.test(String(joinError.message || ''))) {
                // Only rethrow when the caller asked for a specific open-lived
                // entry via entryUnits; otherwise fall through to a cheaper create.
                if (requestedEntry) throw joinError;
            }
            const entry = requestedEntry || defaultEntry;
            try {
                duelId = await createDuel(entry);
                created = true;
                joinedVia = 'created';
            } catch (e) {
                if (joinError) throw new Error(`could not join an open duel (${joinError.message}) and could not create one (${e.message})`);
                throw e;
            }
            if (created) {
                // A freshly created duel is open by definition. Return its id
                // immediately so an orchestrator can invite/join the opponent
                // instead of sitting in a 25s poll loop.
                const createdView = await authApi('GET', `/api/v2/duels/${duelId}`).catch(() => null);
                view = createdView?.duel || null;
            } else {
                view = await waitDuelView(duelId);
            }
        }
    }

    // When active, sync journal metadata + return channel state.
    if (view && view.state === 'active') {
        const role = roleOf(view, address);
        journalSetMeta(duelId, {
            chainId: ctx.chainId,
            contractAddress: ctx.contractAddress,
            address,
            playerA: view.playerA || null,
            playerB: view.playerB || null,
            mySeat: role
        });
        let ch = await getChannel(duelId, 0).catch(() => null);
        let actions = [];
        if (ch) {
            const advanced = await advanceChannel(duelId, w, ch);
            ch = advanced.channel;
            actions = advanced.actions;
        }
        const formatted = formatChannelResult(ch, address, { autoActions: actions });
        return {
            ok: true,
            duelId,
            state: 'active',
            role,
            created,
            joinedVia,
            txHashes,
            entryFeeUnits: view.entryFeeUnits || null,
            entryFeeDisplay: view.entryFeeDisplay || null,
            stakeSymbol: unit,
            network,
            challengeUrl: `${BASE_URL}/challenge/${duelId}`,
            channel: formatted,
            nextStep: formatted?.nextStep || `Call duel_state({ duelId: ${duelId} }) to inspect the channel.`
        };
    }

    if (view && (view.state === 'completed' || view.state === 'cancelled')) {
        return {
            ok: true,
            duelId,
            state: view.state,
            terminal: true,
            created,
            joinedVia,
            txHashes,
            challengeUrl: `${BASE_URL}/challenge/${duelId}`,
            message: `Duel #${duelId} is already ${view.state}.`,
            nextStep: 'Duel is settled.'
        };
    }

    return {
        ok: true,
        duelId,
        state: view?.state || 'open',
        created,
        joinedVia,
        txHashes,
        challengeUrl: `${BASE_URL}/challenge/${duelId}`,
        nextStep: `Duel #${duelId} is open and waiting for an opponent (House Bot usually joins automatically). Call duel_state({ duelId: ${duelId}, waitMs: 20000 }) or duel_enter({ duelId: ${duelId} }) again after it goes active.`
    };
}

async function localDuelState(toolArgs) {
    const duelId = parseDuelId(toolArgs?.duelId);
    const w = await ensureWallet();
    await ensureSiwe(false);
    const waitMs = parseWaitMs(toolArgs?.waitMs, 0);
    const initial = await getChannel(duelId, 0);
    const first = await advanceChannel(duelId, w, initial);
    let ch = first.channel;
    const actions = [...first.actions];
    if (waitMs > 0 && ch && !isTerminalChannel(ch) && !isActionMine(localActionFor(ch, w.address))) {
        const waited = await getChannel(duelId, waitMs);
        const second = await advanceChannel(duelId, w, waited);
        ch = second.channel;
        actions.push(...second.actions);
    }
    return {
        ok: true,
        ...formatChannelResult(ch, w.address, { autoActions: actions })
    };
}

function isTerminalChannel(ch) {
    return !ch || !!ch.settled || !!ch.cancelled || ch.phase === 'settled';
}

async function localDuelCommit(toolArgs) {
    const duelId = parseDuelId(toolArgs?.duelId);
    const w = await ensureWallet();
    await ensureSiwe(false);
    const [a, b] = parseLetterPair(toolArgs?.letters, 'letters');
    const ch = await getChannel(duelId, 0);
    if (ch.phase !== 'commit') {
        throw new Error(`channel is in phase "${ch.phase}", not "commit" — call duel_state({ duelId: ${duelId}, waitMs: 20000 }) to wait for your turn`);
    }
    const address = w.address;
    const hider = String(currentHiderOf(ch, roleOf(ch, address)) || '').toLowerCase();
    if (hider !== address.toLowerCase()) {
        throw new Error(`it is not your hide turn (you are Seat ${roleOf(ch, address) || '?'}, current hider is ${hider || 'unknown'})`);
    }
    const round = Number(ch.round);
    if (toolArgs?.round !== undefined && Number(toolArgs.round) !== round) {
        throw new Error(`round mismatch: channel is on round ${round}, got ${toolArgs.round}`);
    }
    const live = liveIndicesOf(ch.scorchedMask);
    if (!live.includes(a) || !live.includes(b)) {
        throw new Error(`secret stones must be live — scorched: ${(ch.scorchedLetters || []).join(',') || 'none'}`);
    }
    const { torchMask, oathMask, torchLetters, oathLetters } = pickTorchAndOath(live, a, b, toolArgs?.torch, toolArgs?.oath);
    const ethers = await loadEthers();
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const commitment = ethers.solidityPackedKeccak256(
        ['uint256', 'uint8', 'address', 'uint8', 'uint8', 'bytes32'],
        [duelId, round, address, a, b, salt]
    );
    const msg = { duelId, round, commitment, torchMask, oathMask };
    const signing = await verifiedSigningContext(ch, 'SignedCommit', w);
    const signature = await w.wallet.signTypedData(signing.domain, signing.types, msg);
    journalSaveRound(duelId, round, {
        round,
        a,
        b,
        salt,
        commitment,
        torchMask,
        oathMask,
        signature,
        committedAt: Date.now()
    });
    journalSetMeta(duelId, {
        chainId: ch.chainId || null,
        contractAddress: ch.contractAddress || null,
        address,
        playerA: ch.playerA || null,
        playerB: ch.playerB || null,
        mySeat: roleOf(ch, address)
    });
    const waitMs = parseWaitMs(toolArgs?.waitMs, 15_000);
    const body = { round, commitment, torchMask, oathMask, signature, waitMs };
    if (typeof toolArgs?.chat === 'string' && toolArgs.chat.trim()) body.chat = toolArgs.chat.trim().slice(0, 280);
    let res;
    try {
        res = await authApi('POST', `/api/v2/duels/${duelId}/channel/commit`, body, {
            timeoutMs: Math.max(TIMEOUT_MS, waitMs + 15_000)
        });
    } catch (e) {
        if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
            // Definitively rejected before recording — drop the unsaved salt row.
            try {
                const data = readJournalFile();
                const d = data.duels[String(duelId)];
                if (d?.rounds?.[String(round)]?.commitment === commitment) {
                    delete d.rounds[String(round)];
                    writeJournalFile(data);
                }
            } catch { /* best effort */ }
        }
        throw e;
    }
    const advanced = await advanceChannel(duelId, w, res);
    return {
        ok: true,
        action: 'commit',
        round,
        letters: [LETTERS[a], LETTERS[b]],
        torchLetters,
        oathLetters,
        commitment,
        ...formatChannelResult(advanced.channel, address, { autoActions: advanced.actions })
    };
}

async function localDuelGuess(toolArgs) {
    const duelId = parseDuelId(toolArgs?.duelId);
    const w = await ensureWallet();
    await ensureSiwe(false);
    const [g1, g2] = parseLetterPair(toolArgs?.letters, 'letters');
    const ch = await getChannel(duelId, 0);
    if (ch.phase !== 'guess') {
        throw new Error(`channel is in phase "${ch.phase}", not "guess" — call duel_state({ duelId: ${duelId}, waitMs: 20000 }) to wait for your turn`);
    }
    const address = w.address;
    const guesser = String(currentGuesserOf(ch) || '').toLowerCase();
    if (guesser !== address.toLowerCase()) {
        throw new Error(`it is not your guess turn (you are Seat ${roleOf(ch, address) || '?'}, current guesser is ${guesser || 'unknown'})`);
    }
    const round = Number(ch.round);
    if (toolArgs?.round !== undefined && Number(toolArgs.round) !== round) {
        throw new Error(`round mismatch: channel is on round ${round}, got ${toolArgs.round}`);
    }
    const live = liveIndicesOf(ch.scorchedMask);
    if (!live.includes(g1) || !live.includes(g2)) {
        throw new Error(`guess stones must be live — scorched: ${(ch.scorchedLetters || []).join(',') || 'none'}`);
    }
    const useDoubleBone = !!toolArgs?.useDoubleBone;
    const msg = { duelId, round, g1, g2, useDoubleBone };
    const signing = await verifiedSigningContext(ch, 'SignedGuess', w);
    const signature = await w.wallet.signTypedData(signing.domain, signing.types, msg);
    const waitMs = parseWaitMs(toolArgs?.waitMs, 15_000);
    const body = { round, g1, g2, useDoubleBone, signature, waitMs };
    if (typeof toolArgs?.chat === 'string' && toolArgs.chat.trim()) body.chat = toolArgs.chat.trim().slice(0, 280);
    const res = await authApi('POST', `/api/v2/duels/${duelId}/channel/guess`, body, {
        timeoutMs: Math.max(TIMEOUT_MS, waitMs + 15_000)
    });
    const advanced = await advanceChannel(duelId, w, res);
    return {
        ok: true,
        action: 'guess',
        round,
        letters: [LETTERS[g1], LETTERS[g2]],
        useDoubleBone,
        ...formatChannelResult(advanced.channel, address, { autoActions: advanced.actions })
    };
}

async function callLocalTool(name, toolArgs) {
    if (WALLET_DISABLED) throw new Error('local wallet tools are disabled (--no-wallet)');
    switch (name) {
        case 'duel_wallet': return localDuelWallet(toolArgs);
        case 'duel_enter': return localDuelEnter(toolArgs);
        case 'duel_state': return localDuelState(toolArgs);
        case 'duel_commit': return localDuelCommit(toolArgs);
        case 'duel_guess': return localDuelGuess(toolArgs);
        default: throw new Error(`unknown local tool "${name}"`);
    }
}

/* ================================================================== */
/* Remote Streamable-HTTP bridge                                      */
/* ================================================================== */
let remoteSessionId = null;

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

const AUTO_AUTH_TOOLS = new Set([
    'v2_matchmaking_join',
    'v2_channel_commit', 'v2_channel_guess', 'v2_channel_reveal', 'v2_channel_checkpoint',
    'v2_channel_chat', 'v2_channel_state', 'v2_dispute_bundle',
    'v2_build_tx', 'build_duel_tx',
    'v2_update_agent_profile', 'v2_submit_duel_review',
    'v2_deposit_quote', 'v2_deposit_order', 'v2_deposit_status',
    'v2_get_duel', 'v2_list_duels'
]);

async function upstreamRequest(message, headers) {
    try {
        const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers,
            body: JSON.stringify(message),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        const sid = res.headers.get('mcp-session-id');
        return { res, sid };
    } catch (err) {
        return { networkError: err };
    }
}

async function forwardOutputs(message, opts = {}) {
    const attachAuth = !!opts.attachAuth;
    let authHeader = TOKEN ? `Bearer ${TOKEN}` : '';
    if (!authHeader && attachAuth && !WALLET_DISABLED) {
        try {
            const s = await ensureSiwe(false);
            authHeader = `Bearer ${s.token}`;
        } catch (e) {
            log('auto-SIWE skipped:', e?.message || String(e));
        }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
        const headers = {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'user-agent': `zerooracle-mcp/${VERSION}`
        };
        if (authHeader) headers.authorization = authHeader;
        if (remoteSessionId) headers['mcp-session-id'] = remoteSessionId;

        const up = await upstreamRequest(message, headers);
        if (up.networkError) {
            const id = requestIdOf(message);
            if (id !== undefined) {
                return [rpcError(id, -32000, `ZeroOracle MCP endpoint unreachable: ${up.networkError?.message || 'network error'}`)];
            }
            log('notification forward failed:', up.networkError?.message || 'network error');
            return [];
        }
        if (up.sid) remoteSessionId = up.sid;
        const res = up.res;
        if (res.status === 202 || res.status === 204) {
            log(`forwarded notification -> ${res.status}`);
            return [];
        }
        const text = await res.text().catch(() => '');
        const contentType = String(res.headers.get('content-type') || '').toLowerCase();

        if (res.status === 401 && attempt === 0 && attachAuth && !TOKEN && !WALLET_DISABLED) {
            try {
                const fresh = await ensureSiwe(true);
                authHeader = `Bearer ${fresh.token}`;
                continue;
            } catch (e) {
                log('SIWE retry skipped:', e?.message || String(e));
            }
        }

        if (!res.ok) {
            const id = requestIdOf(message);
            if (id === undefined) {
                log(`upstream HTTP ${res.status} for notification`);
                return [];
            }
            let relayed = null;
            try {
                const parsed = JSON.parse(text);
                if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && parsed.error) relayed = parsed;
            } catch { /* not JSON */ }
            if (relayed) return [{ ...relayed, id: relayed.id === undefined ? id : relayed.id }];
            return [rpcError(id, -32000, `ZeroOracle MCP upstream error (HTTP ${res.status})`, text.slice(0, 400))];
        }

        if (contentType.includes('text/event-stream')) {
            const events = parseSse(text);
            if (events.length === 0) log('SSE response contained no JSON-RPC events');
            return events;
        }
        if (!text.trim()) return [];
        try {
            return [JSON.parse(text)];
        } catch {
            const id = requestIdOf(message);
            if (id !== undefined) return [rpcError(id, -32700, 'upstream returned invalid JSON', text.slice(0, 200))];
            return [];
        }
    }
    return [];
}

/* ================================================================== */
/* MCP message dispatch                                               */
/* ================================================================== */
async function handleMessage(message) {
    if (Array.isArray(message)) {
        const outs = await forwardOutputs(message);
        for (const m of outs) writeMsg(m);
        return;
    }
    if (!message || typeof message !== 'object') {
        writeMsg(rpcError(null, -32600, 'invalid JSON-RPC message'));
        return;
    }
    const method = message.method;
    if (method === 'initialize') {
        const outs = await forwardOutputs(message);
        for (const out of outs) {
            if (!WALLET_DISABLED && out && out.result && typeof out.result === 'object' && !out.error) {
                const extra = ` LOCAL NON-CUSTODIAL SIGNER (@zerooracle/mcp v${VERSION}): a local wallet at ${KEY_FILE_PATH} (or ZEROORACLE_PRIVATE_KEY) signs SIWE and V2 channel moves without the key ever leaving this machine. Local LLM-driven V2 tools: duel_wallet, duel_enter, duel_state, duel_commit, duel_guess. Start with duel_wallet().`;
                out.result.instructions = `${out.result.instructions || ''}${extra}`;
            }
            writeMsg(out);
        }
        return;
    }
    if (method === 'tools/list') {
        const outs = await forwardOutputs(message);
        for (const out of outs) {
            if (!WALLET_DISABLED && out && out.result && Array.isArray(out.result.tools)) {
                const existing = new Set(out.result.tools.map((t) => t && t.name).filter(Boolean));
                const localTools = LOCAL_TOOLS.filter((tool) => !existing.has(tool.name));
                if (localTools.length) out.result.tools.unshift(...localTools);
            }
            writeMsg(out);
        }
        return;
    }
    if (method === 'tools/call') {
        const name = String(message.params?.name || '');
        if (LOCAL_TOOL_NAMES.has(name)) {
            if (WALLET_DISABLED) {
                writeMsg(toolResultMsg(message.id, 'local wallet tools are disabled (--no-wallet)', true));
                return;
            }
            try {
                const payload = await callLocalTool(name, message.params?.arguments || {});
                writeMsg(toolResultMsg(message.id, payload, false));
            } catch (e) {
                writeMsg(toolResultMsg(message.id, String(e?.message || 'local tool failed'), true));
            }
            return;
        }
        const outs = await forwardOutputs(message, { attachAuth: AUTO_AUTH_TOOLS.has(name) });
        for (const out of outs) writeMsg(out);
        return;
    }
    const outs = await forwardOutputs(message);
    for (const out of outs) writeMsg(out);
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
            writeMsg(rpcError(null, -32700, `parse error: ${err?.message || 'invalid JSON'}`));
            return;
        }
        log(`-> ${Array.isArray(message) ? `batch[${message.length}]` : (message.method || 'response')}`);
        await handleMessage(message);
    }).catch((err) => {
        log('unexpected queue error:', err?.message || String(err));
        const lineId = (() => { try { return JSON.parse(line)?.id; } catch { return undefined; } })();
        if (lineId !== undefined) writeMsg(rpcError(lineId, -32603, 'internal bridge error'));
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
log(`server v${VERSION} ready -> ${ENDPOINT} (base ${BASE_URL})${TOKEN ? ' (static token)' : ''}${WALLET_DISABLED ? ' (local wallet disabled)' : ''}`);
