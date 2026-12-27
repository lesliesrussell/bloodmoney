import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const journal = fileURLToPath(new URL('./journal.mjs', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('../examples/replay.json', import.meta.url), 'utf8'));

function workspace(t) {
    const path = mkdtempSync(join(tmpdir(), 'bloodmoney-journal-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return {
        db: join(path, 'chain.sqlite'),
        file(name, content) {
            const target = join(path, name);
            writeFileSync(target, content);
            return target;
        },
    };
}

function invoke(...args) {
    return spawnSync(process.execPath, ['--no-warnings', journal, ...args], { encoding: 'utf8' });
}

function success(result) {
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
}

function failure(result, expected) {
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, expected);
}

test('journal reopens, retries by height, and rolls back invalid blocks', (t) => {
    const { db, file } = workspace(t);
    const genesis = file('genesis.json', JSON.stringify(fixture.genesis));
    const first = file('first.json', JSON.stringify(fixture.blocks[0]));
    const second = file('second.json', JSON.stringify(fixture.blocks[1]));
    const accounts = file('accounts.json', JSON.stringify(fixture.accounts));
    const bad = file('bad.json', '{"timestamp":99,"gas_limit":0,"transactions":[]}');

    success(invoke('init', db, genesis));
    failure(invoke('append', db, '2', second), /Expected height 1/);
    const original = success(invoke('append', db, '1', first, accounts));
    failure(invoke('append', db, '2', bad), /Block timestamp precedes checkpoint timestamp/);
    const final = success(invoke('append', db, '2', second, accounts));
    assert.equal(success(invoke('replay', db, accounts)), final);
    assert.equal(success(invoke('append', db, '1', first, accounts)), original);
    failure(invoke('append', db, '1', second), /already contains a different block/);
    assert.deepEqual(JSON.parse(final).accounts.map(({ balance }) => balance), [60, 25, 15]);
});

test('concurrent appenders cannot both commit conflicting blocks at one height', async (t) => {
    const { db, file } = workspace(t);
    const genesis = file('genesis.json', '[]');
    const first = file('first.json', '{"timestamp":1,"gas_limit":0,"transactions":[]}');
    const other = file('other.json', '{"timestamp":2,"gas_limit":0,"transactions":[]}');
    success(invoke('init', db, genesis));

    function compete(block) {
        return new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ['--no-warnings', journal, 'append', db, '1', block]);
            let stderr = '';
            child.stdout.resume();
            child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
            child.on('error', reject);
            child.on('close', (status) => resolve({ status, stderr }));
        });
    }

    const results = await Promise.all([compete(first), compete(other)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [0, 1]);
    assert.match(results.find(({ status }) => status === 1).stderr, /already contains a different block/);
    assert.equal(JSON.parse(success(invoke('replay', db))).blocks.length, 1);
});

test('journal preserves full-width account IDs and amounts', (t) => {
    const { db, file } = workspace(t);
    const max = '18446744073709551615';
    const genesis = file('genesis.json', `[{"account":${max},"amount":${max}}]`);
    const accounts = file('accounts.json', `[${max}]`);
    success(invoke('init', db, genesis));
    const output = success(invoke('replay', db, accounts));
    assert.ok(output.includes(`"account":${max},"balance":${max}`));
});

test('an older journal backfills checkpoints and keeps its history', (t) => {
    const { db, file } = workspace(t);
    const accounts = file('accounts.json', JSON.stringify(fixture.accounts));
    const second = file('second.json', JSON.stringify(fixture.blocks[1]));
    const legacy = new DatabaseSync(db);
    try {
        legacy.exec('CREATE TABLE genesis (id INTEGER PRIMARY KEY, allocations TEXT NOT NULL); CREATE TABLE blocks (height INTEGER PRIMARY KEY, body TEXT NOT NULL)');
        legacy.prepare('INSERT INTO genesis VALUES (1, ?)').run(JSON.stringify(fixture.genesis));
        legacy.prepare('INSERT INTO blocks VALUES (1, ?)').run(JSON.stringify(fixture.blocks[0]));
    } finally {
        legacy.close();
    }
    const migrated = JSON.parse(success(invoke('replay', db, accounts)));
    assert.equal(migrated.blocks.length, 1);
    assert.equal(migrated.locked_supply, 40);
    const result = JSON.parse(success(invoke('append', db, '2', second, accounts)));
    assert.deepEqual(result.blocks[0], migrated.blocks[0]);
    assert.deepEqual(result.accounts.map(({ balance }) => balance), [60, 25, 15]);
});
