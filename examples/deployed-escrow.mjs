import { readFileSync } from 'node:fs';

const wasm = readFileSync(process.argv[2]).toString('hex');
const chain = {
    genesis: [{ account: 1, amount: 100 }],
    blocks: [
        { timestamp: 100, gas_limit: 100 + wasm.length, transactions: [
            { signer: 1, nonce: 0, command: { DeployEscrow: { wasm } } },
        ] },
        { timestamp: 101, gas_limit: 25, transactions: [
            { signer: 1, nonce: 1, command: { FundContract: { contract: 0, payee: 2, amount: 40, deadline: 110 } } },
        ] },
        { timestamp: 109, gas_limit: 30020, transactions: [
            { signer: 1, nonce: 2, command: { ReleaseEscrow: { id: 0 } } },
            { signer: 2, nonce: 0, command: { CallContract: { id: 0, action: 1 } } },
            { signer: 1, nonce: 2, command: { CallContract: { id: 0, action: 1 } } },
            { signer: 1, nonce: 3, command: { CallContract: { id: 0, action: 1 } } },
        ] },
    ],
    accounts: [1, 2],
};
process.stdout.write(JSON.stringify(chain) + '\n');
