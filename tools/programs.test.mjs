import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const replay = process.env.BLOODMONEY_REPLAY;
const vesting = process.env.BLOODMONEY_VESTING_WASM;

function run(executable, args, options = {}) {
    const result = spawnSync(executable, args, { encoding: 'utf8', ...options });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
}

function workspace(t) {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-program-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('vesting persists across signed journal blocks and agrees with replay from genesis', (t) => {
    const dir = workspace(t);
    const db = join(dir, 'vesting.sqlite');
    const raw = run(process.execPath, ['examples/vesting.mjs', vesting]);
    const chain = JSON.parse(raw);
    const tools = (name, ...args) => run(process.execPath, ['--no-warnings', `tools/${name}.mjs`, ...args]);
    const save = (name, data) => {
        const file = join(dir, name);
        writeFileSync(file, JSON.stringify(data));
        return file;
    };
    const keys = [join(dir, 'deployer.key'), join(dir, 'beneficiary.key')];
    const config = save('genesis.json', {
        chain_id: 'vesting-test',
        accounts: keys.map((key, index) => ({
            account: String(index + 1), amount: index === 0 ? '100' : '0',
            public_key: tools('wallet', 'keygen', key).trim(),
        })),
    });
    tools('journal', 'init-signed', db, config);
    for (const [index, block] of chain.blocks.entries()) {
        const gas = String(block.gas_limit);
        const transactions = block.transactions.map(({ signer, nonce, command }) => JSON.parse(
            tools('wallet', 'sign', config, keys[signer - 1], String(signer), String(nonce), gas, save('command.json', command)),
        ));
        tools('journal', 'append', db, String(index + 1),
            save('block.json', { timestamp: String(block.timestamp), gas_limit: gas, transactions }));
    }

    const accounts = save('accounts.json', chain.accounts);
    const result = tools('journal', 'replay', db, accounts);
    assert.equal(result, tools('journal', 'verify', db, config, accounts));
    assert.equal(result, run(replay, [], { input: raw }));
    const data = JSON.parse(result);
    assert.equal(data.blocks[2].receipts[0].error, 'Rejection.GuestRejected');
    assert.equal(data.blocks[3].receipts[0].status, 'Called');
    assert.equal(data.blocks[3].receipts[1].error, 'Rejection.GuestRejected');
    assert.deepEqual(data.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[60, 2], [40, 1]]);
    assert.equal(data.locked_supply, 0);
});

test('guest rejection and host fuel exhaustion discard staged storage and payouts', (t) => {
    const dir = workspace(t);
    const file = join(dir, 'rollback.wasm');
    const wat = `(module
      (import "env" "bloodmoney_load_v1" (func $load (param i32) (result i64)))
      (import "env" "bloodmoney_store_v1" (func $store (param i32 i64)))
      (import "env" "bloodmoney_pay_v1" (func $pay (param i64 i64)))
      (func (export "bloodmoney_call_v1") (param i64 i64 i64 i64 i64 i32) (result i32)
        local.get 5 i32.eqz if i32.const 1 return end
        local.get 5 i32.const 1 i32.eq if
          i32.const 0 i64.const 9 call $store
          i64.const 2 i64.const 10 call $pay
          i32.const 0 return
        end
        local.get 5 i32.const 2 i32.eq if
          i32.const 0 i64.const 7 call $store
          i64.const 2 i64.const 10 call $pay
          (loop i32.const 0 call $load drop br 0)
        end
        i32.const 0 call $load i64.eqz if
          i64.const 2 local.get 4 call $pay
          i32.const 1 return
        end
        i32.const 0
      ))`;
    run('wasm-tools', ['parse', '-o', file], { input: wat });
    const wasm = readFileSync(file).toString('hex');
    const deploy = (nonce) => ({ signer: 1, nonce, command: { Deploy: { wasm } } });
    const call = (nonce, id, selector, attached = 0) =>
        ({ signer: 1, nonce, command: { Call: { id, selector, input: [], attached } } });
    const result = JSON.parse(run(replay, [], { input: JSON.stringify({
        genesis: [{ account: 1, amount: 100 }],
        accounts: [1, 2],
        blocks: [
            { timestamp: 1, gas_limit: 50000, transactions: [
                deploy(0), deploy(1), call(2, 0, 0, 40), call(3, 1, 0, 30),
            ] },
            { timestamp: 2, gas_limit: 30000, transactions: [
                call(4, 0, 1, 10), call(4, 0, 2, 10), call(4, 0, 3),
            ] },
        ],
    }) }));
    assert.deepEqual(result.blocks[1].receipts.map(({ error }) => error), [
        'Rejection.GuestRejected', 'Rejection.GuestTrapped', null,
    ]);
    assert.deepEqual(result.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[30, 5], [40, 0]]);
    assert.equal(result.locked_supply, 30);
    assert.equal(result.total_supply, 100);
});
