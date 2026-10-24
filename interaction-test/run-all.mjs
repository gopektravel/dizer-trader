/**
 * BROWSER / INTERACTION SUITE RUNNER (Beta 0.1.29, audit finding D2).
 *
 * The files in this folder are NOT vitest suites. They are standalone Node scripts — most
 * spawn their own Vite dev server on port 1922 and drive a real Chromium through Playwright,
 * and a few are plain `node:test` scripts. Each already exits non-zero when it fails, so this
 * runner only has to execute them one at a time and aggregate the result.
 *
 *   npm run test:interaction            run every suite in this folder
 *   npm run test:interaction -- --list  print the suites without running anything
 *   npm run test:interaction -- drag    run only suites whose file name contains "drag"
 *
 * Nothing here is deleted or rewritten by design: `npm test` (vitest) covers `src/` only, and
 * every suite in this folder remains reachable through this command so its coverage is kept.
 *
 * Sequential on purpose — every suite binds the same fixed dev-server port (1922), so running
 * them in parallel would make them collide rather than test anything.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const listOnly = process.argv.includes('--list');
const filterArg = process.argv.slice(2).find((arg) => !arg.startsWith('--'));

const suites = readdirSync(here)
  .filter((file) => file.endsWith('.test.mjs'))
  .sort()
  .filter((file) => (filterArg ? file.includes(filterArg) : true));

if (suites.length === 0) {
  console.error(
    filterArg
      ? `No interaction suite matches "${filterArg}".`
      : 'No interaction suites found in interaction-test/.'
  );
  process.exit(1);
}

console.log(`Interaction suites (${suites.length}):`);
for (const suite of suites) console.log(`  - ${suite}`);

if (listOnly) {
  console.log('\n--list given: nothing was executed.');
  process.exit(0);
}

/** Runs one suite to completion, streaming its output, and resolves with its exit code. */
function runSuite(suite) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    console.log(`\n=== ${suite} ===`);
    const child = spawn(process.execPath, [path.join(here, suite)], {
      cwd: path.resolve(here, '..'),
      stdio: 'inherit',
    });
    child.on('exit', (code) => resolve({ suite, code: code ?? 1, ms: Date.now() - startedAt }));
    child.on('error', (err) => {
      console.error(`Suite ${suite} could not start:`, err);
      resolve({ suite, code: 1, ms: Date.now() - startedAt });
    });
  });
}

const results = [];
for (const suite of suites) {
  results.push(await runSuite(suite));
}

console.log('\n=== INTERACTION SUMMARY ===');
for (const result of results) {
  const verdict = result.code === 0 ? 'PASS' : `FAIL (exit ${result.code})`;
  console.log(`  ${result.suite.padEnd(38)} ${verdict}  ${(result.ms / 1000).toFixed(1)}s`);
}

const failed = results.filter((result) => result.code !== 0);
console.log(`\n${failed.length === 0 ? 'ALL PASS' : `${failed.length} SUITE(S) FAILED`}`);
process.exit(failed.length === 0 ? 0 : 1);
