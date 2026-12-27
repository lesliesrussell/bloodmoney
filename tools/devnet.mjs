import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openDevnet } from './devnet-store.mjs';
import { signedGenesis, u64 } from './signed.mjs';

const maxBody = 512 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

async function readJson(stream) {
    const buffers = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxBody) throw new Error('Request or block exceeds 512 KiB');
        buffers.push(chunk);
    }
    return JSON.parse(decoder.decode(Buffer.concat(buffers)));
}

function send(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function syncer(node, source) {
    let running = false;
    async function get(path) {
        const response = await fetch(new URL(path, source), { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok) throw new Error(`Producer returned HTTP ${response.status} for ${path}`);
        return readJson(response.body);
    }

    return async function sync() {
        if (running) throw new Error('Sync already in progress');
        running = true;
        try {
            const remote = await get('/head');
            const local = node.head();
            if ((remote.version ?? 1) !== local.version || remote.chain !== local.chain || !Number.isSafeInteger(remote.height) || remote.height < local.height) {
                throw new Error('Producer chain or height mismatch');
            }
            if (remote.height === local.height && (remote.hash !== local.hash || remote.state !== local.state)) {
                throw new Error('Producer disagrees with the local tip');
            }
            for (let height = local.height + 1; height <= remote.height; height += 1) {
                const block = await get(`/blocks/${height}`);
                if (block.height !== height ||
                    (height === remote.height && (block.hash !== remote.hash || block.state !== remote.state))) {
                    throw new Error('Producer block disagrees with the requested height or advertised tip');
                }
                node.import(block);
            }
            return node.head();
        } finally {
            running = false;
        }
    };
}

function serve(node, role, source, port) {
    const sync = role === 'verifier' ? syncer(node, source) : undefined;
    const server = createServer(async (request, response) => {
        try {
            if (request.method === 'GET' && request.url === '/head') {
                send(response, 200, node.head());
                return;
            }
            if (request.method === 'POST' && request.url === '/transactions' && role === 'producer') {
                send(response, 200, node.submit(await readJson(request)));
                return;
            }
            if (request.method === 'POST' && request.url === '/transactions/batch' && role === 'producer') {
                send(response, 200, node.submitBatch(await readJson(request)));
                return;
            }
            if (request.method === 'POST' && request.url === '/sync' && sync) {
                send(response, 200, await sync());
                return;
            }
            const route = request.method === 'GET' &&
                /^\/(blocks|receipts|accounts|registrations)\/([0-9a-f]+)$/.exec(request.url);
            if (route) {
                const [, collection, id] = route;
                let result;
                if (collection === 'blocks' && /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id))) {
                    result = node.block(Number(id));
                } else if (collection === 'receipts' && id.length === 64) {
                    result = node.receipt(id);
                } else if (collection === 'registrations') {
                    result = node.registration(u64(id, 'Account'));
                } else if (collection === 'accounts') {
                    result = node.account(u64(id, 'Account'));
                }
                if (result !== undefined) {
                    send(response, 200, result);
                    return;
                }
            }
            send(response, 404, { error: 'Endpoint or record not found' });
        } catch (error) {
            send(response, 400, { error: error.message });
        }
    });

    server.requestTimeout = 10000;
    server.on('close', () => node.close());
    server.on('error', (error) => {
        process.stderr.write(`devnet: ${error.message}\n`);
        node.close();
        process.exitCode = 1;
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => server.close());
    }
    server.listen(port, '127.0.0.1', () => {
        process.stdout.write(JSON.stringify({ role, url: `http://127.0.0.1:${server.address().port}` }) + '\n');
    });
}

try {
    const args = process.argv.slice(2);
    const [role, database, genesis, portText, source] = args;
    if (!database || !genesis || !/^(0|[1-9][0-9]{0,4})$/.test(portText ?? '') ||
        Number(portText) > 65535 ||
        !((role === 'producer' && args.length === 4) ||
          (role === 'verifier' && args.length === 5 && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(source)))) {
        throw new Error('Usage: devnet.mjs producer DB GENESIS PORT | verifier DB GENESIS PORT PRODUCER_URL');
    }
    const config = signedGenesis(readFileSync(genesis, 'utf8'));
    serve(openDevnet(database, config, role), role, source, Number(portText));
} catch (error) {
    process.stderr.write(`devnet: ${error.message}\n`);
    process.exitCode = 1;
}
