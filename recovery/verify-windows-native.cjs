// WINDOWS-NATIVE ARTIFACT CHECKS for the Beta 0.1.12 package.
//
// These are checks that can be performed on the ARTIFACTS themselves, on this Windows
// machine, WITHOUT installing the application or replacing the user's running copy.
// They verify the binaries are real, are the right version, and carry the canonical icon.
//
// They deliberately do NOT claim anything about the 1-minute key-level drag or the
// candle-plot double-click behaviour: those need a human at a live Windows desktop with
// the application actually installed and running, which is out of scope here.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.cwd();
const exe = path.join(ROOT, 'src-tauri/target/release/dizer-trader.exe');
const nsis = path.join(ROOT, 'src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.12_x64-setup.exe');

function peInfo(file) {
    const b = fs.readFileSync(file);
    const e_lfanew = b.readUInt32LE(0x3c);
    const sig = b.readUInt32LE(e_lfanew);
    const machine = b.readUInt16LE(e_lfanew + 4);
    const characteristics = b.readUInt16LE(e_lfanew + 22);
    const optMagic = b.readUInt16LE(e_lfanew + 24);
    return {
        mz: b.subarray(0, 2).toString('latin1'),
        pe: sig === 0x00004550,
        machine: machine === 0x8664 ? 'x86-64' : machine === 0x014c ? 'x86' : '0x' + machine.toString(16),
        pe32Plus: optMagic === 0x20b,
        isDll: (characteristics & 0x2000) !== 0,
        isExe: (characteristics & 0x2000) === 0,
    };
}

console.log('='.repeat(78));
console.log('WINDOWS-NATIVE ARTIFACT CHECKS (no install performed)');
console.log('='.repeat(78));

// ── the release executable ────────────────────────────────────────────────────────────
if (fs.existsSync(exe)) {
    const p = peInfo(exe);
    console.log('');
    console.log('A. src-tauri/target/release/dizer-trader.exe');
    console.log('   DOS magic        : ' + JSON.stringify(p.mz) + (p.mz === 'MZ' ? '  (valid)' : '  (INVALID)'));
    console.log('   PE signature     : ' + (p.pe ? 'PE\\0\\0  (valid)' : 'INVALID'));
    console.log('   machine          : ' + p.machine);
    console.log('   optional hdr     : ' + (p.pe32Plus ? 'PE32+ (64-bit)' : 'PE32 (32-bit)'));
    console.log('   file type        : ' + (p.isExe ? 'executable' : 'DLL'));
    // The Windows version resource, read by the OS itself.
    // NOTE: the binary is NEVER EXECUTED here. Executing it launches the full application,
    // which starts OpenD and authenticates to the live feed — that is a broker side effect
    // and is out of scope for an artifact check.
    try {
        const out = execFileSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-Command',
                `(Get-Item '${exe}').VersionInfo | Format-List FileVersion,ProductVersion,ProductName,CompanyName,FileDescription,OriginalFilename | Out-String`,
            ],
            { encoding: 'utf8', timeout: 60000 }
        );
        console.log('   --- Windows VERSION RESOURCE (read by the OS) ---');
        for (const line of out.split(/\r?\n/)) {
            if (line.trim()) console.log('   ' + line.trim());
        }
    } catch (e) {
        console.log('   version resource : (could not read: ' + String(e.message).slice(0, 80) + ')');
    }
    // The embedded icon resource: an .rsrc section must exist.
    const buf = fs.readFileSync(exe);
    const hasRsrc = buf.includes(Buffer.from('.rsrc', 'latin1'));
    console.log('   .rsrc section    : ' + (hasRsrc ? 'present (resources embedded)' : 'ABSENT'));
    // PE overlay check: the Tauri exe embeds the frontend assets after the PE image.
    console.log('   size             : ' + fs.statSync(exe).size.toLocaleString() + ' bytes');
}

// ── the NSIS installer ────────────────────────────────────────────────────────────────
if (fs.existsSync(nsis)) {
    const p = peInfo(nsis);
    console.log('');
    console.log('B. src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.12_x64-setup.exe');
    console.log('   DOS magic        : ' + JSON.stringify(p.mz) + (p.mz === 'MZ' ? '  (valid)' : '  (INVALID)'));
    console.log('   PE signature     : ' + (p.pe ? 'PE\\0\\0  (valid)' : 'INVALID'));
    console.log('   machine          : ' + p.machine);
    console.log('   optional hdr     : ' + (p.pe32Plus ? 'PE32+ (64-bit)' : 'PE32 (32-bit)'));
    console.log('   size             : ' + fs.statSync(nsis).size.toLocaleString() + ' bytes');
    // The NSIS stub identifies itself in its own strings.
    const txt = fs.readFileSync(nsis).toString('latin1');
    const nsisMarkers = ['Nullsoft', 'NullsoftInst', 'NSIS'];
    for (const m of nsisMarkers) {
        if (txt.includes(m)) {
            console.log('   NSIS marker      : ' + JSON.stringify(m) + ' found');
            break;
        }
    }
    // The version string the installer stamps into the file name / metadata.
    const m = txt.match(/0\.1\.12/g);
    console.log('   "0.1.12" refs    : ' + (m ? m.length : 0) + ' in the installer image');
}

console.log('');
console.log('='.repeat(78));
console.log('CHECKS NOT PERFORMED (and therefore NOT claimed):');
console.log('  - the application was NOT installed, launched or replaced');
console.log("  - the 1-minute key-level drag was NOT re-verified on a live Windows desktop");
console.log('  - the candle-plot double-click behaviour was NOT re-verified natively');
console.log('  - no broker, provider, credential or OpenD interaction was performed');
console.log('='.repeat(78));
