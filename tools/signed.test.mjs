import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

function run(tool, ...args) {
    return spawnSync(process.execPath, ['--no-warnings', `tools/${tool}.mjs`, ...args], { encoding: 'utf8' });
}

function ok(result) {
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
}

function rejects(result, message) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
}

test('signed journal enforces chain, signer, payload, nonce and transaction gas', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-signed-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name, value) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
    };
    const alice = join(dir, 'alice.pem');
    const bob = join(dir, 'bob.pem');
    const keys = [alice, bob].map((key) => ok(run('wallet', 'keygen', key)).trim());
    rejects(run('wallet', 'keygen', alice), /EEXIST/);
    const genesis = {
        chain_id: 'test-chain',
        accounts: [
            { account: '1', amount: '18446744073709551615', public_key: keys[0] },
            { account: '2', amount: '0', public_key: keys[1] },
        ],
    };
    const config = file('genesis.json', genesis);
    const other = file('other.json', { ...genesis, chain_id: 'other-chain' });
    const db = join(dir, 'signed.db');
    const command = file('command.json', { Transfer: { to: 2, amount: 25 } });
    const accounts = file('accounts.json', [1, 2]);
    const tx = (gas, configFile = config) =>
        JSON.parse(ok(run('wallet', 'sign', configFile, alice, '1', '0', gas, command)));
    const transfer = tx('15');

    ok(run('journal', 'init-signed', db, config));
    rejects(run('wallet', 'sign', config, bob, '1', '0', '15', command), /does not match/);
    rejects(run('journal', 'init', db, file('unsigned-genesis.json', [])), /signing configuration/);
    const append = (transactions, height = '1') => {
        const block = file('block.json', { timestamp: height, gas_limit: '100', transactions });
        return run('journal', 'append', db, height, block, accounts);
    };
    rejects(append([{ signer: 1, nonce: 0, command: { Transfer: { to: 2, amount: 25 } } }]), /Invalid transaction fields/);
    rejects(append([{ ...transfer, account: '2' }]), /Invalid transaction signature/);
    rejects(append([{ ...transfer, nonce: '1' }]), /Invalid transaction signature/);
    rejects(append([{ ...transfer, gas_limit: '16' }]), /Invalid transaction signature/);
    rejects(append([{ ...transfer, command: Buffer.from('{"Transfer":{"to":2,"amount":26}}').toString('base64url') }]), /Invalid transaction signature/);
    rejects(append([tx('15', other)]), /chain mismatch/);

    const first = JSON.parse(ok(append([tx('14'), transfer])));
    assert.equal(first.blocks[0].gas_used, 15);
    assert.deepEqual(first.blocks[0].receipts.map(({ error }) => error), ['TransactionOutOfGas', null]);
    const second = ok(append([transfer], '2'));
    assert.match(second, /"balance":18446744073709551590/);
    assert.equal(JSON.parse(second).blocks[1].receipts[0].error, 'Rejection.StaleNonce');
    assert.equal(ok(run('journal', 'verify', db, config, accounts)), second);
    rejects(run('journal', 'verify', db, other, accounts), /differs/);

    const stored = new DatabaseSync(db);
    try {
        const body = JSON.parse(stored.prepare('SELECT body FROM blocks WHERE height = 1').get().body);
        body.transactions[1].nonce = '1';
        stored.prepare('UPDATE blocks SET body = ? WHERE height = 1').run(JSON.stringify(body));
    } finally {
        stored.close();
    }
    rejects(run('journal', 'verify', db, config, accounts), /Invalid transaction signature/);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).chain_id, 'test-chain');
});

test('sponsored account registration authorizes the new key only after commit', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-register-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name, value) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
    };
    const sponsor = join(dir, 'sponsor.pem');
    const fresh = join(dir, 'fresh.pem');
    const attacker = join(dir, 'attacker.pem');
    const sponsorKey = ok(run('wallet', 'keygen', sponsor)).trim();
    ok(run('wallet', 'keygen', fresh));
    ok(run('wallet', 'keygen', attacker));
    const genesis = { chain_id: 'registration-test', accounts: [{ account: '1', public_key: sponsorKey, amount: '100' }] };
    const config = file('genesis.json', genesis);
    const db = join(dir, 'registered.db');
    const newId = '18446744073709551615';
    const query = join(dir, 'accounts.json');
    writeFileSync(query, `[1,${newId}]`);
    const request = (amount, configFile = config, account = newId) =>
        JSON.parse(ok(run('wallet', 'registration', configFile, fresh, '1', account, amount)));
    const sign = (key, account, nonce, gas, command) =>
        JSON.parse(ok(run('wallet', 'sign', config, key, account, nonce, gas, file('command.json', command))));
    const faucet = (request) => JSON.parse(ok(run('faucet', config, sponsor, '1', '0', file('request.json', request))));
    const append = (height, txs) => run('journal', 'append', db, height,
        file('block.json', { timestamp: height, gas_limit: '1000', transactions: txs }), query);

    ok(run('journal', 'init-signed', db, config));
    const transfer = { Transfer: { to: 1, amount: 5 } };
    const signedSpend = sign(fresh, newId, '0', '15', transfer);
    const valid = request('40');
    const invalidProof = structuredClone(valid);
    invalidProof.RegisterAccount.amount = '41';
    rejects(run('faucet', config, sponsor, '1', '0', file('request.json', invalidProof)), /Invalid new wallet proof/);
    rejects(run('faucet', config, sponsor, '1', '0', file('request.json', request('101'))), /between 1 and 100/);
    rejects(append('1', [signedSpend]), /unknown account/);
    rejects(append('1', [sign(sponsor, '1', '0', '100', invalidProof)]), /Invalid new wallet proof/);
    const other = file('other.json', { ...genesis, chain_id: 'another-registration-chain' });
    rejects(append('1', [sign(sponsor, '1', '0', '100', request('40', other))]), /Invalid new wallet proof/);

    const unfunded = sign(sponsor, '1', '0', '100', request('101'));
    const failed = JSON.parse(ok(append('1', [unfunded])));
    assert.match(failed.blocks[0].receipts[0].error, /InsufficientBalance/);
    rejects(append('2', [signedSpend]), /unknown account/);
    const sponsored = faucet(valid);
    rejects(append('2', [sponsored, signedSpend]), /unknown account/);
    const sameKeyOtherAccount = sign(sponsor, '1', '1', '100', request('3', config, '2'));
    const funded = JSON.parse(ok(append('2', [sponsored, sameKeyOtherAccount])));
    assert.equal(funded.blocks[1].receipts[0].status, 'AccountRegistered');
    assert.equal(funded.blocks[1].receipts[1].error, 'Rejection.KeyRegistered');
    assert.equal(funded.accounts[0].next_nonce, 1);
    assert.equal(funded.accounts[1].balance, 40);

    rejects(append('3', [sign(attacker, newId, '0', '15', transfer)]), /Invalid transaction signature/);
    const spent = ok(append('3', [signedSpend]));
    assert.match(spent, /"account":18446744073709551615,"balance":35,"next_nonce":1/);
    assert.equal(JSON.parse(spent).total_supply, 100);
    assert.equal(ok(run('journal', 'verify', db, config, query)), spent);

    const prepaid = sign(sponsor, '1', '1', '15', { Transfer: { to: 3, amount: 5 } });
    const newRegistration = JSON.parse(ok(run('wallet', 'registration', config, attacker, '1', '3', '0')));
    const registerPrepaid = sign(sponsor, '1', '2', '100', newRegistration);
    const refused = JSON.parse(ok(append('4', [prepaid, registerPrepaid])));
    assert.equal(refused.blocks[3].receipts[1].error, 'Rejection.AccountInUse');
    assert.equal(refused.accounts[0].next_nonce, 2);
    rejects(append('5', [sign(attacker, '3', '0', '15', transfer)]), /unknown account/);
});

test('signed execution refuses journals created under a prior protocol identity', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-prior-domain-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = join(dir, 'old.db');
    const config = join(dir, 'genesis.json');
    writeFileSync(config, '{"chain_id":"test-chain","accounts":[]}');
    ok(run('journal', 'init-signed', db, config));

    const legacy = new DatabaseSync(db);
    try {
        legacy.exec('ALTER TABLE signing_config DROP COLUMN domain');
    } finally {
        legacy.close();
    }

    rejects(run('journal', 'init-signed', db, config), /prior protocol identity/);
    rejects(run('journal', 'verify', db, config), /prior protocol identity/);
});

test('fees charge admitted failures, consume their nonce, and conserve supply', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bloodmoney-fees-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name, value) => {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
    };
    const keys = ['payer', 'recipient', 'treasury'].map((name) => join(dir, name + '.pem'));
    const genesis = {
        chain_id: 'fee-test',
        fees: { treasury: '3', gas_price: '2' },
        accounts: keys.map((key, index) => ({
            account: String(index + 1), amount: index === 0 ? '100' : '0',
            public_key: ok(run('wallet', 'keygen', key)).trim(),
        })),
    };
    const config = file('genesis.json', genesis);
    const db = join(dir, 'fees.db');
    const query = file('accounts.json', [1, 2, 3]);
    const sign = (account, nonce, gas, to, amount) => JSON.parse(ok(run(
        'wallet', 'sign', config, keys[account - 1], String(account), String(nonce), String(gas),
        file('command.json', { Transfer: { to, amount } }),
    )));
    const append = (height, gas, transactions) => ok(run('journal', 'append', db, String(height),
        file('block.json', { timestamp: String(height), gas_limit: String(gas), transactions }), query));

    rejects(run('journal', 'init-signed', join(dir, 'bad.db'),
        file('bad-genesis.json', { ...genesis, fees: { treasury: '4', gas_price: '2' } })), /registered genesis treasury/);
    ok(run('journal', 'init-signed', db, config));
    const lowGas = sign(1, 0, 14, 2, 2);
    const transfer = sign(1, 0, 15, 2, 10);
    const rejected = sign(1, 1, 15, 2, 61);
    const beyondBlock = sign(1, 1, 15, 2, 62);
    const reused = sign(1, 1, 15, 2, 1);
    const underfunded = sign(2, 0, 15, 1, 1);
    const first = JSON.parse(append(1, 15, [lowGas, transfer, beyondBlock]));
    assert.deepEqual(first.blocks[0].receipts.map(({ error, fee }) => [error, fee]), [
        ['TransactionOutOfGas', undefined], [null, 30], ['OutOfGas', undefined],
    ]);
    const second = append(2, 100, [rejected, reused, underfunded]);
    const parsed = JSON.parse(second);
    const [[failure, paid], [stale, staleFee], [unpaid, unpaidFee]] = parsed.blocks[1].receipts.map(({ error, fee }) => [error, fee]);
    assert.match(failure, /InsufficientBalance/);
    assert.equal(paid, 30);
    assert.equal(stale, 'Rejection.StaleNonce');
    assert.equal(staleFee, undefined);
    assert.equal(unpaid, 'Rejection.FeeInsufficientBalance');
    assert.equal(unpaidFee, undefined);
    assert.equal(parsed.blocks[1].gas_used, 15);
    assert.equal(parsed.total_supply, 100);
    assert.deepEqual(parsed.accounts.map(({ balance, next_nonce }) => [balance, next_nonce]), [[30, 2], [10, 0], [60, 0]]);
    assert.equal(ok(run('journal', 'verify', db, config, query)), second);
});
