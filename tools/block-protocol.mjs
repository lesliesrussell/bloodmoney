import { createHash } from 'node:crypto';

export const protocolVersion = 2;
export const maxTransactions = 32;
export const maxBlockBytes = 256 * 1024;
export const blockGasLimit = '200000';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const hashTuple = (...fields) => digest(JSON.stringify(fields));

export function transactionId(tx) {
    return hashTuple('bloodmoney-devnet-tx-v1', tx.version, tx.chain, tx.account, tx.nonce,
        tx.gas_limit, tx.command, tx.signature);
}

function lossless(text) {
    return JSON.parse(text, (_key, value, context) =>
        typeof value === 'number' ? BigInt(context.source) : value);
}

function encode(value) {
    if (typeof value === 'bigint') return ['integer', value.toString()];
    if (Array.isArray(value)) return ['array', value.map(encode)];
    if (value !== null && typeof value === 'object') {
        return ['object', Object.keys(value).sort().map((key) => [key, encode(value[key])])];
    }
    return value;
}

function byKey(entries, field) {
    return [...entries].sort((a, b) => a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0);
}

export function stateCommitment(checkpoint) {
    const state = lossless(checkpoint);
    if (state.version !== 1n) throw new Error('Unsupported checkpoint format for state commitment v1');

    const { ledger } = state;
    const canonical = {
        height: state.height,
        timestamp: state.timestamp,
        totalSupply: ledger.balances.supply,
        balances: byKey(ledger.balances.accounts, 'key'),
        vaults: byKey(ledger.balances.vaults, 'key'),
        nonces: byKey(ledger.nonces, 'account'),
        oaths: ledger.oaths,
        escrows: ledger.escrows.map((escrow) => ({ ...escrow, contract: escrow.contract ?? null })),
        escrowModules: ledger.contracts ?? [],
        programs: ledger.programs ?? [],
    };
    if (ledger.registrations?.length) canonical.registrations = byKey(ledger.registrations, 'account');
    return hashTuple('bloodmoney-state-v1', encode(canonical));
}

export function receiptsCommitment(receipt) {
    return hashTuple('bloodmoney-receipts-v1', encode(lossless(receipt)));
}

export function blockHash(chain, height, parent, timestamp, ids, state, receipts) {
    return hashTuple('bloodmoney-devnet-block-v2', chain, height, parent, timestamp, blockGasLimit, ids, state, receipts);
}
