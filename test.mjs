import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, 'index.mjs');

function startMock() {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let msg;
            try { msg = JSON.parse(body); } catch { msg = null; }
            seen.push({ headers: req.headers, msg });
            if (req.url === '/sse') {
                if (msg && msg.method === 'notifications/initialized') {
                    res.writeHead(202).end();
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sse: true } })}\n\n`);
                return;
            }
            if (msg && msg.method === 'notifications/initialized') {
                res.writeHead(202).end();
                return;
            }
            if (msg && msg.method === 'authcheck') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { auth: req.headers.authorization || null } }));
                return;
            }
            if (msg && msg.method === 'fail') {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'boom' }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg?.id ?? null, result: { echo: msg } }));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
    });
}

function runBridge(env, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, out, err, lines: out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) }));
        child.stdin.end(input);
    });
}

test('forwards JSON-RPC requests, notifications and auth header', async () => {
    const { server, seen, port } = await startMock();
    try {
        const input = [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'authcheck' })
        ].join('\n') + '\n';
        const { code, lines, out } = await runBridge({ ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`, ZEROORACLE_TOKEN: 'tok_test' }, input);
        assert.equal(code, 0);
        assert.equal(lines.length, 3, 'notifications must not emit stdout');
        assert.equal(lines[0].id, 1);
        assert.equal(lines[1].result.echo.method, 'tools/list');
        assert.equal(lines[2].result.auth, 'Bearer tok_test');
        assert.equal(seen.length, 4);
        assert.equal(seen[1].msg.method, 'notifications/initialized');
        assert.match(seen[0].headers['user-agent'], /zerooracle-mcp/);
        assert.ok(out.endsWith('\n'));
    } finally {
        server.close();
    }
});

test('decodes text/event-stream responses', async () => {
    const { server, port } = await startMock();
    try {
        const input = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n';
        const { lines } = await runBridge({ ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/sse` }, input);
        assert.equal(lines.length, 1);
        assert.deepEqual(lines[0], { jsonrpc: '2.0', id: 7, result: { sse: true } });
    } finally {
        server.close();
    }
});

test('invalid JSON and upstream errors produce JSON-RPC errors', async () => {
    const { server, port } = await startMock();
    try {
        const input = [
            '{not json',
            JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'fail' })
        ].join('\n') + '\n';
        const { lines } = await runBridge({ ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp` }, input);
        assert.equal(lines.length, 2);
        assert.equal(lines[0].error.code, -32700);
        assert.equal(lines[1].id, 9);
        assert.equal(lines[1].error.code, -32000);
    } finally {
        server.close();
    }
});
