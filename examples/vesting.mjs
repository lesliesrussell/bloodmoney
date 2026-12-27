import { readFileSync } from 'node:fs';

const wasm = readFileSync(process.argv[2]).toString('hex');
const call = (signer, nonce, selector, input = [], attached = 0) => ({
    signer, nonce, command: { Call: { id: 0, selector, input, attached } },
});
const chain = {
    genesis: [{ account: 1, amount: 100 }],
    blocks: [
        { timestamp: 100, gas_limit: 100 + wasm.length, transactions: [
            { signer: 1, nonce: 0, command: { Deploy: { wasm } } },
        ] },
        { timestamp: 101, gas_limit: 10000, transactions: [call(1, 1, 1, [2, 110], 40)] },
        { timestamp: 109, gas_limit: 10000, transactions: [call(2, 0, 2)] },
        { timestamp: 110, gas_limit: 20000, transactions: [call(2, 0, 2), call(2, 1, 2)] },
    ],
    accounts: [1, 2],
};
process.stdout.write(JSON.stringify(chain) + '\n');
