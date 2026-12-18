/** Helpers shared by release-android.mjs and release-ios.mjs. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = new URL('..', import.meta.url).pathname;
const TAURI_CONF = join(ROOT, 'src-tauri/tauri.conf.json');

export const log = (msg) => console.log(`\x1b[36m▸\x1b[0m ${msg}`);
export const fail = (msg) => {
    console.error(`\x1b[31m✖ ${msg}\x1b[0m`);
    process.exit(1);
};

export function parseArgs(argv = process.argv.slice(2)) {
    return {
        flag: (name) => argv.includes(name),
        option: (name, fallback) => {
            const i = argv.indexOf(name);
            return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
        },
    };
}

/** The app version in tauri.conf.json, shared by Android and iOS. */
export const readVersion = () => JSON.parse(readFileSync(TAURI_CONF, 'utf8')).version;

export const bumpPatch = (v) => {
    const [maj, min, pat] = v.split('.').map(Number);
    return `${maj}.${min}.${pat + 1}`;
};

export function writeVersion(from, to) {
    // Text replace, so the file's formatting is untouched.
    const text = readFileSync(TAURI_CONF, 'utf8');
    writeFileSync(TAURI_CONF, text.replace(`"version": "${from}"`, `"version": "${to}"`));
}

export function run(cmd, cmdArgs) {
    const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} exited with ${r.status}`);
}

/** Vite bakes the chat backend into the build; refuse to ship without it. */
export function checkChatEnv() {
    const env = existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : '';
    const missing = ['VITE_CHAT_FUNCTION_URL', 'VITE_API_BASE_URL', 'VITE_COGNITO_DOMAIN', 'VITE_COGNITO_CLIENT_ID'].filter(
        (k) => !new RegExp(`^${k}=\\S+`, 'm').test(env),
    );
    if (missing.length) fail(`.env is missing ${missing.join(', ')} — chat would ship as "not configured".`);
}
