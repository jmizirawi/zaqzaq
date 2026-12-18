#!/usr/bin/env node
/**
 * One-command Android release: bump version → build AAB → verify → upload to
 * a Google Play track (alpha by default) via the Play Developer API.
 *
 *   npm run release:android                      # bump patch, build, upload to alpha
 *   npm run release:android -- --notes "Fix X"   # with "What's new" text
 *   npm run release:android -- --check           # only test Play credentials
 *   npm run release:android -- --no-bump         # keep the current version
 *   npm run release:android -- --skip-build      # upload the existing AAB
 *   npm run release:android -- --track internal  # another track
 *
 * Credentials: a Google Cloud service-account JSON key with access to the app
 * in Play Console. Default path ~/.config/zaqzaq/play-service-account.json,
 * override with PLAY_SERVICE_ACCOUNT_JSON. See docs/RELEASE_ANDROID.md § 4a.
 *
 * No npm dependencies: OAuth is a self-signed JWT (node:crypto) and the API
 * is called with fetch.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const PACKAGE_NAME = 'com.zaqzaq_palestinian_dictionary.app';
const ROOT = new URL('..', import.meta.url).pathname;
const TAURI_CONF = join(ROOT, 'src-tauri/tauri.conf.json');
const AAB = join(ROOT, 'src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab');
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}`;
const UPLOAD_API = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE_NAME}`;
const KEY_PATH =
    process.env.PLAY_SERVICE_ACCOUNT_JSON ?? join(homedir(), '.config/zaqzaq/play-service-account.json');

// ---------- args ----------
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const TRACK = option('--track', 'alpha');
const NOTES = option('--notes', '');
const CHECK_ONLY = flag('--check');
const BUMP = !flag('--no-bump') && !flag('--skip-build');
const BUILD = !flag('--skip-build');

const log = (msg) => console.log(`\x1b[36m▸\x1b[0m ${msg}`);
const fail = (msg) => {
    console.error(`\x1b[31m✖ ${msg}\x1b[0m`);
    process.exit(1);
};

// ---------- version helpers ----------
const readVersion = () => JSON.parse(readFileSync(TAURI_CONF, 'utf8')).version;
// Same formula the Tauri CLI uses for tauri.android.versionCode (2.1.0 → 2001000).
const versionCode = (v) => {
    const [maj, min, pat] = v.split('.').map(Number);
    return maj * 1_000_000 + min * 1_000 + pat;
};
const bumpPatch = (v) => {
    const [maj, min, pat] = v.split('.').map(Number);
    return `${maj}.${min}.${pat + 1}`;
};
const writeVersion = (from, to) => {
    // Text replace, so the file's formatting is untouched.
    const text = readFileSync(TAURI_CONF, 'utf8');
    writeFileSync(TAURI_CONF, text.replace(`"version": "${from}"`, `"version": "${to}"`));
};

// ---------- Google auth + API ----------
const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function getAccessToken() {
    if (!existsSync(KEY_PATH)) {
        fail(
            `No Play service-account key at ${KEY_PATH}.\n` +
                `  Create one (docs/RELEASE_ANDROID.md § 4a) or set PLAY_SERVICE_ACCOUNT_JSON.`,
        );
    }
    const key = JSON.parse(readFileSync(KEY_PATH, 'utf8'));
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
        JSON.stringify({
            iss: key.client_email,
            scope: 'https://www.googleapis.com/auth/androidpublisher',
            aud: key.token_uri,
            iat: now,
            exp: now + 3600,
        }),
    );
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key.private_key);
    const res = await fetch(key.token_uri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${header}.${claims}.${b64url(signature)}`,
        }),
    });
    const body = await res.json();
    if (!res.ok) fail(`Google auth failed: ${JSON.stringify(body)}`);
    return { token: body.access_token, email: key.client_email };
}

async function api(token, method, url, body, contentType = 'application/json') {
    const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': contentType } : {}) },
        body: body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : body,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
        const err = new Error(data.error?.message ?? text);
        err.status = res.status;
        throw err;
    }
    return data;
}

/** Highest versionCode on any track, and the list of track names. */
async function playState(token) {
    const edit = await api(token, 'POST', `${API}/edits`, {});
    try {
        const { tracks = [] } = await api(token, 'GET', `${API}/edits/${edit.id}/tracks`);
        const codes = tracks.flatMap((t) => (t.releases ?? []).flatMap((r) => r.versionCodes ?? []));
        return { trackNames: tracks.map((t) => t.track), maxCode: Math.max(0, ...codes.map(Number)) };
    } finally {
        await api(token, 'DELETE', `${API}/edits/${edit.id}`).catch(() => {});
    }
}

// ---------- build + verify ----------
function run(cmd, cmdArgs) {
    const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} exited with ${r.status}`);
}

function checkEnv() {
    const env = existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : '';
    const missing = ['VITE_CHAT_FUNCTION_URL', 'VITE_API_BASE_URL', 'VITE_COGNITO_DOMAIN', 'VITE_COGNITO_CLIENT_ID'].filter(
        (k) => !new RegExp(`^${k}=\\S+`, 'm').test(env),
    );
    if (missing.length) fail(`.env is missing ${missing.join(', ')} — chat would ship as "not configured".`);
}

function findReadelf() {
    const sdk = process.env.ANDROID_HOME ?? join(homedir(), 'Library/Android/sdk');
    const ndkRoot = join(sdk, 'ndk');
    const ndk =
        process.env.NDK_HOME ??
        (existsSync(ndkRoot) ? join(ndkRoot, readdirSync(ndkRoot).sort().at(-1)) : undefined);
    const bin = ndk && join(ndk, 'toolchains/llvm/prebuilt/darwin-x86_64/bin/llvm-readelf');
    return bin && existsSync(bin) ? bin : undefined;
}

/** Play rejects native libs that aren't 16 KB aligned; check the AAB itself. */
function verify16k() {
    const readelf = findReadelf();
    if (!readelf) return log('llvm-readelf not found — skipping 16 KB alignment check.');
    const dir = mkdtempSync(join(tmpdir(), 'zaqzaq-aab-'));
    try {
        const so = join(dir, 'lib.so');
        writeFileSync(so, execFileSync('unzip', ['-p', AAB, 'base/lib/arm64-v8a/libzaqzaq_lib.so'], { maxBuffer: 1 << 30 }));
        const out = execFileSync(readelf, ['-l', so], { encoding: 'utf8' });
        const aligns = out.split('\n').filter((l) => l.trim().startsWith('LOAD')).map((l) => l.trim().split(/\s+/).at(-1));
        if (!aligns.length || aligns.some((a) => a !== '0x4000')) {
            fail(`arm64 lib is not 16 KB aligned (${aligns.join(', ')}). See RELEASE_ANDROID.md troubleshooting.`);
        }
        log('16 KB page alignment OK.');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ---------- main ----------
const { token, email } = await getAccessToken();
log(`Authenticated as ${email}`);
const { trackNames, maxCode } = await playState(token).catch((e) => fail(`Play API: ${e.message}`));
if (!trackNames.includes(TRACK)) fail(`Track "${TRACK}" not found. Available: ${trackNames.join(', ')}`);
log(`Track "${TRACK}" found. Highest versionCode on Play: ${maxCode}`);
if (CHECK_ONLY) process.exit(0);

const current = readVersion();
let version = current;
if (BUMP) {
    version = bumpPatch(current);
    while (versionCode(version) <= maxCode) version = bumpPatch(version);
}
const code = versionCode(version);
if (code <= maxCode) fail(`versionCode ${code} (${version}) is not above ${maxCode}. Drop --no-bump.`);

if (BUILD) {
    checkEnv();
    if (version !== current) {
        writeVersion(current, version);
        log(`Version ${current} → ${version} (versionCode ${code}) in tauri.conf.json`);
    }
    const started = Date.now();
    run('bash', ['scripts/patch-android.sh']);
    run('npx', ['tauri', 'android', 'build', '--aab']);
    if (!existsSync(AAB) || statSync(AAB).mtimeMs < started) fail(`Build did not produce a fresh ${AAB}`);
}
if (!existsSync(AAB)) fail(`No AAB at ${AAB}`);
verify16k();

log(`Uploading ${(statSync(AAB).size / 1e6).toFixed(1)} MB AAB…`);
const edit = await api(token, 'POST', `${API}/edits`, {});
try {
    const bundle = await api(
        token,
        'POST',
        `${UPLOAD_API}/edits/${edit.id}/bundles?uploadType=media`,
        readFileSync(AAB),
        'application/octet-stream',
    );
    if (String(bundle.versionCode) !== String(code) && BUILD) {
        fail(`Uploaded AAB has versionCode ${bundle.versionCode}, expected ${code}.`);
    }
    await api(token, 'PUT', `${API}/edits/${edit.id}/tracks/${TRACK}`, {
        track: TRACK,
        releases: [
            {
                name: version,
                versionCodes: [String(bundle.versionCode)],
                status: 'completed',
                ...(NOTES ? { releaseNotes: [{ language: 'en-US', text: NOTES.slice(0, 500) }] } : {}),
            },
        ],
    });
    try {
        await api(token, 'POST', `${API}/edits/${edit.id}:commit`);
    } catch (e) {
        // Some app states (e.g. pending policy declarations) block auto-submission.
        if (!/changesNotSentForReview/.test(e.message)) throw e;
        await api(token, 'POST', `${API}/edits/${edit.id}:commit?changesNotSentForReview=true`);
        log('Play refused to send for review automatically — open Play Console → Publishing overview → Send for review.');
    }
} catch (e) {
    await api(token, 'DELETE', `${API}/edits/${edit.id}`).catch(() => {});
    fail(`Play upload failed: ${e.message}`);
}

console.log(`\x1b[32m✔ ${version} (versionCode ${code}) released to "${TRACK}".\x1b[0m`);
if (version !== current) console.log(`  Commit the bump: git commit -am "chore: release Android ${version}"`);
