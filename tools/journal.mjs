import { spawnSync } from 'node:child_process';
import { accessSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { authenticatedBlock, signedGenesis, signingDomain } from './signed.mjs';

const checkpointInputLimit = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function readJson(path, label, wantArray) {
    const raw = decoder.decode(readFileSync(path)).trim();
    const value = JSON.parse(raw);
    if (wantArray ? !Array.isArray(value) : value === null || Array.isArray(value) || typeof value !== 'object') {
        throw new Error(`${label} must be a JSON ${wantArray ? 'array' : 'object'}`);
    }
    // Pass the original JSON to Blood so full-width u64s survive transport.
    return raw;
}

export function execute({ genesis = 'null', checkpoint = 'null', block = 'null', accounts = '[]' }) {
    const input = `{"genesis":${genesis},"checkpoint":${checkpoint},"block":${block},"accounts":${accounts}}`;
    if (Buffer.byteLength(input) > checkpointInputLimit) {
        throw new Error('Checkpoint, block and query exceed the 8 MiB executor input limit');
    }
    const binary = resolve(process.env.BLOODMONEY_CHECKPOINT ?? './bloodmoney-checkpoint');
    const result = spawnSync(binary, [], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `Checkpoint executor stopped (${result.signal ?? result.status})`);
    }
    const response = JSON.parse(result.stdout);
    if (Buffer.byteLength(response.checkpoint) + 128 > checkpointInputLimit) {
        throw new Error('Resulting checkpoint exceeds the executor input limit');
    }
    return response;
}

export function transaction(db, begin, work) {
    db.exec(begin);
    try {
        const result = work();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
    }
}

function readSigningConfig(db) {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'signing_config'").get();
    if (!table) return undefined;
    const hasDomain = db.prepare("SELECT 1 FROM pragma_table_info('signing_config') WHERE name = 'domain'").get();
    if (!hasDomain) throw new Error('Signed journal uses a prior protocol identity');
    const row = db.prepare('SELECT document, domain FROM signing_config WHERE id = 1').get();
    if (!row) throw new Error('Journal signing configuration is missing');
    if (row.domain !== signingDomain) throw new Error('Signed journal uses a different protocol identity');
    return signedGenesis(row.document);
}

function ensureCheckpoints(db, genesis, signing) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS executions (
            height INTEGER PRIMARY KEY CHECK (height >= 0),
            checkpoint TEXT NOT NULL,
            receipt TEXT,
            CHECK ((height = 0 AND receipt IS NULL) OR (height > 0 AND receipt IS NOT NULL))
        ) STRICT;
    `);
    if (db.prepare('SELECT 1 FROM executions WHERE height = 0').get()) return;

    // Upgrade an existing log atomically by building each checkpoint in order.
    let result = execute({ genesis });
    const save = db.prepare('INSERT INTO executions VALUES (?, ?, ?)');
    save.run(0, result.checkpoint, null);
    let expected = 1;
    for (const { height, body } of db.prepare('SELECT height, body FROM blocks ORDER BY height').iterate()) {
        if (height !== expected) throw new Error(`Missing block at height ${expected}`);
        result = execute({ checkpoint: result.checkpoint, block: signing ? authenticatedBlock(signing, body, result.checkpoint) : body });
        save.run(height, result.checkpoint, result.receipt);
        expected += 1;
    }
}

export function initialize(db, genesis, signing, includeReport = true) {
    return transaction(db, 'BEGIN IMMEDIATE', () => {
        db.exec(`
            CREATE TABLE IF NOT EXISTS genesis (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                allocations TEXT NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS blocks (
                height INTEGER PRIMARY KEY CHECK (height > 0),
                body TEXT NOT NULL
            ) STRICT;
        `);
        const existing = db.prepare('SELECT allocations FROM genesis WHERE id = 1').get();
        const previousSigning = readSigningConfig(db);
        if (existing && previousSigning?.raw !== signing?.raw) {
            throw new Error('Journal already uses a different signing configuration');
        }
        if (existing && existing.allocations !== genesis) {
            throw new Error('Journal already has a different genesis document');
        }
        if (!existing) {
            db.prepare('INSERT INTO genesis VALUES (1, ?)').run(genesis);
            if (signing) {
                db.exec(`CREATE TABLE signing_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    document TEXT NOT NULL,
                    domain TEXT NOT NULL
                ) STRICT`);
                db.prepare('INSERT INTO signing_config VALUES (1, ?, ?)').run(signing.raw, signingDomain);
            }
        }
        ensureCheckpoints(db, genesis, signing);
        if (includeReport) return reportAt(db, 0, '[]');
    });
}

function readGenesis(db) {
    const genesis = db.prepare('SELECT allocations FROM genesis WHERE id = 1').get();
    if (!genesis) throw new Error('Journal has no genesis');
    return genesis.allocations;
}

export function tip(db) {
    return db.prepare('SELECT COALESCE(MAX(height), 0) AS height FROM blocks').get().height;
}

export function readCheckpoint(db, height) {
    const result = db.prepare('SELECT checkpoint FROM executions WHERE height = ?').get(height);
    if (!result) throw new Error(`Missing checkpoint at height ${height}`);
    return result.checkpoint;
}

function report(db, height, summary) {
    const receipts = db.prepare('SELECT receipt FROM executions WHERE height BETWEEN 1 AND ? ORDER BY height')
        .all(height).map(({ receipt }) => receipt);
    if (receipts.length !== height) throw new Error(`Missing receipts through height ${height}`);
    return `{"blocks":[${receipts.join(',')}],${summary.slice(1)}\n`;
}

function reportAt(db, height, accounts) {
    const result = execute({ checkpoint: readCheckpoint(db, height), accounts });
    return report(db, height, result.summary);
}

export function storeBlock(db, height, body, result) {
    db.prepare('INSERT INTO blocks (height, body) VALUES (?, ?)').run(height, body);
    db.prepare('INSERT INTO executions VALUES (?, ?, ?)').run(height, result.checkpoint, result.receipt);
}

function append(db, height, body, accounts) {
    return transaction(db, 'BEGIN IMMEDIATE', () => {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'devnet_blocks'").get()) {
            throw new Error('Submit blocks to this journal through the devnet node');
        }
        const signing = readSigningConfig(db);
        ensureCheckpoints(db, readGenesis(db), signing);
        const current = tip(db);
        if (height <= current) {
            const saved = db.prepare('SELECT body FROM blocks WHERE height = ?').get(height);
            if (saved?.body !== body) throw new Error(`Height ${height} already contains a different block`);
            return reportAt(db, height, accounts);
        }
        if (height !== current + 1) {
            throw new Error(`Expected height ${current + 1}, received ${height}`);
        }
        const checkpoint = readCheckpoint(db, current);
        const block = signing ? authenticatedBlock(signing, body, checkpoint) : body;
        const result = execute({ checkpoint, block, accounts });
        storeBlock(db, height, body, result);
        return report(db, height, result.summary);
    });
}

function verifyHistory(db, expected, accounts) {
    return transaction(db, 'BEGIN', () => {
        const signing = readSigningConfig(db);
        if (signing?.raw !== expected.raw || readGenesis(db) !== expected.allocations) {
            throw new Error('Journal genesis differs from the supplied signed genesis');
        }
        let result = execute({ genesis: expected.allocations, accounts });
        if (result.checkpoint !== readCheckpoint(db, 0)) throw new Error('Genesis checkpoint mismatch');
        const receipts = [];
        const saved = db.prepare('SELECT checkpoint, receipt FROM executions WHERE height = ?');
        for (const { height, body } of db.prepare('SELECT height, body FROM blocks ORDER BY height').iterate()) {
            if (height !== receipts.length + 1) throw new Error(`Unexpected block height ${height}`);
            result = execute({ checkpoint: result.checkpoint, block: authenticatedBlock(signing, body, result.checkpoint), accounts });
            const stored = saved.get(height);
            if (result.checkpoint !== stored?.checkpoint || result.receipt !== stored?.receipt) {
                throw new Error(`Checkpoint or receipt mismatch at height ${height}`);
            }
            receipts.push(result.receipt);
        }
        return `{"blocks":[${receipts.join(',')}],${result.summary.slice(1)}\n`;
    });
}

function run([command, path, ...args]) {
    const initializeCommand = command === 'init' || command === 'init-signed';
    if (!path || !(
        (initializeCommand && args.length === 1) ||
        (command === 'verify' && (args.length === 1 || args.length === 2)) ||
        (command === 'append' && (args.length === 2 || args.length === 3)) ||
        (command === 'replay' && args.length <= 1)
    )) {
        throw new Error('Usage: journal.mjs init DB GENESIS | init-signed DB GENESIS | append DB HEIGHT BLOCK [ACCOUNTS] | replay DB [ACCOUNTS] | verify DB GENESIS [ACCOUNTS]');
    }

    if (!initializeCommand) accessSync(path);
    const db = new DatabaseSync(path);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('PRAGMA synchronous = FULL');
        if (command === 'init') {
            return initialize(db, readJson(args[0], 'Genesis', true));
        }
        if (command === 'init-signed') {
            const signing = signedGenesis(readJson(args[0], 'Signed genesis', false));
            return initialize(db, signing.allocations, signing);
        }
        const accountsPath = args[command === 'append' ? 2 : command === 'verify' ? 1 : 0];
        const accounts = accountsPath === undefined ? '[]' : readJson(accountsPath, 'Accounts', true);
        if (command === 'verify') {
            return verifyHistory(db, signedGenesis(readJson(args[0], 'Signed genesis', false)), accounts);
        }
        if (command === 'append') {
            const height = Number(args[0]);
            if (!/^[1-9][0-9]*$/.test(args[0]) || !Number.isSafeInteger(height)) {
                throw new Error('Height must be a positive safe integer');
            }
            return append(db, height, readJson(args[1], 'Block', false), accounts);
        }
        const hasCheckpoints = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'executions'").get();
        if (!hasCheckpoints) {
            transaction(db, 'BEGIN IMMEDIATE', () => ensureCheckpoints(db, readGenesis(db), readSigningConfig(db)));
        }
        return transaction(db, 'BEGIN', () => reportAt(db, tip(db), accounts));
    } finally {
        db.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        process.stdout.write(run(process.argv.slice(2)));
    } catch (error) {
        process.stderr.write(`journal: ${error.message}\n`);
        process.exitCode = 1;
    }
}
