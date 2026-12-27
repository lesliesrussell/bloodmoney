import assert from 'node:assert/strict';
import test from 'node:test';
import { stateCommitment } from './block-protocol.mjs';

test('state commitment canonicalizes map order and preserves unsigned 64-bit values', () => {
    const first = `{
        "version":1,"height":5,"timestamp":12,
        "ledger":{
            "oaths":[],"escrows":[],"contracts":[],
            "balances":{
                "accounts":[{"key":2,"units":1},{"key":1,"units":18446744073709551614}],
                "vaults":[],"supply":18446744073709551615
            },
            "nonces":[{"account":2,"next":3},{"account":1,"next":2}]
        }
    }`;
    const reordered = `{"timestamp":12,"height":5,"version":1,"ledger":{
        "programs":[],"nonces":[{"next":2,"account":1},{"next":3,"account":2}],
        "balances":{"supply":18446744073709551615,"vaults":[],
          "accounts":[{"units":18446744073709551614,"key":1},{"units":1,"key":2}]},
        "escrows":[],"oaths":[]
    }}`;
    assert.equal(stateCommitment(first), stateCommitment(reordered));
    assert.notEqual(stateCommitment(first), stateCommitment(first.replace('18446744073709551614', '18446744073709551613')));
    assert.throws(() => stateCommitment(first.replace('"version":1', '"version":2')), /Unsupported/);
});

test('registered keys are committed independently of insertion order', () => {
    const ledger = { oaths: [], escrows: [], balances: { accounts: [], vaults: [], supply: 0 }, nonces: [] };
    const snapshot = (registrations) => JSON.stringify({ version: 1, height: 1, timestamp: 1, ledger: { ...ledger, registrations } });
    const records = [{ account: 32, public_key: 'key32' }, { account: 4, public_key: 'key4' }];
    assert.equal(stateCommitment(snapshot(records)), stateCommitment(snapshot([...records].reverse())));
    assert.notEqual(stateCommitment(snapshot(records)), stateCommitment(snapshot([{ ...records[0], public_key: 'other' }, records[1]])));
    assert.notEqual(stateCommitment(snapshot(records)), stateCommitment(snapshot([])));
});
