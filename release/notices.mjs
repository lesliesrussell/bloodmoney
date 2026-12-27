import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [bundle, cargoMetadata] = process.argv.slice(2);

function command(executable, args) {
    const result = spawnSync(executable, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(result.error?.message ?? (result.stderr || result.stdout));
    return result.stdout;
}

function notices(source, destination) {
    const files = readdirSync(source, { withFileTypes: true }).filter((entry) =>
        entry.isFile() && /^(licen[cs]e|notice|copying|copyright|authors)([-_.].*)?$/i.test(entry.name));
    if (!files.length) return;
    mkdirSync(destination, { recursive: true });
    for (const file of files) copyFileSync(join(source, file.name), join(destination, file.name));
}

const goModules = new Set();
for (const binary of ['bloodmoney-abci', 'cometbft']) {
    for (const line of command('go', ['version', '-m', join(bundle, 'bin', binary)]).split('\n')) {
        const [kind, module, version] = line.trim().split(/\s+/);
        if ((kind === 'dep' || kind === 'mod') && version?.startsWith('v')) {
            goModules.add(`${module}@${version}`);
        }
    }
}
const goCache = command('go', ['env', 'GOMODCACHE']).trim();
for (const entry of goModules) {
    const escaped = entry.replace(/[A-Z]/g, (letter) => '!' + letter.toLowerCase());
    const cached = join(goCache, escaped);
    const source = existsSync(cached) ? cached : JSON.parse(command('go', ['mod', 'download', '-json', entry])).Dir;
    notices(source, join(bundle, 'notices', 'go', entry.replaceAll('/', '_')));
}
notices(command('go', ['env', 'GOROOT']).trim(), join(bundle, 'notices', 'go', 'toolchain'));

const rust = JSON.parse(readFileSync(cargoMetadata, 'utf8'));
for (const pkg of rust.packages) {
    if (pkg.source) notices(pkg.manifest_path.slice(0, pkg.manifest_path.lastIndexOf('/')),
        join(bundle, 'notices', 'rust', `${pkg.name}-${pkg.version}`));
}
