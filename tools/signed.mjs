import { createHash, createPublicKey, sign, verify } from 'node:crypto';

export const signingDomain = 'bloodmoney-transaction-v1';

const maxU64 = 18446744073709551615n;
const maxCommandBytes = 160 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function u64(value, label) {
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > maxU64) {
        throw new Error(`${label} must be a canonical decimal u64 string`);
    }
    return value;
}

function fields(value, names, label) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== names.length || names.some((name) => !Object.hasOwn(value, name))) {
        throw new Error(`Invalid ${label} fields`);
    }
}

function base64url(value, maxBytes, label) {
    if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes * 4 / 3) ||
        !/^[A-Za-z0-9_-]+$/.test(value)) {
        throw new Error(`Invalid ${label} encoding`);
    }
    const data = Buffer.from(value, 'base64url');
    if (data.length > maxBytes || data.toString('base64url') !== value) {
        throw new Error(`Invalid ${label} encoding`);
    }
    return data;
}

function publicKey(value) {
    const der = base64url(value, 44, 'public key');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
        throw new Error('Expected a canonical Ed25519 public key');
    }
    return key;
}

export function signedGenesis(raw) {
    raw = raw.trim();
    const config = JSON.parse(raw);
    const feeEnabled = config !== null && typeof config === 'object' && Object.hasOwn(config, 'fees');
    fields(config, feeEnabled ? ['chain_id', 'accounts', 'fees'] : ['chain_id', 'accounts'], 'signed genesis');
    if (typeof config.chain_id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(config.chain_id) ||
        !Array.isArray(config.accounts)) {
        throw new Error('Invalid signed genesis chain ID or accounts');
    }

    const keys = new Map();
    const publicKeys = new Set();
    const allocations = [];
    for (const record of config.accounts) {
        fields(record, ['account', 'public_key', 'amount'], 'genesis account');
        const account = u64(record.account, 'Account');
        const amount = u64(record.amount, 'Genesis amount');
        if (account === '0' || keys.has(account)) throw new Error('Reserved or duplicate genesis account');
        if (publicKeys.has(record.public_key)) throw new Error('Duplicate genesis public key');
        keys.set(account, publicKey(record.public_key));
        publicKeys.add(record.public_key);
        if (amount !== '0') allocations.push(`{"account":${account},"amount":${amount}}`);
    }

    let fees;
    if (feeEnabled) {
        fields(config.fees, ['treasury', 'gas_price'], 'genesis fees');
        const treasury = u64(config.fees.treasury, 'Treasury account');
        const price = u64(config.fees.gas_price, 'Gas price');
        if (!keys.has(treasury) || price === '0') {
            throw new Error('Fee policy requires a registered genesis treasury and positive gas price');
        }
        fees = { treasury, gas_price: price };
    }

    return {
        raw,
        chainId: config.chain_id,
        chain: createHash('sha256').update(raw).digest('hex'),
        keys,
        publicKeys,
        fees,
        allocations: `[${allocations.join(',')}]`,
    };
}

function commandFrom(encoded) {
    const command = utf8.decode(base64url(encoded, maxCommandBytes, 'command')).trim();
    const parsed = JSON.parse(command);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 1) {
        throw new Error('Command must be a JSON object with one variant');
    }
    return { command, parsed };
}

function payload(genesis, tx) {
    if (tx.version !== 1 || tx.chain !== genesis.chain) throw new Error('Transaction version or chain mismatch');
    const account = u64(tx.account, 'Account');
    const nonce = u64(tx.nonce, 'Nonce');
    const gasLimit = u64(tx.gas_limit, 'Transaction gas limit');
    return Buffer.from(JSON.stringify([signingDomain, tx.chain, account, nonce, gasLimit, tx.command]));
}

export function signTransaction(genesis, key, account, nonce, gasLimit, command) {
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key');
    const tx = {
        version: 1,
        chain: genesis.chain,
        account,
        nonce,
        gas_limit: gasLimit,
        command: command.toString('base64url'),
    };
    commandFrom(tx.command);
    const message = payload(genesis, tx);
    const registered = genesis.keys.get(account);
    if (registered && !createPublicKey(key).equals(registered)) {
        throw new Error('Signing key does not match the genesis account');
    }
    return { ...tx, signature: sign(null, message, key).toString('base64url') };
}

function registrationMessage(genesis, sponsor, record) {
    return Buffer.from(JSON.stringify([
        'bloodmoney-registration-v1', genesis.chain, sponsor, record.account, record.public_key, record.amount,
    ]));
}

export function proveRegistration(genesis, key, sponsor, account, amount) {
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 registration key');
    u64(sponsor, 'Sponsor');
    u64(account, 'New account');
    u64(amount, 'Initial funding');
    const record = { account, public_key: createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url'), amount };
    const proof = sign(null, registrationMessage(genesis, sponsor, record), key).toString('base64url');
    const registration = { ...record, proof };
    verifyRegistration(genesis, sponsor, registration);
    return { RegisterAccount: registration };
}

export function verifyRegistration(genesis, sponsor, record) {
    fields(record, ['account', 'public_key', 'amount', 'proof'], 'account registration');
    u64(sponsor, 'Sponsor');
    const account = u64(record.account, 'New account');
    const amount = u64(record.amount, 'Initial funding');
    if (account === '0' || account === sponsor || genesis.keys.has(account)) {
        throw new Error('Cannot register the sponsor, a reserved ID, or a genesis account');
    }
    const key = publicKey(record.public_key);
    if (genesis.publicKeys.has(record.public_key)) throw new Error('Cannot register a genesis key again');
    const proof = base64url(record.proof, 64, 'registration proof');
    if (proof.length !== 64 || !verify(null, registrationMessage(genesis, sponsor, record), key, proof)) {
        throw new Error('Invalid new wallet proof');
    }
    return `{"RegisterAccount":{"account":${account},"public_key":${JSON.stringify(record.public_key)},"amount":${amount}}}`;
}

function registrationKeys(genesis, checkpoint) {
    const keys = new Map();
    if (checkpoint === undefined) return keys;
    const { ledger } = JSON.parse(checkpoint, (_key, value, context) =>
        typeof value === 'number' ? context.source : value);
    const used = new Set(genesis.publicKeys);
    for (const record of ledger.registrations ?? []) {
        const account = u64(record.account, 'Registered account');
        if (account === '0' || genesis.keys.has(account) || keys.has(account) || used.has(record.public_key)) {
            throw new Error('Invalid checkpoint account registry');
        }
        keys.set(account, publicKey(record.public_key));
        used.add(record.public_key);
    }
    return keys;
}

export function accountPublicKey(genesis, checkpoint, account) {
    const key = genesis.keys.get(account) ?? registrationKeys(genesis, checkpoint).get(account);
    return key?.export({ format: 'der', type: 'spki' }).toString('base64url');
}

export function authenticatedBlock(genesis, raw, checkpoint) {
    const block = JSON.parse(raw);
    fields(block, ['timestamp', 'gas_limit', 'transactions'], 'signed block');
    const timestamp = u64(block.timestamp, 'Block timestamp');
    const gasLimit = u64(block.gas_limit, 'Block gas limit');
    if (!Array.isArray(block.transactions)) throw new Error('Signed block transactions must be an array');

    const registered = registrationKeys(genesis, checkpoint);
    const transactions = block.transactions.map((tx, index) => {
        try {
            fields(tx, ['version', 'chain', 'account', 'nonce', 'gas_limit', 'command', 'signature'], 'transaction');
            const { command, parsed } = commandFrom(tx.command);
            const message = payload(genesis, tx);
            const key = genesis.keys.get(tx.account) ?? registered.get(tx.account);
            const signature = base64url(tx.signature, 64, 'signature');
            if (!key || signature.length !== 64 || !verify(null, message, key, signature)) {
                throw new Error('Invalid transaction signature or unknown account');
            }
            const executable = Object.hasOwn(parsed, 'RegisterAccount')
                ? verifyRegistration(genesis, tx.account, parsed.RegisterAccount)
                : command;
            return `{"signer":${tx.account},"nonce":${tx.nonce},"gas_limit":${tx.gas_limit},"command":${executable}}`;
        } catch (error) {
            throw new Error(`Transaction ${index + 1}: ${error.message}`);
        }
    });

    const fees = genesis.fees ? `,"fees":{"treasury":${genesis.fees.treasury},"gas_price":${genesis.fees.gas_price}}` : '';
    return `{"timestamp":${timestamp},"gas_limit":${gasLimit},"transactions":[${transactions.join(',')}]${fees}}`;
}
