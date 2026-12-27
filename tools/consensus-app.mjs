import { readFileSync } from 'node:fs';
import { blockGasLimit, maxBlockBytes, maxTransactions, protocolVersion, transactionId } from './block-protocol.mjs';
import { openDevnet } from './devnet-store.mjs';
import { signedGenesis, u64 } from './signed.mjs';

function propose(node, height, timestamp, transactions) {
    const head = node.head();
    return node.preview({
        chain: head.chain,
        version: protocolVersion,
        height,
        parent: head.hash,
        body: JSON.stringify({ timestamp, gas_limit: blockGasLimit, transactions }),
    }, true);
}

function prepare(node, request) {
    const transactions = [];
    const raw = [];
    const seen = new Set();
    let bodySize = Buffer.byteLength(JSON.stringify({ timestamp: request.timestamp, gas_limit: blockGasLimit, transactions: [] }));
    for (const candidate of request.txs ?? []) {
        if (transactions.length === maxTransactions) break;
        try {
            const tx = JSON.parse(candidate);
            if (!node.check(tx)) continue;
            const id = transactionId(tx);
            if (seen.has(id)) continue;
            const size = Buffer.byteLength(JSON.stringify(tx)) + (transactions.length ? 1 : 0);
            if (bodySize + size > maxBlockBytes) continue;
            bodySize += size;
            seen.add(id);
            transactions.push(tx);
            raw.push(candidate);
        } catch {
            // Batch selection skips envelopes that fail authentication or decoding.
        }
    }
    try {
        propose(node, request.height, request.timestamp, transactions);
        return { txs: raw };
    } catch {
        // A correctly signed but malformed command cannot poison the proposal.
        propose(node, request.height, request.timestamp, []);
        const valid = [];
        const selected = [];
        for (let i = 0; i < transactions.length; i += 1) {
            try {
                propose(node, request.height, request.timestamp, [...valid, transactions[i]]);
                valid.push(transactions[i]);
                selected.push(raw[i]);
            } catch {
                // Keep the last executable prefix and try the next candidate.
            }
        }
        return { txs: selected };
    }
}

function run(node, request, signing) {
    switch (request.method) {
        case 'info': return { ...node.head(), network: signing.chainId };
        case 'check': {
            const tx = JSON.parse(request.tx);
            if (!node.check(tx)) throw new Error('Transaction already committed');
            const previous = node.head().height;
            const timestamp = previous ? JSON.parse(node.block(previous).body).timestamp : '0';
            const preview = propose(node, previous + 1, timestamp, [tx]);
            if (signing.fees) {
                const [receipt] = JSON.parse(preview.execution).receipts;
                if (receipt.fee === undefined) throw new Error(receipt.error ?? 'Transaction was not admitted');
            }
            return {};
        }
        case 'prepare': return prepare(node, request);
        case 'preview': {
            const block = propose(node, request.height, request.timestamp, (request.txs ?? []).map((tx) => JSON.parse(tx)));
            const { execution, ...proposal } = block;
            return { proposal, execution };
        }
        case 'commit': {
            const current = node.head();
            if (current.height === request.proposal.height && current.hash === request.proposal.hash) return current;
            node.import(request.proposal);
            return node.head();
        }
        case 'registration': {
            const registration = node.registration(u64(request.account, 'Account'));
            if (!registration) throw new Error('Account registration not found');
            return { value: JSON.stringify(registration) };
        }
        case 'account': return { value: node.account(u64(request.account, 'Account')) };
        case 'receipt': {
            if (!/^[0-9a-f]{64}$/.test(request.id)) throw new Error('Invalid receipt ID');
            const value = node.receipt(request.id);
            if (!value) throw new Error('Receipt not found');
            return { value };
        }
        default: throw new Error('Unknown consensus adapter action');
    }
}

try {
    const [directory, genesis] = process.argv.slice(2);
    const signing = signedGenesis(readFileSync(genesis, 'utf8'));
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const node = openDevnet(directory, signing, 'verifier', 'consensus');
    try {
        if (node.head().version !== protocolVersion) throw new Error('The consensus adapter requires block protocol v2');
        process.stdout.write(JSON.stringify(run(node, request, signing)) + '\n');
    } finally {
        node.close();
    }
} catch (error) {
    process.stderr.write(`consensus application: ${error.message}\n`);
    process.exitCode = 1;
}
