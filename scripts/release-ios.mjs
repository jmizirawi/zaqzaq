#!/usr/bin/env node
/**
 * One-command iOS release: build a signed IPA → upload to App Store Connect
 * → (optionally) wait for processing and set TestFlight "What to Test".
 *
 *   npm run release:ios                               # build + upload current version
 *   npm run release:ios -- --notes "Fix chat sign-in" # also set What to Test (waits)
 *   npm run release:ios -- --bump                     # bump patch version first
 *   npm run release:ios -- --check                    # only test App Store Connect credentials
 *   npm run release:ios -- --skip-build               # upload the existing IPA
 *   npm run release:ios -- --wait                     # wait for processing without notes
 *
 * The marketing version (CFBundleShortVersionString) is the shared version in
 * tauri.conf.json. The build number (CFBundleVersion) is a UTC timestamp,
 * YYYYMMDDHHMM, so every upload is unique and increasing without a counter.
 *
 * Credentials: an App Store Connect API key. ~/.config/zaqzaq/app-store-connect.json
 * holds {"keyId", "issuerId", "keyPath"}; override the path with
 * APP_STORE_CONNECT_CONFIG. See docs/RELEASE_IOS.md § 4a.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, bumpPatch, checkChatEnv, fail, log, parseArgs, readVersion, run, writeVersion } from './release-common.mjs';

const BUNDLE_ID = 'com.zaqzaq-palestinian-dictionary.app';
const API = 'https://api.appstoreconnect.apple.com/v1';
const IPA_CANDIDATES = [
    join(ROOT, 'src-tauri/gen/apple/build/Zaqzaq.ipa'),
    join(ROOT, 'src-tauri/gen/apple/build/arm64/Zaqzaq.ipa'),
    join(ROOT, 'src-tauri/gen/apple/build/arm64/zaqzaq.ipa'),
];
const CONFIG_PATH =
    process.env.APP_STORE_CONNECT_CONFIG ?? join(homedir(), '.config/zaqzaq/app-store-connect.json');

const { flag, option } = parseArgs();
const NOTES = option('--notes', '');
const CHECK_ONLY = flag('--check');
const BUILD = !flag('--skip-build');
const BUMP = flag('--bump') && BUILD;
const WAIT = flag('--wait') || Boolean(NOTES);

// ---------- credentials + API ----------
function loadConfig() {
    if (!existsSync(CONFIG_PATH)) {
        fail(
            `No App Store Connect config at ${CONFIG_PATH}.\n` +
                `  Create one (docs/RELEASE_IOS.md § 4a) or set APP_STORE_CONNECT_CONFIG.`,
        );
    }
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    const keyPath = (cfg.keyPath ?? join(homedir(), `.config/zaqzaq/AuthKey_${cfg.keyId}.p8`)).replace(/^~/, homedir());
    if (!cfg.keyId || !cfg.issuerId) fail(`${CONFIG_PATH} needs "keyId" and "issuerId".`);
    if (!existsSync(keyPath)) fail(`API key file not found at ${keyPath}.`);
    return { keyId: cfg.keyId, issuerId: cfg.issuerId, keyPath };
}

const b64url = (v) => Buffer.from(v).toString('base64url');

/** ES256 JWT for the App Store Connect API (max lifetime 20 minutes). */
function makeToken({ keyId, issuerId, keyPath }) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: issuerId, iat: now, exp: now + 1140, aud: 'appstoreconnect-v1' }));
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
        key: readFileSync(keyPath, 'utf8'),
        dsaEncoding: 'ieee-p1363',
    });
    return `${header}.${claims}.${b64url(signature)}`;
}

let creds;
async function api(method, path, body) {
    const res = await fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${makeToken(creds)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
        const e = data.errors?.[0];
        throw new Error(e ? `${e.title}: ${e.detail ?? ''} (${res.status})` : `${res.status} ${text}`);
    }
    return data;
}

// ---------- build helpers ----------
/** UTC YYYYMMDDHHMM: unique per minute and always increasing. */
const timestampBuildNumber = () => new Date().toISOString().replace(/\D/g, '').slice(0, 12);

const freshestIpa = () =>
    IPA_CANDIDATES.filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** CFBundleShortVersionString and CFBundleVersion baked into an IPA. */
function ipaVersions(ipa) {
    const list = execFileSync('unzip', ['-Z1', ipa], { encoding: 'utf8' });
    const plist = list.split('\n').find((l) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(l));
    const data = execFileSync('unzip', ['-p', ipa, plist]);
    const read = (key) =>
        execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', '-'], { input: data, encoding: 'utf8' }).trim();
    return { version: read('CFBundleShortVersionString'), build: read('CFBundleVersion') };
}

/**
 * Launch-crash guard: every symbol the binary imports must exist on the oldest
 * iOS this Mac has device symbols for (Xcode → iOS DeviceSupport, filled in
 * when a device is plugged in). Skipped if there are none.
 */
function checkOldestIos(ipa) {
    const base = join(homedir(), 'Library/Developer/Xcode/iOS DeviceSupport');
    const dirs = existsSync(base) ? readdirSync(base).filter((d) => existsSync(join(base, d, 'Symbols'))) : [];
    if (!dirs.length) return log('No iOS DeviceSupport symbols — skipping old-iOS symbol check.');
    const ver = (d) => (d.match(/ (\d+(?:\.\d+)*) /)?.[1] ?? '999').split('.').map(Number);
    const cmp = (a, b) => { for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; };
    const oldest = dirs.sort((a, b) => cmp(ver(a), ver(b)))[0];
    const dir = mkdtempSync(join(tmpdir(), 'zaqzaq-ipa-'));
    try {
        execFileSync('unzip', ['-q', ipa, '-d', dir]);
        const app = readdirSync(join(dir, 'Payload')).find((f) => f.endsWith('.app'));
        const exe = execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', join(dir, 'Payload', app, 'Info.plist')], { encoding: 'utf8' }).trim();
        const r = spawnSync('python3', ['-I', join(ROOT, 'scripts/check-ios-symbols.py'), join(dir, 'Payload', app, exe), join(base, oldest, 'Symbols')], { encoding: 'utf8' });
        if (r.status !== 0) fail(`Binary would crash on launch on iOS ${oldest}:\n${r.stdout}${r.stderr}`);
        log(`All imported symbols exist on iOS ${oldest}.`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ---------- main ----------
creds = loadConfig();
const app = await api('GET', `/apps?filter[bundleId]=${BUNDLE_ID}&fields[apps]=name,bundleId`).catch((e) =>
    fail(`App Store Connect: ${e.message}`),
);
const appId = app.data?.[0]?.id;
if (!appId) fail(`No app with bundle ID ${BUNDLE_ID} is visible to this API key.`);
log(`Authenticated; found "${app.data[0].attributes.name}" (${BUNDLE_ID})`);

const latest = await api(
    'GET',
    `/builds?filter[app]=${appId}&sort=-uploadedDate&limit=1&include=preReleaseVersion&fields[builds]=version,processingState,preReleaseVersion&fields[preReleaseVersions]=version`,
).catch((e) => fail(`App Store Connect: ${e.message}`));
const lastBuild = latest.data?.[0];
if (lastBuild) {
    const ver = latest.included?.find((i) => i.type === 'preReleaseVersions')?.attributes.version ?? '?';
    log(`Latest upload: ${ver} (build ${lastBuild.attributes.version}, ${lastBuild.attributes.processingState})`);
}
if (CHECK_ONLY) process.exit(0);

let version = readVersion();
let buildNumber;
let ipa;
if (BUILD) {
    checkChatEnv();
    // Xcode 27+: swift-rs needs llvm-objcopy to export Tauri's Swift @_cdecl
    // symbols; without it the link fails with "_register_plugin" etc. undefined.
    const comps = spawnSync('rustup', ['component', 'list', '--installed'], { encoding: 'utf8' }).stdout ?? '';
    if (!/^llvm-tools/m.test(comps)) fail('Rust llvm-tools missing. Run: rustup component add llvm-tools');
    if (BUMP) {
        const next = bumpPatch(version);
        writeVersion(version, next);
        log(`Version ${version} → ${next} in tauri.conf.json`);
        version = next;
    }
    buildNumber = timestampBuildNumber();
    log(`Building ${version} (build ${buildNumber})…`);
    const started = Date.now();
    // Let xcodebuild sign with the API key (-allowProvisioningUpdates
    // -authenticationKey*), so it doesn't depend on Xcode's saved Apple ID login.
    Object.assign(process.env, {
        APPLE_API_KEY: creds.keyId,
        APPLE_API_ISSUER: creds.issuerId,
        APPLE_API_KEY_PATH: creds.keyPath,
    });
    run('npx', [
        'tauri', 'ios', 'build',
        '--export-method', 'app-store-connect',
        '--config', JSON.stringify({ bundle: { iOS: { bundleVersion: buildNumber } } }),
    ]);
    ipa = freshestIpa();
    if (!ipa || statSync(ipa).mtimeMs < started) fail('Build did not produce a fresh .ipa.');
} else {
    ipa = freshestIpa();
    if (!ipa) fail('No .ipa found. Drop --skip-build.');
    ({ version, build: buildNumber } = ipaVersions(ipa));
    log(`Using existing IPA: ${version} (build ${buildNumber})`);
}
checkOldestIos(ipa);

log(`Uploading ${(statSync(ipa).size / 1e6).toFixed(1)} MB IPA…`);
const upload = spawnSync(
    'xcrun',
    ['altool', '--upload-app', '-f', ipa, '-t', 'ios',
        '--apiKey', creds.keyId, '--apiIssuer', creds.issuerId, '--p8-file-path', creds.keyPath],
    { cwd: ROOT, stdio: 'inherit' },
);
if (upload.status !== 0) fail('altool upload failed (see output above).');
log('Uploaded. Apple usually takes 5–15 minutes to process a build.');

if (WAIT && buildNumber) {
    log('Waiting for processing…');
    let build;
    for (let i = 0; i < 60; i++) {
        await sleep(30_000);
        const res = await api(
            'GET',
            `/builds?filter[app]=${appId}&filter[version]=${buildNumber}&fields[builds]=version,processingState`,
        ).catch(() => ({}));
        build = res.data?.[0];
        if (build && build.attributes.processingState !== 'PROCESSING') break;
    }
    if (!build) fail('Build not visible after 30 minutes. Check App Store Connect → TestFlight.');
    if (build.attributes.processingState !== 'VALID') fail(`Processing ended as ${build.attributes.processingState}.`);
    log('Processing done.');

    if (NOTES) {
        const { data: locs = [] } = await api('GET', `/builds/${build.id}/betaBuildLocalizations`);
        const en = locs.find((l) => l.attributes.locale === 'en-US');
        const whatsNew = NOTES.slice(0, 4000);
        if (en) {
            await api('PATCH', `/betaBuildLocalizations/${en.id}`, {
                data: { type: 'betaBuildLocalizations', id: en.id, attributes: { whatsNew } },
            });
        } else {
            await api('POST', '/betaBuildLocalizations', {
                data: {
                    type: 'betaBuildLocalizations',
                    attributes: { locale: 'en-US', whatsNew },
                    relationships: { build: { data: { type: 'builds', id: build.id } } },
                },
            });
        }
        log('Set TestFlight "What to Test".');
    }
}

console.log(`\x1b[32m✔ ${version}${buildNumber ? ` (build ${buildNumber})` : ''} uploaded to App Store Connect.\x1b[0m`);
if (BUMP) console.log(`  Commit the bump: git add src-tauri/tauri.conf.json && git commit -m "chore: release iOS ${version}"`);
