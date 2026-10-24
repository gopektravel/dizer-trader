/**
 * Browser-level interaction test for the HAMMER 01 visual scenario
 * (Hammer SHORT -> 50% take profit at +4 ATR -> remainder stopped).
 *
 * Runs in the SAME isolated Vite + headless Chromium harness as scenario-nav,
 * on its own port, and captures screenshots of every replay stage:
 * entry, drift (no exit), target + partial exit, reversal, final stop, reset.
 *
 * The installed Dizer Trader app is NEVER launched.
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const PORT = 1924;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve('interaction-test/screenshots-hammer01');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(url, maxAttempts = 120) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // not ready yet
    }
    await sleep(500);
  }
  throw new Error(`Server did not start at ${url}`);
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true });
}

const textOf = (page, testid) =>
  page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return el ? (el.textContent ?? '').trim() : null;
  }, testid);

const bodyText = (page) => page.evaluate(() => document.body.textContent ?? '');

const check = (cond, label, detail = '') => {
  if (!cond) {
    failures += 1;
    console.log(`  FAIL  ${label} — ${detail}`);
  } else {
    console.log(`  PASS  ${label}`);
  }
};

let failures = 0;

async function run() {
  if (existsSync(SHOT_DIR)) rmSync(SHOT_DIR, { recursive: true });
  mkdirSync(SHOT_DIR, { recursive: true });

  console.log('Starting Vite dev server (isolated harness, installed app NOT launched)...');
  const vite = spawn('npx', ['vite', '--config', 'interaction-test/vite.config.ts', '--port', String(PORT)], {
    cwd: process.cwd(),
    stdio: 'pipe',
    shell: true,
  });
  vite.stdout.on('data', (d) => process.stdout.write(`[vite] ${d}`));
  vite.stderr.on('data', (d) => process.stderr.write(`[vite-err] ${d}`));
  // The dev server is killed in the finally block; its pipes can emit EPIPE afterwards.
  // Without these handlers an async stream error becomes an uncaught exception and the
  // whole run reports a bogus non-zero exit code even when every check passed.
  vite.stdout.on('error', () => {});
  vite.stderr.on('error', () => {});

  try {
    await waitForServer(BASE_URL);
    console.log('Vite server ready.');

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[browser-error] ${msg.text()}`);
    });

    // ── Open the unified scenario lab harness ────────────────────────────
    console.log('\nNavigating to the unified scenario lab harness...');
    await page.goto(`${BASE_URL}/scenario-lab.html`, { waitUntil: 'commit', timeout: 60000 });
    await sleep(6000);

    // ── Select HAMMER 01 in the unified selector ─────────────────────────
    console.log('\n=== SELECT HAMMER 01 ===');
    const options = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="lab-scenario-selector"] option')).map((o) => o.value)
    );
    check(options.includes('hammer01'), 'selector offers hammer01', `options=${options.join(',')}`);
    check(options.length === 6, 'selector offers all six scenarios', `got ${options.length}`);

    await page.selectOption('[data-testid="lab-scenario-selector"]', 'hammer01');
    await sleep(1200);
    await shot(page, '01-hammer01-selected.png');

    let status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status before execution is NOT RUN', `got "${status}"`);

    let addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter reads 0/2', `got "${addCount}"`);

    const panelVisible = await page.evaluate(
      () => document.querySelector('[data-testid="hammer01-lab"]') !== null
    );
    check(panelVisible, 'hammer01 visual panel mounted');

    let text = await bodyText(page);
    check(text.includes('+4 ATR'), 'target rule shown in the panel');
    check(text.includes('50%'), 'partial-exit rule shown in the panel');

    // ── STEP 1: ENTRY ────────────────────────────────────────────────────
    console.log('\n=== STEP 1: ENTRY ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '02-entry.png');

    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status after entry is IN PROGRESS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'entry is not an add (0/2)', `got "${addCount}"`);

    text = await bodyText(page);
    check(text.includes('SHORT'), 'position card shows SHORT');
    check(text.includes('500 sh'), 'original position sized to 500 sh');
    check(text.includes('99.00'), '+4 ATR target 99.00 derived from entry ATR');
    check(text.includes('ENTRY'), 'entry marker on the chart/timeline');

    // ── STEP 2: DRIFT (no premature exit) ────────────────────────────────
    console.log('\n=== STEP 2: DRIFT (NO EXIT) ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '03-drift-no-exit.png');

    text = await bodyText(page);
    check(text.includes('500 sh'), 'full 500 sh still open after the drift');
    check(text.includes('No take-profit before the +4 ATR target is touched'), 'no-premature-TP assertion present');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after drift', `got "${addCount}"`);

    // ── STEP 3: TARGET + 50% PARTIAL EXIT ────────────────────────────────
    console.log('\n=== STEP 3: TARGET — 50% PARTIAL EXIT ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '04-target-partial-exit.png');

    text = await bodyText(page);
    check(text.includes('TP 50%'), 'take-profit marker label present');
    check(text.includes('250 sh'), 'remaining quantity is 250 sh');
    check(text.includes('YES (50% closed)'), 'target-hit flag shown in the position card');
    check(text.includes('Take-profit filled exactly at the +4 ATR target'), 'target-fill assertion present');
    check(text.includes('Original stop prices unchanged after the partial exit'), 'stop-preservation assertion present');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after the TP', `got "${addCount}"`);

    // ── STEP 4: REVERSAL (nothing exits) ─────────────────────────────────
    console.log('\n=== STEP 4: REVERSAL ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '05-reversal.png');

    text = await bodyText(page);
    check(text.includes('250 sh'), 'remainder still open after the reversal');
    check(text.includes('Reversal left the remainder open on the original stops'), 'reversal assertion present');

    // ── STEP 5: PROTECTIVE STOP 1 (first leg) ────────────────────────────
    console.log('\n=== STEP 5: PROTECTIVE STOP 1 ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(800);
    await shot(page, '06-protective-stop-1.png');

    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status still IN PROGRESS after stop 1', `got "${status}"`);

    text = await bodyText(page);
    check(text.includes('125 sh'), 'half the remainder closed by stop 1, 125 sh left');
    check(text.includes('First protective stop filled at its own stop price'), 'stop-1 fill assertion present');
    check(text.includes('100.01'), 'stop 1 filled at the first leg price 100.01');
    check(text.includes('Remainder still open after stop 1'), 'stop-2-still-active assertion present');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after stop 1', `got "${addCount}"`);

    // ── STEP 6: PROTECTIVE STOP 2 → FLAT ─────────────────────────────────
    console.log('\n=== STEP 6: PROTECTIVE STOP 2 → FLAT ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(800);
    await shot(page, '07-protective-stop-2-flat.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'final status is PASS', `got "${status}"`);

    text = await bodyText(page);
    check(text.includes('FLAT — trade finished.'), 'position card reports FLAT');
    check(text.includes('100.57'), 'stop 2 filled at the second leg price 100.57');
    check(text.includes('Stop closed the remainder to FLAT'), 'stop-out assertion present');
    check(text.includes('Realized P&L reconciles with all fills'), 'P&L reconciliation assertion present');
    check(text.includes('$77.50'), 'realized P&L reconciles to +$77.50');
    check(text.includes('No adds, doubles or VWAP adds anywhere (0/2)'), 'no-adds assertion present');

    // assertions all pass
    const assertionState = await page.evaluate(() => {
      const details = document.querySelector('[data-testid="lab-assertions"]');
      return details ? details.textContent : null;
    });
    check(assertionState !== null && assertionState.includes('✓'), 'collapsible assertions rendered');
    check(!assertionState.includes('✗'), 'no failing assertion', assertionState ?? 'null');

    // expand the collapsible assertions for the screenshot
    await page.evaluate(() => {
      const d = document.querySelector('[data-testid="lab-assertions"]');
      if (d) d.open = true;
    });
    await sleep(300);
    await shot(page, '08-assertions-expanded.png');

    // ── RESET → deterministic clean state ────────────────────────────────
    console.log('\n=== RESET ===');
    await page.click('[data-testid="lab-reset"]');
    await sleep(700);
    await shot(page, '09-reset.png');

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status back to NOT RUN after reset', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter back to 0/2 after reset', `got "${addCount}"`);
    const barCountAfterReset = await page.evaluate(() => {
      const caption = document.querySelector('[data-testid="lab-chart"] text:last-of-type');
      return caption ? caption.textContent : null;
    });
    check(barCountAfterReset !== null, 'chart caption present after reset', String(barCountAfterReset));

    // re-run to prove the replay is deterministic
    await page.click('[data-testid="lab-runall"]');
    await sleep(900);
    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 're-run after reset is PASS again', `got "${status}"`);
    const realizedAgain = await bodyText(page);
    check(realizedAgain.includes('FLAT — trade finished.'), 're-run reaches FLAT again');
    await shot(page, '10-rerun-after-reset.png');

    // ── Verify the four existing scenarios still work ────────────────────
    console.log('\n=== REGRESSION: EXISTING FOUR SCENARIOS ===');
    for (const [id, mustInclude] of [
      ['add-limit', ['adds 2/2', 'PASS']],
      ['hammer-entry-exit', ['FULL_STOP', 'PASS']],
      ['stale-feed-refusal', ['QUOTE_STALE', 'PASS']],
      ['eod-close', ['EOD_FLATTEN', 'PASS']],
    ]) {
      await page.selectOption('[data-testid="lab-scenario-selector"]', id);
      await sleep(900);
      const s = await textOf(page, 'lab-status');
      check(s === 'NOT RUN', `${id}: fresh panel starts NOT RUN`, `got "${s}"`);
      await page.click('[data-testid="lab-runall"]');
      await sleep(900);
      const t = await bodyText(page);
      const s2 = await textOf(page, 'lab-status');
      check(s2 === 'PASS', `${id}: scenario still PASS`, `got "${s2}"`);
      for (const needle of mustInclude) {
        check(t.includes(needle), `${id}: shows "${needle}"`);
      }
      await shot(page, `11-regression-${id}.png`);
    }

    // back to hammer01 so the last screenshot is the new scenario
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'hammer01');
    await sleep(600);
    await page.click('[data-testid="lab-runall"]');
    await sleep(900);
    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'hammer01 still PASS after all switching', `got "${status}"`);
    await shot(page, '12-hammer01-final.png');

    await browser.close();

    console.log(`\n${failures === 0 ? 'ALL HAMMER01 INTERACTION CHECKS PASSED' : `${failures} HAMMER01 CHECK(S) FAILED`}`);
    console.log(`Screenshots saved to ${SHOT_DIR}`);
    if (failures > 0) process.exit(1);
  } finally {
    try {
      const killer = spawn('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
      // A dead PID makes taskkill fail asynchronously; swallow it so cleanup never
      // masks the real result of the checks.
      killer.on('error', () => { try { vite.kill(); } catch { /* already gone */ } });
    } catch {
      vite.kill();
    }
  }
}

run().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
