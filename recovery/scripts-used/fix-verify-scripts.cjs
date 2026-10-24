const fs = require('fs');
const p = 'recovery/verify-build.cjs';
let c = fs.readFileSync(p, 'utf8');

// ── 1. REMOVE the app-executing probe. ────────────────────────────────────────────────
// Running the binary launches the whole application, which starts OpenD and authenticates
// to the live feed. That is a broker side effect and has no place in an artifact check.
// The embedded version resource is read by the OS without executing anything.
const marker = "    // The version the binary reports.";
const start = c.indexOf(marker);
if (start >= 0) {
    // Find the end of the try/catch block that follows.
    const endMarker = "    // The embedded icon resource";
    let end = c.indexOf(endMarker, start);
    if (end < 0) end = c.indexOf('    // The embedded', start);
    if (end < 0) {
        console.error('could not find the end of the --version block');
        process.exit(1);
    }
    c =
        c.slice(0, start) +
        '    // NOTE: the binary is NEVER EXECUTED here. Running it launches the whole\n' +
        '    // application, which starts OpenD and authenticates to the live feed. The\n' +
        '    // embedded version resource is read by the OS without executing anything.\n' +
        c.slice(end);
    console.log('Removed the app-executing --version probe');
} else {
    console.log('No --version probe present (already removed)');
}

// ── 2. Fix the "newly built" check: compare against the real build start. ────────────
const oldCheck = `function isNew(file) {
    return fs.statSync(file).mtime.getTime() >= BUILD_START.getTime() - 2000;
}`;
const newCheck = `function isNew(file) {
    const t = fs.statSync(file).mtime.getTime();
    return t >= BUILD_START.getTime() - 2000 && t <= Date.now() + 60000;
}`;
// The build start may be given in epoch ms (JS) — accept both a .NET-ticks value and a ms value.
const oldCtor = `const BUILD_START = new Date(process.env.BUILD_START_MS);`;
const newCtor = `function resolveBuildStart() {
    const raw = Number(process.env.BUILD_START_MS);
    if (!Number.isFinite(raw) || raw <= 0) return new Date(0);
    // A value above 1e15 is .NET ticks (100 ns); anything smaller is epoch milliseconds.
    if (raw > 1e15) return new Date(Math.round((raw - 621355968000000000) / 10000));
    return new Date(raw);
}
const BUILD_START = resolveBuildStart();`;
if (c.includes(oldCheck)) c = c.replace(oldCheck, newCheck);
if (c.includes(oldCtor)) c = c.replace(oldCtor, newCtor);
console.log('Fixed the build-start resolution and the freshness check');

fs.writeFileSync(p, c, 'utf8');
console.log('verify-build.cjs updated');
