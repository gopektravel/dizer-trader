// Restores the tracked files that the working tree reverted to HEAD, using a READ-ONLY
// `git show` of the stash snapshot. This is NOT `git checkout` / `git restore` / `git stash
// pop` / `git reset` / `git clean` — no git index, history or stash entry is modified. It
// only reads a blob and writes it to the working tree.
//
// WHY: the working tree kept the NEWER untracked files (historicalBars.ts, providerHealth.ts,
// dailyCurrentDayCandle.ts, useHistoricalBackfill.ts, appVersion.ts, dockview/panels.tsx,
// dockview/tabs.tsx, depthFixtures.tsx, volumeFixtures.tsx ...) but the TRACKED files they
// depend on had reverted to HEAD. The result is 234 TypeScript errors, 356 failing tests,
// and 5 Rust probe binaries that cannot compile.
//
// The stash snapshot is the ONLY place the matching newer versions exist, and it is the
// snapshot that also carries the Beta 0.1.12 chart work.

const { execFileSync } = require('child_process');
const fs = require('fs');

const SHA = execFileSync('git', ['rev-parse', 'stash@{0}'], { cwd: process.cwd() })
    .toString()
    .trim();

const files = fs
    .readFileSync(process.env.TEMP + '/stash_files.txt', 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|html|css|md|txt|yml|yaml|conf|toml|lock|rs)$/;
const BINARY_EXT = /\.(png|jpg|jpeg|ico|icns|webp|gif)$/;

let restored = 0;
let binary = 0;
let skipped = 0;

for (const file of files) {
    if (!fs.existsSync(file)) {
        console.log('SKIP (not in the working tree): ' + file);
        skipped += 1;
        continue;
    }
    if (BINARY_EXT.test(file)) {
        // Write the blob bytes exactly: a string round-trip would corrupt a PNG.
        const buf = execFileSync('git', ['show', `${SHA}:${file}`], {
            cwd: process.cwd(),
            maxBuffer: 64 * 1024 * 1024,
        });
        fs.writeFileSync(file, buf);
        binary += 1;
        continue;
    }
    if (!TEXT_EXT.test(file)) {
        console.log('SKIP (unknown extension): ' + file);
        skipped += 1;
        continue;
    }
    const buf = execFileSync('git', ['show', `${SHA}:${file}`], {
        cwd: process.cwd(),
        maxBuffer: 64 * 1024 * 1024,
    });
    fs.writeFileSync(file, buf);
    restored += 1;
}

console.log(`restored text files: ${restored}, binaries: ${binary}, skipped: ${skipped}`);
