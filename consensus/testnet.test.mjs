import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { transactionId } from '../tools/block-protocol.mjs';
import { signedGenesis } from '../tools/signed.mjs';

const comet = process.env.BLOODMONEY_COMETBFT;
const abci = process.env.BLOODMONEY_ABCI;
const release = process.env.BLOODMONEY_RELEASE_DIR && resolve(process.env.BLOODMONEY_RELEASE_DIR);
const operator = release && join(release, 'release', 'operator.mjs');
const vesting = release ? join(release, 'contracts', 'vesting.wasm') : process.env.BLOODMONEY_VESTING_WASM;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function command(binary, args) {
    const result = spawnSync(binary, args, { encoding: 'utf8', cwd: root });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
}

async function reservePorts(count) {
    const sockets = Array.from({ length: count }, () => createServer());
    await Promise.all(sockets.map(async (socket) => {
        socket.listen(0, '127.0.0.1');
        await once(socket, 'listening');
    }));
    const ports = sockets.map((socket) => socket.address().port);
    await Promise.all(sockets.map((socket) => new Promise((done) => socket.close(done))));
    return ports;
}

function launch(binary, args) {
    const child = spawn(binary, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', (chunk) => { logs = (logs + chunk).slice(-16000); });
    }
    const exit = once(child, 'exit');
    return {
        logs: () => logs,
        async stop() {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exit;
        },
    };
}

async function rpc(node, method, params = {}) {
    const response = await fetch(node.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (data.error) throw new Error(JSON.stringify(data.error));
    return data.result;
}

async function until(label, work, timeout = 30000) {
    const end = Date.now() + timeout;
    let error;
    while (Date.now() < end) {
        try {
            const result = await work();
            if (result) return result;
        } catch (failure) {
            error = failure;
        }
        await delay(200);
    }
    throw new Error(`Timed out waiting for ${label}`, { cause: error });
}

const height = async (node) => Number((await rpc(node, 'abci_info')).response.last_block_height);
const atLeast = (nodes, target) => until(`all application heights >= ${target}`, async () =>
    (await Promise.all(nodes.map(height))).every((value) => value >= target));

async function query(node, path) {
    const { response } = await rpc(node, 'abci_query', { path, data: '' });
    assert.equal(response.code ?? 0, 0, response.log);
    return JSON.parse(Buffer.from(response.value, 'base64').toString());
}

async function broadcast(node, tx, error = undefined, fee = undefined) {
    const result = await rpc(node, 'broadcast_tx_commit', {
        tx: Buffer.from(JSON.stringify(tx)).toString('base64'),
    });
    assert.equal(result.check_tx.code ?? 0, 0, result.check_tx.log);
    assert.equal(result.tx_result.code ?? 0, error ? 1 : 0, result.tx_result.log);
    if (error) assert.equal(result.tx_result.log, error);
    if (fee !== undefined) {
        const receipt = JSON.parse(Buffer.from(result.tx_result.data, 'base64').toString());
        assert.equal(receipt.fee, fee);
    }
    return Number(result.height);
}

function configure(dir, ports, signing) {
    const network = join(dir, 'validators');
    command(comet, ['testnet', '--home', join(dir, 'bootstrap'), '--v', '4', '--initial-height', '1',
        '--o', network, '--populate-persistent-peers=false']);
    const nodes = Array.from({ length: 4 }, (_, i) => ({
        home: join(network, `node${i}`),
        appPort: ports[i * 3], peerPort: ports[i * 3 + 1], rpcPort: ports[i * 3 + 2],
        url: `http://127.0.0.1:${ports[i * 3 + 2]}`,
    }));
    const peers = nodes.map((node) => `${command(comet, ['show-node-id', '--home', node.home]).trim()}@127.0.0.1:${node.peerPort}`);
    for (const [index, node] of nodes.entries()) {
        const configFile = join(node.home, 'config', 'config.toml');
        const config = readFileSync(configFile, 'utf8')
            .replace(/^persistent_peers = .*$/m, `persistent_peers = "${peers.filter((_, j) => j !== index).join(',')}"`)
            .replace(/^pex = .*$/m, 'pex = false')
            .replace(/^timeout_commit = .*$/m, 'timeout_commit = "500ms"');
        writeFileSync(configFile, config);
        const genesisFile = join(node.home, 'config', 'genesis.json');
        const genesis = JSON.parse(readFileSync(genesisFile, 'utf8'));
        genesis.chain_id = signing.chainId;
        genesis.app_state = { bloodmoney_chain: signing.chain };
        writeFileSync(genesisFile, JSON.stringify(genesis));
    }
    return nodes;
}

test('four validators agree on fees for transfers and failed calls, and recover after downtime', { timeout: 120000 }, async () => {
    assert.ok(release || (comet && abci && vesting), 'Set BLOODMONEY_RELEASE_DIR or the CometBFT, ABCI, and vesting overrides');
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-comet-'));
    const processes = [];
    try {
        const sponsorKey = join(dir, 'sponsor.pem');
        const newKey = join(dir, 'new-wallet.pem');
        const treasuryKey = join(dir, 'treasury.pem');
        const wallet = (...args) => command(process.execPath, [join(release ?? root, 'tools', 'wallet.mjs'), ...args]);
        const genesisFile = join(dir, 'bloodmoney-genesis.json');
        const raw = JSON.stringify({
            chain_id: 'bloodmoney-comet-test',
            fees: { treasury: '3', gas_price: '1' },
            accounts: [
                { account: '1', amount: '100000', public_key: wallet('keygen', sponsorKey).trim() },
                { account: '3', amount: '0', public_key: wallet('keygen', treasuryKey).trim() },
            ],
        });
        writeFileSync(genesisFile, raw);
        const signing = signedGenesis(raw);
        const tx = (account, nonce, gas, value) => {
            const path = join(dir, 'command.json');
            writeFileSync(path, JSON.stringify(value));
            return JSON.parse(wallet('sign', genesisFile, account === 1 ? sponsorKey : newKey,
                String(account), String(nonce), String(gas), path));
        };

        let nodes;
        if (release) {
            const verified = JSON.parse(command(process.execPath, [operator, 'verify']));
            assert.equal(verified.version, '0.1.0');
            const network = JSON.parse(command(process.execPath, [operator, 'init', join(dir, 'network'), genesisFile]));
            const shared = readFileSync(join(network.genesis, 'genesis.json'), 'utf8');
            nodes = network.nodes.map((node) => {
                assert.equal(readFileSync(join(node.home, 'config', 'genesis.json'), 'utf8'), shared);
                return { ...node, url: node.rpc };
            });
        } else {
            nodes = configure(dir, await reservePorts(12), signing);
        }
        const start = (node) => {
            if (release) {
                node.supervisor = launch(process.execPath, [operator, 'start', node.home]);
                processes.push(node.supervisor);
                return;
            }
            node.app = launch(abci, ['-listen', `127.0.0.1:${node.appPort}`, '-db', join(node.home, 'bloodmoney.db'), '-genesis', genesisFile]);
            node.comet = launch(comet, ['start', '--home', node.home, '--log_level', 'error',
                '--proxy_app', `tcp://127.0.0.1:${node.appPort}`, '--p2p.laddr', `tcp://127.0.0.1:${node.peerPort}`,
                '--rpc.laddr', `tcp://127.0.0.1:${node.rpcPort}`]);
            processes.push(node.app, node.comet);
        };
        const stop = async (node) => {
            if (node.supervisor) {
                await node.supervisor.stop();
                return;
            }
            await node.comet.stop();
            await node.app.stop();
        };
        for (const node of nodes) start(node);
        await atLeast(nodes, 1);

        const [leader, , , offline] = nodes;
        const newPublicKey = wallet('keygen', newKey).trim();
        const request = join(dir, 'registration.json');
        writeFileSync(request, wallet('registration', genesisFile, newKey, '1', '2', '60'));
        const registration = JSON.parse(command(process.execPath,
            [join(release ?? root, 'tools', 'faucet.mjs'), genesisFile, sponsorKey, '1', '0', request]));
        const registered = await broadcast(leader, registration, undefined, 100);
        await atLeast(nodes, registered);
        const registrationReceipt = `/receipt/${transactionId(registration)}`;
        for (const node of nodes) {
            const receipt = await query(node, registrationReceipt);
            assert.equal(receipt.execution.receipts[receipt.index].status, 'AccountRegistered');
            assert.equal((await query(node, '/account/2')).accounts[0].balance, 60);
            assert.deepEqual(await query(node, '/registration/2'), { account: '2', public_key: newPublicKey });
        }

        const underfunded = tx(2, 0, 10000, { Call: { id: 0, selector: 2, input: [], attached: 0 } });
        for (const node of nodes) {
            const response = await rpc(node, 'broadcast_tx_sync', {
                tx: Buffer.from(JSON.stringify(underfunded)).toString('base64'),
            });
            assert.equal(response.code, 1, response.log);
            assert.match(response.log, /FeeInsufficientBalance/);
        }
        const toppedUp = await broadcast(leader, tx(1, 1, 15, { Transfer: { to: 2, amount: 40000 } }), undefined, 15);
        await atLeast(nodes, toppedUp);
        const moved = await broadcast(leader, tx(2, 0, 15, { Transfer: { to: 1, amount: 5 } }), undefined, 15);
        assert.ok(moved > registered);
        const wasm = readFileSync(vesting).toString('hex');
        const deploymentFee = wasm.length + 100;
        const deployed = await broadcast(leader, tx(2, 1, deploymentFee, { Deploy: { wasm } }), undefined, deploymentFee);
        const block = await rpc(leader, 'block', { height: String(deployed) });
        const unlock = Math.floor(Date.parse(block.block.header.time) / 1000) + 8;
        const call = (signer, nonce, selector, input = [], attached = 0, gas = 10000) =>
            tx(signer, nonce, gas, { Call: { id: 0, selector, input, attached } });
        const funded = await broadcast(leader, call(2, 2, 1, [1, unlock], 40), undefined, 10000);
        await atLeast(nodes, funded);
        await stop(offline);

        const early = call(1, 2, 2);
        const failed = await broadcast(leader, early, 'Rejection.GuestRejected', 10000);
        await atLeast(nodes.slice(0, 3), failed);
        assert.equal((await query(leader, '/account/1')).locked_supply, 40);
        assert.equal((await query(leader, '/account/1')).accounts[0].next_nonce, 3);
        await until('vesting block time', async () => {
            const latest = await rpc(leader, 'block');
            return Math.floor(Date.parse(latest.block.header.time) / 1000) >= unlock;
        });
        const claim = call(1, 3, 2);
        const final = await broadcast(leader, claim, undefined, 10000);
        assert.ok(final > funded);
        await atLeast(nodes.slice(0, 3), final + 1);
        start(offline);
        await atLeast(nodes, final + 1);

        const blockHashes = await Promise.all(nodes.map(async (node) => {
            const result = await rpc(node, 'block', { height: String(final + 1) });
            return result.block.header.app_hash;
        }));
        assert.match(blockHashes[0], /^[a-f0-9]{64}$/i);
        assert.equal(new Set(blockHashes).size, 1);
        if (release) {
            const health = JSON.parse(command(process.execPath, [operator, 'status', offline.home]));
            assert.ok(Number(health.application_height) >= final + 1);
            assert.match(health.application_hash, /^[a-f0-9]{64}$/);
            const account = JSON.parse(command(process.execPath, [operator, 'query', offline.home, '/account/3']));
            assert.equal(account.accounts[0].balance, 30130 + deploymentFee);
        }
        const receiptPath = `/receipt/${transactionId(claim)}`;
        const receipt = await query(leader, receiptPath);
        assert.equal(receipt.execution.receipts[receipt.index].status, 'Called');
        const failurePath = `/receipt/${transactionId(early)}`;
        const failure = await query(leader, failurePath);
        assert.equal(failure.execution.receipts[failure.index].fee, 10000);
        for (const node of nodes) {
            assert.deepEqual(await query(node, receiptPath), receipt);
            assert.deepEqual(await query(node, failurePath), failure);
            assert.deepEqual(await query(node, '/registration/2'), { account: '2', public_key: newPublicKey });
            const alice = await query(node, '/account/1');
            const bob = await query(node, '/account/2');
            assert.deepEqual(alice.accounts[0], { account: 1, balance: 39870, next_nonce: 4 });
            assert.deepEqual(bob.accounts[0], { account: 2, balance: 30000 - deploymentFee, next_nonce: 3 });
            const treasury = await query(node, '/account/3');
            assert.deepEqual(treasury.accounts[0], { account: 3, balance: 30130 + deploymentFee, next_nonce: 0 });
            assert.equal(treasury.total_supply, 100000);
            assert.equal(bob.locked_supply, 0);
        }
    } catch (error) {
        for (const [index, process] of processes.entries()) {
            console.error(`process ${index}: ${process.logs()}`);
        }
        throw error;
    } finally {
        for (const process of processes.reverse()) await process.stop();
        rmSync(dir, { recursive: true, force: true });
    }
});
