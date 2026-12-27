import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const name = 'SHA256SUMS';

function files(directory, prefix = '') {
    const result = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (entry.isDirectory()) result.push(...files(join(directory, entry.name), path + '/'));
        else if (entry.isFile() && path !== name) result.push(path);
        else if (!entry.isFile()) throw new Error(`Unexpected release entry: ${path}`);
    }
    return result;
}

export function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function manifest(root) {
    return files(root).sort().map((path) => `${sha256(readFileSync(join(root, path)))}  ${path}\n`).join('');
}

export function verifyRelease(root) {
    const expected = readFileSync(join(root, name), 'utf8');
    if (manifest(root) !== expected) throw new Error('Release contents do not match SHA256SUMS');
    return JSON.parse(readFileSync(join(root, 'RELEASE.json'), 'utf8'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const [mode, path] = process.argv.slice(2);
    if (mode === 'write' && path) writeFileSync(join(path, name), manifest(path));
    else if (mode === 'archive' && path) process.stdout.write(`${sha256(readFileSync(path))}  ${path.split('/').at(-1)}\n`);
    else throw new Error('Usage: manifest.mjs write DIRECTORY | archive FILE');
}
