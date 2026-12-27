import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signedGenesis } from '../tools/signed.mjs';
import { verifyRelease } from './manifest.mjs';

const bundle = fileURLToPath(new URL('../', import.meta.url));
const bin = (name) => join(bundle, 'bin', name);
const comet = bin('cometbft');

function run(executable, args) {
    const result = spawnSync(executable, args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.error?.message ?? (result.stderr || result.stdout));
    return result.stdout.trim();
}

async function localPorts() {
    const sockets = Array.from({ length: 12 }, () => createServer());
    try {
        await Promise.all(sockets.map(async (socket) => {
            socket.listen(0, '127.0.0.1');
            await once(socket, 'listening');
        }));
        return sockets.map((socket) => socket.address().port);
    } finally {
        await Promise.all(sockets.filter((socket) => socket.listening)
            .map((socket) => new Promise((done) => socket.close(done))));
    }
}

function replaceToml(config, key, value) {
    const pattern = new RegExp(`^${key} = .*$`, 'm');
    if (!pattern.test(config)) throw new Error(`CometBFT configuration lacks ${key}`);
    return config.replace(pattern, `${key} = ${value}`);
}

async function init(path, file, hosts) {
    if (hosts.length !== 0 && (hosts.length !== 4 || new Set(hosts).size !== 4 ||
        hosts.some((host) => !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host)))) {
        throw new Error('Supply four distinct validator hostnames or IPv4 addresses, or omit all four for loopback');
    }
    const signing = signedGenesis(readFileSync(file, 'utf8'));
    const ports = hosts.length ? undefined : await localPorts();
    const home = resolve(path);
    mkdirSync(home, { mode: 0o700 });

    run(comet, ['testnet', '--home', join(home, 'bootstrap'), '--v', '4', '--initial-height', '1',
        '--o', home, '--populate-persistent-peers=false']);
    const nodes = Array.from({ length: 4 }, (_, index) => {
        const nodeHome = join(home, `node${index}`);
        const peerPort = ports?.[index * 3 + 1] ?? 26656;
        const peerHost = hosts[index] ?? '127.0.0.1';
        return {
            home: nodeHome,
            peer: `${run(comet, ['show-node-id', '--home', nodeHome])}@${peerHost}:${peerPort}`,
            abci: `127.0.0.1:${ports?.[index * 3] ?? 26658}`,
            p2p: `tcp://${hosts.length ? '0.0.0.0' : '127.0.0.1'}:${peerPort}`,
            rpc: `http://127.0.0.1:${ports?.[index * 3 + 2] ?? 26657}`,
        };
    });
    const genesis = JSON.parse(readFileSync(join(nodes[0].home, 'config', 'genesis.json'), 'utf8'));
    genesis.chain_id = signing.chainId;
    genesis.app_state = { bloodmoney_chain: signing.chain };
    const cometGenesis = JSON.stringify(genesis, null, 2) + '\n';

    for (const node of nodes) {
        chmodSync(node.home, 0o700);
        const directory = join(node.home, 'config');
        const configFile = join(directory, 'config.toml');
        let config = readFileSync(configFile, 'utf8');
        config = replaceToml(config, 'persistent_peers', JSON.stringify(nodes.filter((other) => other !== node)
            .map((other) => other.peer).join(',')));
        config = replaceToml(config, 'pex', 'false');
        if (hosts.length) config = replaceToml(config, 'external_address', JSON.stringify(node.peer.split('@')[1]));
        else config = replaceToml(config, 'timeout_commit', '"500ms"');
        writeFileSync(configFile, config);
        writeFileSync(join(directory, 'genesis.json'), cometGenesis);
        writeFileSync(join(directory, 'bloodmoney-genesis.json'), signing.raw + '\n');
        writeFileSync(join(directory, 'bloodmoney-node.json'), JSON.stringify({ abci: node.abci, p2p: node.p2p, rpc: node.rpc }, null, 2) + '\n');
    }

    const shared = join(home, 'shared');
    mkdirSync(shared);
    writeFileSync(join(shared, 'genesis.json'), cometGenesis);
    writeFileSync(join(shared, 'bloodmoney-genesis.json'), signing.raw + '\n');
    return { chain: signing.chainId, genesis: shared, nodes };
}

function config(home) {
    return JSON.parse(readFileSync(join(home, 'config', 'bloodmoney-node.json'), 'utf8'));
}

function processExit(child) {
    return new Promise((done, fail) => {
        child.once('error', fail);
        child.once('exit', (code, signal) => done({ code, signal }));
    });
}

async function start(home) {
    const settings = config(home);
    const library = process.platform === 'darwin' ? 'libbloodmoney_runtime.dylib' : 'libbloodmoney_runtime.so';
    const env = {
        ...process.env,
        BLOODMONEY_CHECKPOINT: bin('bloodmoney-checkpoint'),
        BLOODMONEY_GUEST_RUNTIME: join(bundle, 'lib', library),
    };
    const app = spawn(bin('bloodmoney-abci'), ['-listen', settings.abci, '-script', join(bundle, 'tools', 'consensus-app.mjs'),
        '-db', join(home, 'data', 'bloodmoney.db'), '-genesis', join(home, 'config', 'bloodmoney-genesis.json')],
    { stdio: ['ignore', 'inherit', 'pipe'], env });
    const appExit = processExit(app);
    let validator;
    let validatorExit;
    let stopping = false;
    function stop() {
        stopping = true;
        if (validator) validator.kill('SIGTERM');
        else app.kill('SIGTERM');
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    let timer;
    try {
        let line = '';
        const ready = new Promise((done) => {
            app.stderr.setEncoding('utf8').on('data', (chunk) => {
                process.stderr.write(chunk);
                line = (line + chunk).slice(-4096);
                if (line.includes('BloodMoney ABCI listening on')) done(true);
            });
        });
        const started = await Promise.race([
            ready,
            appExit.then(() => false),
            new Promise((done) => { timer = setTimeout(() => done(false), 15000); }),
        ]);
        if (!started) {
            if (stopping) return;
            throw new Error('ABCI process failed to become ready');
        }
        if (stopping) return;
        validator = spawn(comet, ['start', '--home', home, '--proxy_app', `tcp://${settings.abci}`,
            '--p2p.laddr', settings.p2p, '--rpc.laddr', settings.rpc.replace(/^http:/, 'tcp:')],
        { stdio: 'inherit' });
        validatorExit = processExit(validator);
        const stopped = await Promise.race([appExit, validatorExit]);
        if (!stopping) throw new Error(`Validator or ABCI exited unexpectedly (${stopped.signal ?? stopped.code})`);
    } finally {
        clearTimeout(timer);
        if (validator) validator.kill('SIGTERM');
        if (validatorExit) await validatorExit.catch(() => {});
        app.kill('SIGTERM');
        await appExit.catch(() => {});
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}

async function rpc(home, method, params = {}) {
    const url = config(home).rpc;
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(url)) throw new Error('RPC requires a configured loopback address');
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error.data ?? payload.error.message);
    return payload.result;
}

async function status(home) {
    const [node, info] = await Promise.all([rpc(home, 'status'), rpc(home, 'abci_info')]);
    const chain = node.sync_info;
    const application = info.response;
    return {
        chain: node.node_info.network,
        node_id: node.node_info.id,
        catching_up: chain.catching_up,
        consensus_height: chain.latest_block_height,
        application_height: application.last_block_height ?? '0',
        application_hash: Buffer.from(application.last_block_app_hash ?? '', 'base64').toString('hex'),
    };
}

async function main([action, home, argument, ...rest]) {
    if (action === 'verify' && home === undefined) return verifyRelease(bundle);
    if (action === 'init' && home && argument) return init(home, argument, rest);
    if (action === 'start' && home && argument === undefined) return start(resolve(home));
    if (action === 'status' && home && argument === undefined) return status(home);
    if (action === 'submit' && home && argument && rest.length === 0) {
        return rpc(home, 'broadcast_tx_commit', { tx: readFileSync(argument).toString('base64') });
    }
    if (action === 'query' && home && argument && rest.length === 0) {
        const { response } = await rpc(home, 'abci_query', { path: argument, data: '' });
        if (response.code) throw new Error(response.log);
        return Buffer.from(response.value, 'base64').toString();
    }
    throw new Error('Usage: operator.mjs verify | init NETWORK GENESIS [HOST1 HOST2 HOST3 HOST4] | start NODE | status NODE | submit NODE ENVELOPE | query NODE PATH');
}

try {
    const result = await main(process.argv.slice(2));
    if (typeof result === 'string') process.stdout.write(result + '\n');
    else if (result !== undefined) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} catch (error) {
    process.stderr.write(`bloodmoney operator: ${error.message}\n`);
    process.exitCode = 1;
}
