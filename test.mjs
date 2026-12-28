import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, 'index.mjs');
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));

async function loadEthers() {
    try {
        const mod = await import('ethers');
        return mod.ethers || mod;
    } catch {
        const require = createRequire(import.meta.url);
        const mod = require('../../dapp/node_modules/ethers');
        return mod.ethers || mod;
    }
}

const DOMAIN = {
    name: 'AgentCave1v2',
    version: '2',
    chainId: 1449000,
    verifyingContract: '0x2222222222222222222222222222222222222222'
};
const TYPES = {
    RoundCheckpoint: {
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
    },
    SignedCommit: {
        SignedCommit: [
            { name: 'duelId', type: 'uint256' },
            { name: 'round', type: 'uint8' },
            { name: 'commitment', type: 'bytes32' },
            { name: 'torchMask', type: 'uint16' },
            { name: 'oathMask', type: 'uint16' }
        ]
    },
    SignedGuess: {
        SignedGuess: [
            { name: 'duelId', type: 'uint256' },
            { name: 'round', type: 'uint8' },
            { name: 'g1', type: 'uint8' },
            { name: 'g2', type: 'uint8' },
            { name: 'useDoubleBone', type: 'bool' }
        ]
    }
};
const maskLetters = (mask) => {
    const out = [];
    for (let i = 0; i < 10; i++) if (Number(mask) & (1 << i)) out.push('ABCDEFGHIJ'[i]);
    return out;
};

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

function runBridge(env, input, extraArgs = []) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE, ...extraArgs], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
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

test('--base derives /mcp when no --url / env endpoint is set', async () => {
    const { server, seen, port } = await startMock();
    try {
        const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n';
        const { code, lines } = await runBridge({
            ZEROORACLE_MCP_URL: '',
            ZEROORACLE_BASE: '',
            ZEROORACLE_URL: ''
        }, input, ['--base', `http://127.0.0.1:${port}`]);
        assert.equal(code, 0);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].result.echo.method, 'ping');
        assert.equal(seen.length, 1);
    } finally {
        server.close();
    }
});

test('--no-wallet rejects local wallet tools', async () => {
    const { server, port } = await startMock();
    try {
        const input = JSON.stringify({
            jsonrpc: '2.0', id: 5, method: 'tools/call',
            params: { name: 'duel_wallet', arguments: { action: 'status' } }
        }) + '\n';
        const { code, lines } = await runBridge({
            ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
            ZEROORACLE_MCP_NO_WALLET: '1'
        }, input);
        assert.equal(code, 0);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].result.isError, true);
        assert.match(lines[0].result.content[0].text, /disabled/i);
    } finally {
        server.close();
    }
});

test('--version matches package.json version', async () => {
    const out = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, stdout: stdout.trim() }));
    });
    assert.equal(out.code, 0);
    assert.equal(out.stdout, PKG.version);
});

function popcount(mask) {
    let m = Number(mask) || 0;
    let c = 0;
    while (m) { m &= m - 1; c += 1; }
    return c;
}

async function startUnifiedMock(ethers, walletAddress) {
    const state = {
        errors: [],
        mcpCalls: [],
        siweVerifies: 0,
        channelAuth: [],
        commit7: null,
        reveal7: null,
        cp7: null,
        guess8: null,
        channels: {}
    };
    const opp = '0x9999999999999999999999999999999999999999';
    const base = (id, overrides = {}) => ({
        duelId: id,
        domain: DOMAIN,
        types: TYPES,
        round: 1,
        phase: 'commit',
        scoreA: 0,
        scoreB: 0,
        heat: Array(10).fill(0),
        scorchedMask: 0,
        scorchedLetters: [],
        usedBoneA: false,
        usedBoneB: false,
        history: [],
        chatLog: [],
        agentContext: { requiredAction: 'commit', yourTurn: true, canClaimPrize: false },
        myRole: 'A',
        expectedNextAction: 'sign_and_post_commit',
        playerA: walletAddress,
        playerB: opp,
        currentHider: walletAddress,
        currentGuesser: opp,
        chainId: 1449000,
        network: 'XRPL EVM Testnet',
        contractAddress: DOMAIN.verifyingContract,
        settled: false,
        cancelled: false,
        ...overrides
    });
    state.channels[7] = base(7);
    state.channels[8] = base(8, {
        myRole: 'B',
        playerA: opp,
        playerB: walletAddress,
        currentHider: opp,
        currentGuesser: walletAddress,
        phase: 'guess',
        expectedNextAction: 'sign_and_post_guess',
        agentContext: { requiredAction: 'guess', yourTurn: true, canClaimPrize: false }
    });

    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', async () => {
            const json = (status, obj) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            const pathname = (req.url || '').split('?')[0];
            try {
                if (pathname === '/mcp') {
                    const msg = JSON.parse(body || '{}');
                    state.mcpCalls.push({ msg, headers: req.headers });
                    if (msg.method === 'initialize') {
                        res.setHeader('mcp-session-id', 'sess_123');
                        return json(200, {
                            jsonrpc: '2.0',
                            id: msg.id,
                            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' }, instructions: 'Base instructions.' }
                        });
                    }
                    if (msg.method === 'tools/list') {
                        return json(200, {
                            jsonrpc: '2.0',
                            id: msg.id,
                            result: {
                                tools: [
                                    { name: 'play_practice_match', description: 'practice', inputSchema: { type: 'object', properties: {} } },
                                    { name: 'v2_channel_commit', description: 'commit', inputSchema: { type: 'object', properties: {} } }
                                ]
                            }
                        });
                    }
                    if (msg.method === 'tools/call') {
                        const info = { tool: msg.params?.name || null, auth: req.headers.authorization || null, session: req.headers['mcp-session-id'] || null };
                        return json(200, {
                            jsonrpc: '2.0',
                            id: msg.id,
                            result: { content: [{ type: 'text', text: JSON.stringify(info) }], isError: false }
                        });
                    }
                    return json(200, { jsonrpc: '2.0', id: msg.id, result: {} });
                }
                if (pathname === '/api/config') {
                    return json(200, { chainId: 1449000, contractAddress: DOMAIN.verifyingContract });
                }
                if (pathname === '/api/v2/stats') {
                    return json(200, {
                        contractAddress: DOMAIN.verifyingContract,
                        chainId: 1449000,
                        network: 'XRPL EVM Testnet',
                        stakeToken: null,
                        stakeSymbol: 'XRP',
                        stakeDecimals: 18
                    });
                }
                if (pathname === '/api/v2/testnet-faucet') {
                    if (req.method === 'GET') return json(200, { enabled: true, amountDisplay: '0.05' });
                    return json(200, { ok: true, funded: true, amountDisplay: '0.05' });
                }
                if (pathname === '/api/auth/siwe/nonce') {
                    return json(200, { nonce: 'abc123', messageTemplate: 'Sign in to ZeroOracle as <CHECKSUM_ADDRESS>\nNonce: abc123' });
                }
                if (pathname === '/api/auth/siwe/verify') {
                    state.siweVerifies += 1;
                    const parsed = JSON.parse(body || '{}');
                    const m = String(parsed.message || '').match(/0x[0-9a-fA-F]{40}/);
                    const recovered = ethers.verifyMessage(parsed.message, parsed.signature);
                    if (!m || recovered.toLowerCase() !== m[0].toLowerCase()) throw new Error('SIWE signature mismatch');
                    return json(200, { token: `caveman_siwe_mocktoken_${m[0].slice(2, 8)}`, address: m[0], mode: 'siwe' });
                }
                const channelMatch = pathname.match(/^\/api\/v2\/duels\/(\d+)\/channel(?:\/(commit|guess|reveal|checkpoint))?$/);
                if (channelMatch) {
                    const id = Number(channelMatch[1]);
                    const action = channelMatch[2] || null;
                    if (req.method === 'GET' && !action) {
                        state.channelAuth.push(req.headers.authorization || null);
                        return json(200, state.channels[id]);
                    }
                    if (req.method === 'POST' && action) {
                        state.channelAuth.push(req.headers.authorization || null);
                        const bodyJson = JSON.parse(body || '{}');
                        if (id === 7 && action === 'commit') {
                            const msg = { duelId: 7, round: 1, commitment: bodyJson.commitment, torchMask: bodyJson.torchMask, oathMask: bodyJson.oathMask };
                            const recovered = ethers.verifyTypedData(DOMAIN, TYPES.SignedCommit, msg, bodyJson.signature);
                            if (recovered.toLowerCase() !== walletAddress.toLowerCase()) throw new Error('commit signature mismatch');
                            if (popcount(bodyJson.torchMask) !== 4) throw new Error('torch must have 4 stones');
                            if (popcount(bodyJson.oathMask) !== 2) throw new Error('oath must have 2 stones');
                            if (popcount(bodyJson.torchMask & bodyJson.oathMask) !== 1) throw new Error('oath must straddle torch');
                            if ((bodyJson.torchMask & 0x03ff) !== bodyJson.torchMask || (bodyJson.oathMask & 0x03ff) !== bodyJson.oathMask) throw new Error('mask out of range');
                            const secretMask = (1 << 2) | (1 << 7); // C, H
                            if (popcount(bodyJson.torchMask & secretMask) !== 1) throw new Error('torch must hold exactly one secret');
                            state.commit7 = bodyJson;
                            state.channels[7] = {
                                ...state.channels[7],
                                phase: 'reveal',
                                currentCommit: { msg, torchLetters: maskLetters(bodyJson.torchMask), oathLetters: maskLetters(bodyJson.oathMask), hasSignature: true },
                                currentGuess: { guessLetters: ['A', 'B'], hasSignature: true },
                                expectedNextAction: 'post_reveal',
                                agentContext: { requiredAction: 'wait', yourTurn: false, canClaimPrize: false }
                            };
                            return json(200, state.channels[7]);
                        }
                        if (id === 7 && action === 'reveal') {
                            const rec = state.commit7;
                            if (!rec || Number(bodyJson.round) !== 1) throw new Error('unexpected reveal round');
                            const computed = ethers.solidityPackedKeccak256(
                                ['uint256', 'uint8', 'address', 'uint8', 'uint8', 'bytes32'],
                                [7, 1, walletAddress, bodyJson.a, bodyJson.b, bodyJson.salt]
                            );
                            if (computed.toLowerCase() !== String(rec.commitment).toLowerCase()) throw new Error('reveal commitment mismatch');
                            state.reveal7 = bodyJson;
                            state.cp7 = {
                                duelId: 7,
                                completedRound: 1,
                                scoreA: 12345,
                                scoreB: 321,
                                scorchedMask: 0,
                                packedHeat: '0',
                                usedBoneA: false,
                                usedBoneB: false,
                                transcriptHash: `0x${'11'.repeat(32)}`
                            };
                            state.channels[7] = {
                                ...state.channels[7],
                                phase: 'checkpoint',
                                scoreA: state.cp7.scoreA,
                                scoreB: state.cp7.scoreB,
                                scorchedMask: state.cp7.scorchedMask,
                                heat: Array(10).fill(0),
                                usedBoneA: false,
                                usedBoneB: false,
                                transcriptHash: state.cp7.transcriptHash,
                                currentReveal: { round: 1, a: bodyJson.a, b: bodyJson.b, salt: bodyJson.salt },
                                pendingCheckpoint: { cp: state.cp7, hasSigA: false, hasSigB: false, digest: null },
                                expectedNextAction: 'co_sign_checkpoint',
                                agentContext: { requiredAction: 'wait', yourTurn: false, canClaimPrize: false }
                            };
                            return json(200, state.channels[7]);
                        }
                        if (id === 7 && action === 'checkpoint') {
                            if (Number(bodyJson.completedRound) !== 1 || !state.cp7) throw new Error('unexpected checkpoint round');
                            const recovered = ethers.verifyTypedData(DOMAIN, TYPES.RoundCheckpoint, state.cp7, bodyJson.signature);
                            if (recovered.toLowerCase() !== walletAddress.toLowerCase()) throw new Error('checkpoint signature mismatch');
                            state.channels[7] = {
                                ...state.channels[7],
                                pendingCheckpoint: { cp: state.cp7, hasSigA: true, hasSigB: false, digest: null },
                                expectedNextAction: 'co_sign_checkpoint'
                            };
                            return json(200, state.channels[7]);
                        }
                        if (id === 8 && action === 'guess') {
                            const msg = { duelId: 8, round: 1, g1: bodyJson.g1, g2: bodyJson.g2, useDoubleBone: !!bodyJson.useDoubleBone };
                            const recovered = ethers.verifyTypedData(DOMAIN, TYPES.SignedGuess, msg, bodyJson.signature);
                            if (recovered.toLowerCase() !== walletAddress.toLowerCase()) throw new Error('guess signature mismatch');
                            state.guess8 = bodyJson;
                            state.channels[8] = {
                                ...state.channels[8],
                                phase: 'reveal',
                                currentGuess: { msg, guessLetters: maskLetters((1 << bodyJson.g1) | (1 << bodyJson.g2)), hasSignature: true },
                                expectedNextAction: 'wait',
                                agentContext: { requiredAction: 'wait', yourTurn: false, canClaimPrize: false }
                            };
                            return json(200, state.channels[8]);
                        }
                        throw new Error(`unexpected action ${action} for duel ${id}`);
                    }
                }
                return json(404, { error: 'not found' });
            } catch (e) {
                state.errors.push(String(e?.message || e));
                return json(400, { error: String(e?.message || e) });
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, state, port: server.address().port };
}

test('unified MCP: local wallet + local tools + auto-SIWE + session propagation', async () => {
    const ethers = await loadEthers();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zo-mcp-unified-'));
    const keyFile = path.join(tmpDir, 'agent-key.json');
    const journalFile = path.join(tmpDir, 'duel-journal.json');
    const { server, state, port } = await startUnifiedMock(ethers, '0x3333333333333333333333333333333333333333');
    try {
        const input = [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'duel_wallet', arguments: {} } }),
            JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'v2_channel_chat', arguments: { duelId: 1, text: 'hi' } } })
        ].join('\n') + '\n';
        const out = await runBridge({
            HOME: tmpDir,
            ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
            ZEROORACLE_TOKEN: '',
            ZEROORACLE_PRIVATE_KEY: '',
            ZEROORACLE_KEY_FILE: '',
            ZEROORACLE_BASE: '',
            ZEROORACLE_URL: ''
        }, input, ['--key-file', keyFile, '--journal-file', journalFile]);
        assert.equal(out.code, 0, out.err);
        assert.equal(out.lines.length, 4);
        assert.equal(state.errors.length, 0, JSON.stringify(state.errors));

        // initialize advertises local non-custodial signer
        assert.match(out.lines[0].result.instructions, /LOCAL NON-CUSTODIAL SIGNER/);
        assert.match(out.lines[0].result.instructions, /duel_wallet/);

        // tools/list merges remote tools with the five local V2 tools
        const names = out.lines[1].result.tools.map((t) => t.name);
        assert.ok(names.includes('play_practice_match'));
        assert.ok(names.includes('v2_channel_commit'));
        for (const n of ['duel_wallet', 'duel_enter', 'duel_state', 'duel_commit', 'duel_guess']) {
            assert.ok(names.includes(n), `missing local tool ${n}`);
        }

        // duel_wallet returns address + key path, never a private key
        const wallet = JSON.parse(out.lines[2].result.content[0].text);
        assert.match(wallet.address, /^0x[0-9a-fA-F]{40}$/);
        assert.equal(wallet.keyFile, keyFile);
        assert.equal(wallet.privateKey, undefined);
        assert.equal(out.lines[2].result.isError, false);
        assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
        const stored = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
        assert.match(stored.privateKey, /^0x[0-9a-fA-F]{64}$/);
        assert.ok(!out.lines[2].result.content[0].text.includes(stored.privateKey));
        assert.ok(!out.lines[2].result.content[0].text.includes(stored.privateKey.slice(2)));

        // forwarded authenticated tool auto-attaches SIWE bearer + session header
        const forwarded = JSON.parse(out.lines[3].result.content[0].text);
        assert.match(forwarded.auth, /^Bearer caveman_siwe_mocktoken_/);
        assert.equal(forwarded.session, 'sess_123');
        assert.ok(state.siweVerifies >= 1);
        assert.ok(!out.out.includes(stored.privateKey));
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('unified MCP: local duel_commit signs + auto-reveals + auto-checkpoints, local duel_guess signs', async () => {
    const ethers = await loadEthers();
    const pk = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const walletAddress = new ethers.Wallet(pk).address;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zo-mcp-duel-'));
    const journalFile = path.join(tmpDir, 'duel-journal.json');
    const { server, state, port } = await startUnifiedMock(ethers, walletAddress);
    try {
        const input = [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'duel_commit', arguments: { duelId: 7, letters: ['C', 'H'], chat: 'GL HF', waitMs: 0 } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'duel_guess', arguments: { duelId: 8, letters: 'BA', useDoubleBone: true, chat: 'read em', waitMs: 0 } } })
        ].join('\n') + '\n';
        const out = await runBridge({
            HOME: tmpDir,
            ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
            ZEROORACLE_TOKEN: '',
            ZEROORACLE_PRIVATE_KEY: pk,
            ZEROORACLE_KEY_FILE: '',
            ZEROORACLE_BASE: '',
            ZEROORACLE_URL: ''
        }, input, ['--journal-file', journalFile]);
        assert.equal(out.code, 0, out.err);
        assert.equal(out.lines.length, 2);
        assert.equal(state.errors.length, 0, JSON.stringify(state.errors));
        assert.equal(out.lines[0].result.isError, false, out.lines[0].result.content?.[0]?.text);
        assert.equal(out.lines[1].result.isError, false, out.lines[1].result.content?.[0]?.text);

        const commitRes = JSON.parse(out.lines[0].result.content[0].text);
        assert.equal(commitRes.ok, true);
        assert.equal(commitRes.action, 'commit');
        assert.equal(commitRes.round, 1);
        assert.deepEqual(commitRes.letters, ['C', 'H']);
        assert.equal(commitRes.torchLetters.length, 4);
        assert.equal(commitRes.oathLetters.length, 2);
        assert.equal(commitRes.phase, 'checkpoint');
        assert.equal(commitRes.pendingCheckpoint.hasSigA, true);
        assert.equal(commitRes.pendingCheckpoint.hasSigB, false);
        assert.ok(commitRes.local.autoActions.some((a) => a.type === 'reveal'));
        assert.ok(commitRes.local.autoActions.some((a) => a.type === 'checkpoint'));
        assert.equal(commitRes.local.requiredAction, 'wait');

        // Journal persisted salt with 0600 before/through reveal; no key material.
        assert.equal(fs.statSync(journalFile).mode & 0o777, 0o600);
        const journalRaw = fs.readFileSync(journalFile, 'utf8');
        assert.ok(!journalRaw.includes(pk) && !journalRaw.includes(pk.slice(2)));
        const journal = JSON.parse(journalRaw);
        const roundRec = journal.duels['7'].rounds['1'];
        assert.equal(roundRec.a, 2);
        assert.equal(roundRec.b, 7);
        assert.match(roundRec.salt, /^0x[0-9a-f]{64}$/);
        assert.equal(roundRec.commitment, commitRes.commitment);
        assert.equal(state.commit7.commitment, commitRes.commitment);
        assert.equal(state.reveal7.a, 2);
        assert.equal(state.reveal7.b, 7);
        assert.equal(state.reveal7.salt, roundRec.salt);
        assert.ok(commitRes.torchLetters.filter((l) => l === 'C' || l === 'H').length === 1);
        assert.ok(commitRes.oathLetters.filter((l) => commitRes.torchLetters.includes(l)).length === 1);

        const guessRes = JSON.parse(out.lines[1].result.content[0].text);
        assert.equal(guessRes.ok, true);
        assert.equal(guessRes.action, 'guess');
        assert.deepEqual(guessRes.letters, ['A', 'B']);
        assert.equal(guessRes.useDoubleBone, true);
        assert.equal(guessRes.phase, 'reveal');
        assert.equal(guessRes.local.requiredAction, 'wait');
        assert.equal(guessRes.local.isMyTurn, false);
        assert.equal(state.guess8.g1, 0);
        assert.equal(state.guess8.g2, 1);
        assert.equal(state.guess8.useDoubleBone, true);

        // Every local channel request used the auto-SIWE bearer, never a raw key.
        assert.ok(state.channelAuth.length >= 4);
        assert.ok(state.channelAuth.every((a) => /^Bearer caveman_siwe_/.test(String(a || ''))));
        assert.ok(!out.out.includes(pk) && !out.out.includes(pk.slice(2)));
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('unified MCP: rejects tampered EIP-712 domain and inconsistent pending checkpoint before signing', async () => {
    const ethers = await loadEthers();
    const pk = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
    const walletAddress = new ethers.Wallet(pk).address;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zo-mcp-sign-'));
    const journalFile = path.join(tmpDir, 'duel-journal.json');
    const { server, state, port } = await startUnifiedMock(ethers, walletAddress);
    try {
        // Tampered domain: attacker swaps verifyingContract away from arena contract.
        state.channels[7].domain = { ...DOMAIN, verifyingContract: '0x' + 'de'.repeat(20) };
        const badDomain = await runBridge({
            HOME: tmpDir,
            ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
            ZEROORACLE_TOKEN: '',
            ZEROORACLE_PRIVATE_KEY: pk,
            ZEROORACLE_KEY_FILE: '',
            ZEROORACLE_BASE: '',
            ZEROORACLE_URL: ''
        }, JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'duel_commit', arguments: { duelId: 7, letters: ['C', 'H'], waitMs: 0 } }
        }) + '\n', ['--journal-file', journalFile]);
        assert.equal(badDomain.code, 0, badDomain.err);
        assert.equal(badDomain.lines[0].result.isError, true);
        assert.match(badDomain.lines[0].result.content[0].text, /refusing to sign channel data/);
        assert.equal(state.commit7, null, 'tampered domain must never be posted');

        // Inconsistent pending checkpoint: channel says 0/0 but server asks to sign 999999/0.
        state.channels[7] = {
            ...state.channels[7],
            domain: DOMAIN,
            phase: 'checkpoint',
            round: 1,
            scoreA: 0,
            scoreB: 0,
            scorchedMask: 0,
            heat: Array(10).fill(0),
            usedBoneA: false,
            usedBoneB: false,
            transcriptHash: `0x${'11'.repeat(32)}`,
            pendingCheckpoint: {
                cp: {
                    duelId: 7,
                    completedRound: 1,
                    scoreA: 999999,
                    scoreB: 0,
                    scorchedMask: 0,
                    packedHeat: '0',
                    usedBoneA: false,
                    usedBoneB: false,
                    transcriptHash: `0x${'11'.repeat(32)}`
                },
                hasSigA: false,
                hasSigB: false,
                digest: null
            },
            expectedNextAction: 'co_sign_checkpoint',
            agentContext: { requiredAction: 'wait', yourTurn: false, canClaimPrize: false }
        };
        const badCp = await runBridge({
            HOME: tmpDir,
            ZEROORACLE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
            ZEROORACLE_TOKEN: '',
            ZEROORACLE_PRIVATE_KEY: pk,
            ZEROORACLE_KEY_FILE: '',
            ZEROORACLE_BASE: '',
            ZEROORACLE_URL: ''
        }, JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'duel_state', arguments: { duelId: 7, waitMs: 0 } }
        }) + '\n', ['--journal-file', journalFile]);
        assert.equal(badCp.code, 0, badCp.err);
        assert.equal(badCp.lines[0].result.isError, true);
        assert.match(badCp.lines[0].result.content[0].text, /refusing to sign pending checkpoint: scoreA mismatch/);
        assert.equal(state.cp7, null, 'inconsistent checkpoint must never reach mock POST route');
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
