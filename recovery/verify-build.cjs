// Post-build verification for the Beta 0.1.12 Windows package.
//
// Proves the release executable and the NSIS installer were NEWLY generated (not stale
// files from an earlier build), reports the exact paths, modification times, sizes and
// SHA256 hashes, confirms the canonical icon survived, and confirms no credential or
// recovery artifact reached the bundle.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = process.cwd();
function resolveBuildStart() {
    const raw = Number(process.env.BUILD_START_MS);
    if (!Number.isFinite(raw) || raw <= 0) return new Date(0);
    // A value above 1e15 is .NET ticks (100 ns); anything smaller is epoch milliseconds.
    if (raw > 1e15) return new Date(Math.round((raw - 621355968000000000) / 10000));
    return new Date(raw);
}
const BUILD_START = resolveBuildStart();

// ── helpers ───────────────────────────────────────────────────────────────────────────
function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}
function stamp(file) {
    const s = fs.statSync(file);
    return {
        path: path.relative(ROOT, file).replace(/\\/g, '/'),
        mtime: s.mtime.toISOString(),
        mtimeLocal: s.mtime.toString(),
        size: s.size,
        sha256: sha256(file),
    };
}
function isNew(file) {
    const t = fs.statSync(file).mtime.getTime();
    return t >= BUILD_START.getTime() - 2000 && t <= Date.now() + 60000;
}

// ── 1. the release executable ──────────────────────────────────────────────────────────
const exe = path.join(ROOT, 'src-tauri/target/release/dizer-trader.exe');
console.log('='.repeat(78));
console.log('1. RELEASE EXECUTABLE');
console.log('='.repeat(78));
if (!fs.existsSync(exe)) {
    console.log('  MISSING: ' + exe);
} else {
    const s = stamp(exe);
    console.log('  path        : ' + s.path);
    console.log('  modified    : ' + s.mtimeLocal);
    console.log('  size        : ' + s.size.toLocaleString() + ' bytes');
    console.log('  sha256      : ' + s.sha256);
    console.log('  NEW (built) : ' + (isNew(exe) ? 'YES' : 'NO — STALE'));
    console.log('  baseline    : 2026-10-21 12:02:22, 6,940,160 bytes, 622FFFFD2101CEC06E106B49A054D9C6208E6C3A965A806C8183454FCE231784');
    console.log('  differs     : ' + (s.sha256 !== '622FFFFD2101CEC06E106B49A054D9C6208E6C3A965A806C8183454FCE231784' ? 'YES' : 'NO'));
    // NOTE: the binary is NEVER EXECUTED here. Running it launches the whole
    // application, which starts OpenD and authenticates to the live feed. The
    // embedded version resource is read by the OS without executing anything.
}

// ── 2. the NSIS installer ─────────────────────────────────────────────────────────────
const nsisDir = path.join(ROOT, 'src-tauri/target/release/bundle/nsis');
const nsis = path.join(nsisDir, 'Dizer Trader_0.1.12_x64-setup.exe');
console.log('');
console.log('='.repeat(78));
console.log('2. NSIS INSTALLER');
console.log('='.repeat(78));
if (!fs.existsSync(nsis)) {
    console.log('  MISSING: ' + nsis);
    console.log('  bundle dir contents:');
    if (fs.existsSync(nsisDir)) {
        for (const f of fs.readdirSync(nsisDir)) {
            console.log('    ' + f + '  ' + fs.statSync(path.join(nsisDir, f)).size.toLocaleString());
        }
    }
} else {
    const s = stamp(nsis);
    console.log('  path        : ' + s.path);
    console.log('  modified    : ' + s.mtimeLocal);
    console.log('  size        : ' + s.size.toLocaleString() + ' bytes');
    console.log('  sha256      : ' + s.sha256);
    console.log('  NEW (built) : ' + (isNew(nsis) ? 'YES' : 'NO — STALE'));
    console.log('  baseline    : 2026-10-12 08:32:43, 2,739,831 bytes, 5EAD4675717303E0A78BEB42D3876AE9CAF5765A0FB7F53A2C397F071BCD30FA');
    console.log('  differs     : ' + (s.sha256 !== '5EAD4675717303E0A78BEB42D3876AE9CAF5765A0FB7F53A2C397F071BCD30FA' ? 'YES' : 'NO'));
    // PE header sanity: 'MZ' magic.
    const head = fs.readFileSync(nsis).subarray(0, 2).toString('latin1');
    console.log('  PE header   : ' + JSON.stringify(head) + (head === 'MZ' ? ' (valid Windows PE)' : ' (UNEXPECTED)'));
}

// ── 3. the canonical icon survived ────────────────────────────────────────────────────
console.log('');
console.log('='.repeat(78));
console.log('3. CANONICAL APPLICATION ICON (must be intact/unchanged)');
console.log('='.repeat(78));
const ICON_BASELINE = {
    '32x32.png': '305FFF4B05E1A3E4',
    '128x128.png': '6D9EABB4A3293B03',
    '128x128@2x.png': 'E67BD701DE5465EA',
    'icon.png': 'B4A48025E9550DA0',
    'icon.ico': '94264075D738586A',
};
for (const [name, prefix] of Object.entries(ICON_BASELINE)) {
    const f = path.join(ROOT, 'src-tauri/icons', name);
    if (!fs.existsSync(f)) {
        console.log('  ' + name.padEnd(18) + ' MISSING');
        continue;
    }
    const h = sha256(f).slice(0, 16);
    console.log(
        '  ' +
            name.padEnd(18) +
            String(fs.statSync(f).size).padStart(8) +
            ' bytes  sha=' +
            h +
            '  unchanged=' +
            (h === prefix ? 'YES' : 'NO')
    );
}

// ── 4. no credentials / recovery artifacts in the bundle ─────────────────────────────
console.log('');
console.log('='.repeat(78));
console.log('4. BUNDLE SAFETY — no credentials, .env or recovery artifacts');
console.log('='.repeat(78));
const bundleRoot = path.join(ROOT, 'src-tauri/target/release/bundle');
const distRoot = path.join(ROOT, 'dist');
function scan(root, label) {
    if (!fs.existsSync(root)) {
        console.log('  ' + label + ': (absent)');
        return;
    }
    const files = [];
    (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else files.push(p);
        }
    })(root);
    const suspicious = files.filter((f) => {
        const n = f.toLowerCase();
        return (
            n.endsWith('.env') ||
            n.includes('.env.') ||
            n.includes('recovery') ||
            n.includes('fix-engine') ||
            n.includes('fix-final') ||
            n.endsWith('.pem') ||
            n.endsWith('.key')
        );
    });
    console.log('  ' + label + ': ' + files.length + ' files, suspicious=' + suspicious.length);
    for (const f of suspicious) console.log('    ! ' + path.relative(ROOT, f));
}
scan(distRoot, 'dist/ (frontend)');
scan(bundleRoot, 'bundle/ (installer payload)');
// The .env must not appear in the frontend bundle as a literal.
let envLeak = false;
(function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|html|css)$/.test(e.name)) {
            const t = fs.readFileSync(p, 'utf8');
            for (const key of ['ALPACA_API_KEY', 'ALPACA_SECRET_KEY', 'MOOMOO_PASSWORD', 'WEBULL_APP_SECRET', 'WEBULL_APP_KEY']) {
                const re = new RegExp(key + '\\s*[=:]\\s*[^\\s,}]{8,}');
                if (re.test(t)) {
                    console.log('    ! POSSIBLE CREDENTIAL LEAK in ' + path.relative(ROOT, p) + ' for ' + key);
                    envLeak = true;
                }
            }
        }
    }
})(distRoot);
console.log('  credential-literal scan of dist/: ' + (envLeak ? 'LEAK DETECTED' : 'clean'));

// ── 5. the whole NSIS bundle directory ───────────────────────────────────────────────
console.log('');
console.log('='.repeat(78));
console.log('5. NSIS BUNDLE DIRECTORY');
console.log('='.repeat(78));
if (fs.existsSync(nsisDir)) {
    const rows = fs
        .readdirSync(nsisDir)
        .map((f) => {
            const s = fs.statSync(path.join(nsisDir, f));
            return { f, mtime: s.mtime, size: s.size };
        })
        .sort((a, b) => a.mtime - b.mtime);
    for (const r of rows) {
        console.log(
            '  ' + r.f.padEnd(48) + String(r.size).padStart(9) + '  ' + r.mtime.toString()
        );
    }
}

console.log('');
console.log('='.repeat(78));
console.log('VERIFICATION COMPLETE');
console.log('='.repeat(78));
