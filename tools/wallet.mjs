import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { proveRegistration, signedGenesis, signTransaction } from './signed.mjs';

const [mode, ...args] = process.argv.slice(2);
try {
    if (mode === 'keygen' && args.length === 1) {
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        writeFileSync(args[0], privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
        process.stdout.write(publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') + '\n');
    } else if (mode === 'sign' && args.length === 6) {
        const [config, key, account, nonce, gas, command] = args;
        const genesis = signedGenesis(readFileSync(config, 'utf8'));
        const transaction = signTransaction(genesis, createPrivateKey(readFileSync(key)), account, nonce, gas, readFileSync(command));
        process.stdout.write(JSON.stringify(transaction) + '\n');
    } else if (mode === 'registration' && args.length === 5) {
        const [config, key, sponsor, account, amount] = args;
        const genesis = signedGenesis(readFileSync(config, 'utf8'));
        const registration = proveRegistration(genesis, createPrivateKey(readFileSync(key)), sponsor, account, amount);
        process.stdout.write(JSON.stringify(registration) + '\n');
    } else {
        throw new Error('Usage: wallet.mjs keygen PRIVATE_KEY | sign GENESIS PRIVATE_KEY ACCOUNT NONCE GAS COMMAND | registration GENESIS NEW_PRIVATE_KEY SPONSOR ACCOUNT AMOUNT');
    }
} catch (error) {
    process.stderr.write(`wallet: ${error.message}\n`);
    process.exitCode = 1;
}
