import { DatabaseSync } from 'node:sqlite';
import { execute, initialize, readCheckpoint, storeBlock, tip, transaction } from './journal.mjs';
import { accountPublicKey, authenticatedBlock } from './signed.mjs';
import {
    blockGasLimit, blockHash, digest, hashTuple, maxBlockBytes, maxTransactions,
    protocolVersion, receiptsCommitment, stateCommitment, transactionId,
} from './block-protocol.mjs';

function genesisHead(db, chain, version) {
    const checkpoint = readCheckpoint(db, 0);
    const state = version === 1 ? digest(checkpoint) : stateCommitment(checkpoint);
    return { chain, version, height: 0, state, hash: hashTuple(`bloodmoney-devnet-genesis-v${version}`, chain, state) };
}

function blockAt(db, height) {
    return db.prepare(`
        SELECT d.height, d.parent, d.hash, d.state, d.receipts, b.body
        FROM devnet_blocks d JOIN blocks b USING (height)
        WHERE d.height = ?
    `).get(height);
}

function head(db, genesis) {
    const row = db.prepare('SELECT height, hash, state FROM devnet_blocks ORDER BY height DESC LIMIT 1').get();
    return row ? { chain: genesis.chain, version: genesis.version, ...row } : genesis;
}

function receiptAt(db, id) {
    const row = db.prepare(`
        SELECT d.height, d.hash, t.position, e.receipt FROM devnet_transactions t
        JOIN devnet_blocks d USING (height)
        JOIN executions e USING (height) WHERE t.id = ?
    `).get(id);
    if (!row) return undefined;
    return `{"id":"${id}","height":${row.height},"block":"${row.hash}","index":${row.position},"execution":${row.receipt}}`;
}

function matchPrevious(expected, previous, height) {
    if ((expected.version ?? 1) !== previous.version ||
        expected.height !== height || expected.parent !== previous.hash || expected.chain !== previous.chain) {
        throw new Error('Block version, height, parent or chain mismatch');
    }
}

function prepareBlock(signing, version, body, checkpoint) {
    if (Buffer.byteLength(body) > maxBlockBytes) throw new Error('Block body exceeds 256 KiB');
    const { timestamp, transactions, gas_limit: gasLimit } = JSON.parse(body);
    const minimum = version === 1 ? 1 : 0;
    const maximum = version === 1 ? 1 : maxTransactions;
    if (gasLimit !== blockGasLimit) throw new Error('Block gas limit differs from the devnet schedule');
    if (!Array.isArray(transactions) || transactions.length < minimum || transactions.length > maximum) {
        throw new Error(`Block must contain ${minimum}–${maximum} signed transactions`);
    }

    const block = authenticatedBlock(signing, body, checkpoint);
    const ids = transactions.map(transactionId);
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate transaction in proposed block');

    return { block, ids, timestamp, checkpoint };
}

function executeBlock(db, signing, previous, body, prepared, expected) {
    const height = previous.height + 1;
    const { block, ids, timestamp, checkpoint } = prepared;
    const seen = db.prepare('SELECT 1 FROM devnet_transactions WHERE id = ?');
    if (ids.some((id) => seen.get(id))) throw new Error('Transaction already committed');

    const result = execute({ checkpoint, block });
    const legacy = previous.version === 1;
    const state = legacy ? digest(result.checkpoint) : stateCommitment(result.checkpoint);
    const receipts = legacy ? digest(result.receipt) : receiptsCommitment(result.receipt);
    const hash = legacy
        ? hashTuple('bloodmoney-devnet-block-v1', signing.chain, height, previous.hash, body, state, receipts)
        : blockHash(signing.chain, height, previous.hash, timestamp, ids, state, receipts);
    if (expected && (expected.hash !== hash || expected.state !== state || expected.receipts !== receipts)) {
        throw new Error('Block or execution commitment mismatch');
    }

    return { height, parent: previous.hash, hash, state, receipts, body, ids, result };
}

function commitBlock(db, block) {
    storeBlock(db, block.height, block.body, block.result);
    db.prepare('INSERT INTO devnet_blocks VALUES (?, ?, ?, ?, ?, ?)').run(
        block.height, block.parent, block.hash, block.state, block.receipts, block.ids[0] ?? `empty:${block.height}`,
    );
    const register = db.prepare('INSERT INTO devnet_transactions VALUES (?, ?, ?)');
    block.ids.forEach((id, index) => register.run(id, block.height, index));
}

function registerNode(db, role, mode) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS devnet_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            role TEXT NOT NULL CHECK (role IN ('producer', 'verifier')),
            version INTEGER NOT NULL,
            mode TEXT NOT NULL CHECK (mode IN ('devnet', 'consensus'))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS devnet_blocks (
            height INTEGER PRIMARY KEY,
            parent TEXT NOT NULL,
            hash TEXT NOT NULL UNIQUE,
            state TEXT NOT NULL,
            receipts TEXT NOT NULL,
            tx_id TEXT NOT NULL UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS devnet_transactions (
            id TEXT PRIMARY KEY,
            height INTEGER NOT NULL,
            position INTEGER NOT NULL,
            UNIQUE (height, position)
        ) STRICT;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('devnet_config') WHERE name = 'version'").get()) {
        db.exec(`
            ALTER TABLE devnet_config ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
            INSERT INTO devnet_transactions SELECT tx_id, height, 0 FROM devnet_blocks;
        `);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('devnet_config') WHERE name = 'mode'").get()) {
        db.exec("ALTER TABLE devnet_config ADD COLUMN mode TEXT NOT NULL DEFAULT 'devnet'");
    }
    const existing = db.prepare('SELECT role, version, mode FROM devnet_config WHERE id = 1').get();
    if (existing && existing.mode !== mode) throw new Error('Database belongs to another execution mode');
    if (existing && existing.role !== role) throw new Error('Database is assigned to another devnet role');
    if (tip(db) !== db.prepare('SELECT COALESCE(MAX(height), 0) AS height FROM devnet_blocks').get().height) {
        throw new Error('Use a fresh journal to start this devnet');
    }
    if (existing) {
        if (existing.version !== 1 && existing.version !== protocolVersion) throw new Error('Unsupported stored block protocol');
        return existing.version;
    }
    db.prepare('INSERT INTO devnet_config (id, role, version, mode) VALUES (1, ?, ?, ?)').run(role, protocolVersion, mode);
    return protocolVersion;
}

export function openDevnet(path, signing, role, mode = 'devnet') {
    const db = new DatabaseSync(path);
    let genesis;
    try {
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
        initialize(db, signing.allocations, signing, false);
        const version = transaction(db, 'BEGIN IMMEDIATE', () => registerNode(db, role, mode));
        genesis = genesisHead(db, signing.chain, version);
    } catch (error) {
        db.close();
        throw error;
    }

    function submitBatch(transactions, single) {
        if (role !== 'producer') throw new Error('Only the producer accepts transactions');
        if (!Array.isArray(transactions) || transactions.length === 0) throw new Error('Block must contain signed transactions');
        return transaction(db, 'BEGIN IMMEDIATE', () => {
            const previous = head(db, genesis);
            const previousTime = previous.height ? BigInt(JSON.parse(blockAt(db, previous.height).body).timestamp) : 0n;
            const wallTime = BigInt(Math.floor(Date.now() / 1000));
            const timestamp = String(wallTime > previousTime ? wallTime : previousTime);
            const body = JSON.stringify({ timestamp, gas_limit: blockGasLimit, transactions });

            // Validate before using envelope IDs for retry lookup.
            const prepared = prepareBlock(signing, previous.version, body, readCheckpoint(db, previous.height));
            if (single) {
                const existing = receiptAt(db, prepared.ids[0]);
                if (existing) return existing;
            }
            const block = executeBlock(db, signing, previous, body, prepared);
            commitBlock(db, block);
            return single ? receiptAt(db, block.ids[0]) : { height: block.height, block: block.hash, transactions: block.ids };
        });
    }

    function runProposal(proposal, verifyCommitments) {
        if (typeof proposal?.body !== 'string') throw new Error('Missing signed block body');
        const previous = head(db, genesis);
        matchPrevious(proposal, previous, previous.height + 1);
        const prepared = prepareBlock(signing, previous.version, proposal.body, readCheckpoint(db, previous.height));
        return executeBlock(db, signing, previous, proposal.body, prepared, verifyCommitments ? proposal : undefined);
    }

    return {
        close() { db.close(); },
        head() { return head(db, genesis); },
        block(height) {
            const block = blockAt(db, height);
            return block && { chain: signing.chain, version: genesis.version, ...block };
        },
        receipt(id) { return receiptAt(db, id); },
        registration(account) {
            const index = head(db, genesis).height;
            const publicKey = accountPublicKey(signing, readCheckpoint(db, index), account);
            return publicKey && { account, public_key: publicKey };
        },
        account(account) {
            const index = head(db, genesis).height;
            return execute({ checkpoint: readCheckpoint(db, index), accounts: `[${account}]` }).summary;
        },
        submit(tx) { return submitBatch([tx], true); },
        submitBatch(transactions) { return submitBatch(transactions, false); },
        check(tx) {
            authenticatedBlock(signing, JSON.stringify({ timestamp: "0", gas_limit: blockGasLimit, transactions: [tx] }), readCheckpoint(db, head(db, genesis).height));
            return !receiptAt(db, transactionId(tx));
        },
        preview(proposal, includeReceipt = false) {
            return transaction(db, 'BEGIN', () => {
                const result = runProposal(proposal, false);
                return { chain: signing.chain, version: genesis.version, height: result.height,
                    parent: result.parent, hash: result.hash, state: result.state, receipts: result.receipts, body: result.body,
                    ...(includeReceipt ? { execution: result.result.receipt } : {}) };
            });
        },
        import(block) {
            if (role !== 'verifier') throw new Error('Only a verifier imports blocks');
            return transaction(db, 'BEGIN IMMEDIATE', () => {
                commitBlock(db, runProposal(block, true));
            });
        },
    };
}
