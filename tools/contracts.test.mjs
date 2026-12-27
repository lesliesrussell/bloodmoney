import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const wasm = process.env.BLOODMONEY_ESCROW_WASM;
const replay = process.env.BLOODMONEY_REPLAY;

function run(executable, args, options = {}) {
    return spawnSync(executable, args, { encoding: 'utf8', ...options });
}

function success(result) {
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
}

function workspace(t) {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-contract-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('deploy, fund and call through checkpoints matches independent replay', (t) => {
    const dir = workspace(t);
    const db = join(dir, 'contract.sqlite');
    const raw = success(run(process.execPath, ['examples/deployed-escrow.mjs', wasm]));
    const chain = JSON.parse(raw);
    const save = (name, data) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(data));
        return path;
    };
    const journal = (...args) => run(process.execPath, ['--no-warnings', 'tools/journal.mjs', ...args]);
    success(journal('init', db, save('genesis.json', chain.genesis)));

    const first = save('first.json', chain.blocks[0]);
    const unavailable = run(process.execPath, ['--no-warnings', 'tools/journal.mjs', 'append', db, '1', first], {
        env: { ...process.env, BLOODMONEY_GUEST_RUNTIME: '' },
    });
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stderr, /Contract runtime unavailable/);

    for (const [index, block] of chain.blocks.entries()) {
        success(journal('append', db, String(index + 1), save('block.json', block)));
    }
    const journalResult = success(journal('replay', db, save('accounts.json', chain.accounts)));
    assert.equal(journalResult, success(run(replay, [], { input: raw })));
    const result = JSON.parse(journalResult);
    assert.deepEqual(result.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[60, 3], [40, 0]]);
    assert.equal(result.locked_supply, 0);
    assert.deepEqual(result.blocks[2].receipts.map(({ error }) => error), [
        'Rejection.ContractManaged', 'Rejection.GuestRejected', null, 'Rejection.InvalidTransition',
    ]);
});

test('guest import rejection and fuel exhaustion preserve vaults and nonces', (t) => {
    const dir = workspace(t);
    function compile(name, wat) {
        const path = join(dir, name + '.wasm');
        success(run('wasm-tools', ['parse', '-o', path], { input: wat }));
        return readFileSync(path).toString('hex');
    }

    const imported = compile('import', `(module (import "host" "clock" (func))
        (func (export "bloodmoney_settle_v1") (param i64 i64 i64 i64 i32) (result i32) i32.const 1))`);
    const loop = compile('loop', `(module
        (func (export "bloodmoney_settle_v1") (param i64 i64 i64 i64 i32) (result i32)
            (loop br 0) i32.const 1))`);
    const chain = {
        genesis: [{ account: 1, amount: 100 }],
        accounts: [1, 2],
        blocks: [{ timestamp: 1, gas_limit: 20000, transactions: [
            { signer: 1, nonce: 0, command: { DeployEscrow: { wasm: imported } } },
            { signer: 1, nonce: 0, command: { DeployEscrow: { wasm: loop } } },
            { signer: 1, nonce: 1, command: { FundContract: { contract: 0, payee: 2, amount: 40, deadline: 5 } } },
            { signer: 1, nonce: 2, command: { CallContract: { id: 0, action: 1 } } },
        ] }],
    };
    const result = JSON.parse(success(run(replay, [], { input: JSON.stringify(chain) })));
    assert.deepEqual(result.blocks[0].receipts.map(({ error }) => error), [
        'Rejection.InvalidModule', null, null, 'Rejection.GuestTrapped',
    ]);
    assert.equal(result.locked_supply, 40);
    assert.deepEqual(result.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[60, 2], [0, 0]]);
});

test('two registered wallets submit signed deployed-escrow transactions', (t) => {
    const dir = workspace(t);
    const db = join(dir, 'signed.sqlite');
    const chain = JSON.parse(success(run(process.execPath, ['examples/deployed-escrow.mjs', wasm])));
    const tools = (name, ...args) => run(process.execPath, ['--no-warnings', `tools/${name}.mjs`, ...args]);
    const save = (name, value) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
    };
    const privateKeys = ['alice.pem', 'bob.pem'].map((name) => join(dir, name));
    const config = save('genesis.json', {
        chain_id: 'contract-test',
        accounts: privateKeys.map((key, index) => ({
            account: String(index + 1),
            amount: index === 0 ? '100' : '0',
            public_key: success(tools('wallet', 'keygen', key)).trim(),
        })),
    });
    success(tools('journal', 'init-signed', db, config));
    for (const [index, block] of chain.blocks.entries()) {
        const transactions = block.transactions.map(({ signer, nonce, command }) => JSON.parse(success(
            tools('wallet', 'sign', config, privateKeys[signer - 1], String(signer), String(nonce),
                String(block.gas_limit), save('command.json', command)),
        )));
        const signed = save('block.json', {
            timestamp: String(block.timestamp), gas_limit: String(block.gas_limit), transactions,
        });
        success(tools('journal', 'append', db, String(index + 1), signed));
    }
    const output = JSON.parse(success(tools('journal', 'verify', db, config, save('accounts.json', [1, 2]))));
    assert.deepEqual(output.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[60, 3], [40, 0]]);
    assert.equal(output.blocks[2].receipts[1].error, 'Rejection.GuestRejected');
    assert.equal(output.blocks[2].receipts[2].status, 'EscrowStatus.Released');
});
