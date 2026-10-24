const fs = require('fs');
const p = 'recovery/verify-build.cjs';
const lines = fs.readFileSync(p, 'utf8').split('\n');

// Locate the "--version" probe and cut it out, leaving the block's closing brace intact.
const probeIdx = lines.findIndex((l) => l.includes('execFileSync(exe, ['));
if (probeIdx < 0) {
    console.log('No --version probe present (already removed)');
} else {
    // Walk up to the comment line that introduces it.
    let start = probeIdx;
    while (start > 0 && !lines[start].includes('The version the binary reports')) start -= 1;
    // Walk down to the end of the try/catch.
    let end = probeIdx;
    let depth = 0;
    for (let i = probeIdx; i < lines.length; i++) {
        for (const ch of lines[i]) {
            if (ch === '{') depth += 1;
            else if (ch === '}') depth -= 1;
        }
        if (i > probeIdx && depth <= 0) {
            end = i;
            break;
        }
    }
    const replacement = [
        '    // NOTE: the binary is NEVER EXECUTED here. Running it launches the whole',
        '    // application, which starts OpenD and authenticates to the live feed. The',
        '    // embedded version resource is read by the OS without executing anything.',
    ];
    lines.splice(start, end - start + 1, ...replacement);
    console.log('Removed the app-executing --version probe (lines ' + (start + 1) + '-' + (end + 1) + ')');
}

// Fix the build-start resolution (accept epoch-ms or .NET ticks) and the freshness check.
let c = lines.join('\n');
const oldCheck = `function isNew(file) {
    return fs.statSync(file).mtime.getTime() >= BUILD_START.getTime() - 2000;
}`;
const newCheck = `function isNew(file) {
    const t = fs.statSync(file).mtime.getTime();
    return t >= BUILD_START.getTime() - 2000 && t <= Date.now() + 60000;
}`;
if (c.includes(oldCheck)) c = c.replace(oldCheck, newCheck);
const oldCtor = `const BUILD_START = new Date(process.env.BUILD_START_MS);`;
const newCtor = `function resolveBuildStart() {
    const raw = Number(process.env.BUILD_START_MS);
    if (!Number.isFinite(raw) || raw <= 0) return new Date(0);
    // A value above 1e15 is .NET ticks (100 ns); anything smaller is epoch milliseconds.
    if (raw > 1e15) return new Date(Math.round((raw - 621355968000000000) / 10000));
    return new Date(raw);
}
const BUILD_START = resolveBuildStart();`;
if (c.includes(oldCtor)) c = c.replace(oldCtor, newCtor);

fs.writeFileSync(p, c, 'utf8');
console.log('verify-build.cjs updated');
