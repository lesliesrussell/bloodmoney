import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signedGenesis, signTransaction, verifyRegistration } from './signed.mjs';

try {
    const [config, key, sponsor, nonce, request] = process.argv.slice(2);
    if (!request || process.argv.length !== 7) {
        throw new Error('Usage: faucet.mjs GENESIS SPONSOR_KEY SPONSOR_ACCOUNT NONCE REGISTRATION_REQUEST');
    }
    const genesis = signedGenesis(readFileSync(config, 'utf8'));
    const command = JSON.parse(readFileSync(request, 'utf8'));
    if (command === null || typeof command !== 'object' || Object.keys(command).length !== 1 ||
        !Object.hasOwn(command, 'RegisterAccount')) throw new Error('Expected a single registration request');
    verifyRegistration(genesis, sponsor, command.RegisterAccount);
    const amount = BigInt(command.RegisterAccount.amount);
    if (amount < 1n || amount > 100n) throw new Error('Faucet grants must be between 1 and 100 base units');
    const envelope = signTransaction(genesis, createPrivateKey(readFileSync(key)), sponsor, nonce, '100',
        Buffer.from(JSON.stringify(command)));
    process.stdout.write(JSON.stringify(envelope) + '\n');
} catch (error) {
    process.stderr.write(`faucet: ${error.message}\n`);
    process.exitCode = 1;
}
