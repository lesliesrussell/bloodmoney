import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDevnet } from './devnet-store.mjs';
import { authenticatedBlock, signedGenesis, signTransaction } from './signed.mjs';
import { digest, hashTuple, transactionId } from './block-protocol.mjs';
import { execute, initialize, readCheckpoint, storeBlock } from './journal.mjs';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-devnet-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const keys = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')];
    const raw = JSON.stringify({
        chain_id: 'devnet-test',
        accounts: keys.map(({ publicKey }, index) => ({
            account: String(index + 1), amount: index === 0 ? '100' : '0',
            public_key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        })),
    });
    const genesis = join(dir, 'genesis.json');
    writeFileSync(genesis, raw);
    const signing = signedGenesis(raw);
    function tx(account, nonce, gas, command) {
        return signTransaction(signing, keys[account - 1].privateKey, String(account), String(nonce), String(gas),
            Buffer.from(JSON.stringify(command)));
    }
    return { dir, genesis, signing, tx };
}

function checkTampering(producer, verifier, legitimate, dir, signing) {
    assert.equal(verifier.head().height, legitimate.height - 1);
    assert.throws(() => verifier.import({ ...legitimate, parent: '0'.repeat(64) }), /parent/);
    assert.throws(() => verifier.import({ ...legitimate, receipts: '0'.repeat(64) }), /commitment/);
    assert.throws(() => verifier.import({ ...legitimate, state: '0'.repeat(64) }), /commitment/);
    assert.equal(verifier.head().height, legitimate.height - 1);
    verifier.import(legitimate);
    assert.deepEqual(verifier.head(), producer.head());
    assert.throws(() => openDevnet(join(dir, 'follower.db'), signing, 'producer'), /another devnet role/);
}

test('independent stores verify signatures, parent links, and execution before committing', (t) => {
    const { dir, signing, tx } = fixture(t);
    const producer = openDevnet(join(dir, 'producer.db'), signing, 'producer');
    const verifier = openDevnet(join(dir, 'follower.db'), signing, 'verifier');
    try {
        const transfer = tx(1, 0, 15, { Transfer: { to: 2, amount: 25 } });
        assert.deepEqual(producer.head(), verifier.head());
        assert.throws(() => producer.submit({ ...transfer, nonce: '1' }), /signature/);
        assert.equal(producer.head().height, 0);
        const receipt = producer.submit(transfer);
        assert.equal(producer.submit(transfer), receipt);
        const legitimate = producer.block(1);
        checkTampering(producer, verifier, legitimate, dir, signing);
        assert.equal(verifier.receipt(JSON.parse(receipt).id), receipt);
        assert.equal(verifier.account('2'), producer.account('2'));
    } finally {
        verifier.close();
        producer.close();
    }
});

async function start(t, role, path, genesis, source) {
    const args = ['--no-warnings', 'tools/devnet.mjs', role, path, genesis, '0'];
    if (source) args.push(source);
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    const exit = once(child, 'exit');
    const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exit;
    };
    t.after(stop);
    const url = await Promise.race([
        once(lines, 'line').then(([line]) => JSON.parse(line).url),
        exit.then(() => { throw new Error(stderr); }),
    ]);
    return { url, stop };
}

async function request(url, path, body, status = 200) {
    const response = await fetch(url + path, body === undefined ? undefined : {
        method: 'POST', body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
}

test('HTTP vesting devnet catches up after restart and rejects an altered block', { timeout: 15000 }, async (t) => {
    const { dir, genesis, tx } = fixture(t);
    const wasm = readFileSync(process.env.BLOODMONEY_VESTING_WASM).toString('hex');
    const producer = await start(t, 'producer', join(dir, 'producer.db'), genesis);
    const followerDb = join(dir, 'verifier.db');
    let follower = await start(t, 'verifier', followerDb, genesis, producer.url);
    const submit = (envelope) => request(producer.url, '/transactions', envelope);
    const call = (account, nonce, selector, input = [], attached = 0) =>
        tx(account, nonce, 10000, { Call: { id: 0, selector, input, attached } });

    const deployment = await submit(tx(1, 0, wasm.length + 100, { Deploy: { wasm } }));
    assert.equal(deployment.execution.receipts[0].status, 'Deployed');
    const unlock = deployment.execution.timestamp + 3;
    assert.equal((await submit(call(1, 1, 1, [2, unlock], 40))).execution.receipts[0].status, 'Called');
    assert.equal((await request(follower.url, '/sync', {})).height, 2);
    assert.equal((await request(follower.url, '/accounts/1')).locked_supply, 40);
    await follower.stop();

    const early = await submit(call(2, 0, 2));
    assert.equal(early.execution.receipts[0].error, 'Rejection.GuestRejected');
    assert.equal(early.execution.timestamp < unlock, true);
    while (Math.floor(Date.now() / 1000) < unlock) await delay(50);
    // A fresh signed envelope can retry a rejected call with the same account nonce.
    const claim = await submit(tx(2, 0, 10001, { Call: { id: 0, selector: 2, input: [], attached: 0 } }));
    assert.equal(claim.execution.receipts[0].status, 'Called');

    const proxy = createServer(async (incoming, outgoing) => {
        const response = await fetch(producer.url + incoming.url);
        const body = await response.json();
        if (incoming.url === '/head' || incoming.url === '/blocks/4') body.state = '0'.repeat(64);
        outgoing.end(JSON.stringify(body));
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => new Promise((resolve) => proxy.close(resolve)));

    follower = await start(t, 'verifier', followerDb, genesis, `http://127.0.0.1:${proxy.address().port}`);
    const rejected = await request(follower.url, '/sync', {}, 400);
    assert.match(rejected.error, /commitment mismatch/);
    assert.equal((await request(follower.url, '/head')).height, 3);
    await follower.stop();

    follower = await start(t, 'verifier', followerDb, genesis, producer.url);
    assert.deepEqual(await request(follower.url, '/sync', {}), await request(producer.url, '/head'));
    assert.deepEqual(await request(follower.url, `/receipts/${claim.id}`), claim);
    const balances = [];
    for (const account of [1, 2]) {
        const data = await request(follower.url, `/accounts/${account}`);
        assert.deepEqual(data, await request(producer.url, `/accounts/${account}`));
        balances.push(data.accounts[0].balance);
    }
    assert.deepEqual(balances, [60, 40]);
});

test('versioned batches validate limits and execute signed transactions in order', (t) => {
    const { dir, signing, tx } = fixture(t);
    const producer = openDevnet(join(dir, 'producer.db'), signing, 'producer');
    const follower = openDevnet(join(dir, 'follower.db'), signing, 'verifier');
    try {
        const pay = tx(1, 0, 15, { Transfer: { to: 2, amount: 25 } });
        const onward = tx(2, 0, 15, { Transfer: { to: 1, amount: 5 } });
        const wrongNonce = tx(1, 7, 15, { Transfer: { to: 2, amount: 1 } });
        assert.throws(() => producer.submitBatch([]), /must contain/);
        assert.throws(() => producer.submitBatch(Array(33).fill(pay)), /must contain/);
        assert.throws(() => producer.submitBatch([pay, pay]), /Duplicate transaction/);
        assert.throws(() => producer.submitBatch([pay, { ...onward, nonce: '1' }]), /signature/);
        assert.equal(producer.head().height, 0);
        const result = producer.submitBatch([pay, onward, wrongNonce]);
        const proposal = producer.block(result.height);
        assert.equal(proposal.version, 2);
        assert.throws(() => follower.import({ ...proposal, version: 1 }), /version/);
        const body = JSON.stringify(JSON.parse(proposal.body), null, 2);
        const { chain, version, height, parent } = proposal;
        const preview = follower.preview({ chain, version, height, parent, body });
        assert.deepEqual(preview, { ...proposal, body });
        assert.equal(follower.head().height, 0);
        follower.import(preview);
        assert.deepEqual(follower.head(), producer.head());
        const receipt = JSON.parse(follower.receipt(result.transactions[2]));
        assert.equal(receipt.index, 2);
        assert.equal(receipt.execution.receipts[2].error, 'Rejection.StaleNonce');
        assert.equal(receipt.execution.gas_used, 45);
        assert.equal(JSON.parse(follower.account('1')).accounts[0].balance, 80);
        assert.equal(JSON.parse(follower.account('2')).accounts[0].balance, 20);
        assert.throws(() => producer.submitBatch([pay, onward]), /already committed/);
        assert.equal(producer.head().height, 1);
    } finally {
        follower.close();
        producer.close();
    }
});

test('HTTP accepts an ordered batch and indexes each receipt', { timeout: 10000 }, async (t) => {
    const { dir, genesis, tx } = fixture(t);
    const producer = await start(t, 'producer', join(dir, 'batch-producer.db'), genesis);
    const verifier = await start(t, 'verifier', join(dir, 'batch-verifier.db'), genesis, producer.url);
    const transfer = tx(1, 0, 15, { Transfer: { to: 2, amount: 25 } });
    const onward = tx(2, 0, 15, { Transfer: { to: 1, amount: 5 } });
    const batch = await request(producer.url, '/transactions/batch', [transfer, onward]);
    assert.equal(batch.height, 1);
    assert.deepEqual(await request(verifier.url, '/sync', {}), await request(producer.url, '/head'));
    const receipt = await request(verifier.url, `/receipts/${batch.transactions[1]}`);
    assert.equal(receipt.index, 1);
    assert.equal(receipt.block, batch.block);
    assert.equal(receipt.execution.receipts[receipt.index].status, 'Transferred');
    assert.equal((await request(verifier.url, '/accounts/2')).accounts[0].balance, 20);
});

test('legacy devnet journals preserve the v1 tip and receipt lookup', (t) => {
    const { dir, signing, tx } = fixture(t);
    const path = join(dir, 'legacy.db');
    const db = new DatabaseSync(path);
    const envelope = tx(1, 0, 15, { Transfer: { to: 2, amount: 25 } });
    const body = JSON.stringify({ timestamp: '1', gas_limit: '200000', transactions: [envelope] });
    let expected;
    try {
        initialize(db, signing.allocations, signing);
        const checkpoint = readCheckpoint(db, 0);
        const parent = hashTuple('bloodmoney-devnet-genesis-v1', signing.chain, digest(checkpoint));
        const result = execute({ checkpoint, block: authenticatedBlock(signing, body) });
        const state = digest(result.checkpoint);
        const receipts = digest(result.receipt);
        const hash = hashTuple('bloodmoney-devnet-block-v1', signing.chain, 1, parent, body, state, receipts);
        storeBlock(db, 1, body, result);
        db.exec(`
            CREATE TABLE devnet_config (id INTEGER PRIMARY KEY, role TEXT NOT NULL) STRICT;
            INSERT INTO devnet_config VALUES (1, 'producer');
            CREATE TABLE devnet_blocks (height INTEGER PRIMARY KEY, parent TEXT NOT NULL,
                hash TEXT NOT NULL UNIQUE, state TEXT NOT NULL, receipts TEXT NOT NULL, tx_id TEXT NOT NULL UNIQUE) STRICT;
        `);
        db.prepare('INSERT INTO devnet_blocks VALUES (?, ?, ?, ?, ?, ?)').run(1, parent, hash, state, receipts, transactionId(envelope));
        expected = { chain: signing.chain, version: 1, height: 1, hash, state };
    } finally {
        db.close();
    }

    const node = openDevnet(path, signing, 'producer');
    try {
        assert.deepEqual(node.head(), expected);
        assert.equal(JSON.parse(node.submit(envelope)).height, 1);
        assert.equal(JSON.parse(node.receipt(transactionId(envelope))).index, 0);
        const another = tx(2, 0, 15, { Transfer: { to: 1, amount: 1 } });
        assert.throws(() => node.submitBatch([envelope, another]), /must contain/);
        assert.equal(JSON.parse(node.submit(another)).height, 2);
        assert.equal(node.block(2).version, 1);
    } finally {
        node.close();
    }
});
