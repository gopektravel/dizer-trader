/**
 * Browser-level interaction test for the UNIFIED SCENARIO LAB panel.
 *
 * Tests navigation across all 4 scenarios.
 * Runs in isolated Vite + headless Chromium harness.
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const PORT = 1922;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve('interaction-test/screenshots-unified');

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

  try {
    await waitForServer(BASE_URL);
    console.log('Vite server ready.');

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[browser-error] ${msg.text()}`);
    });

    // ── Navigate to unified scenario lab harness ──────────────────────────
    console.log('\nNavigating to the unified scenario lab harness...');
    await page.goto(`${BASE_URL}/scenario-lab.html`, { waitUntil: 'commit', timeout: 60000 });
    await sleep(6000);

    const panelW = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="scenario-lab-unified"]');
      return el ? Math.round(el.getBoundingClientRect().width) : 0;
    });
    check(panelW > 0, 'unified panel mounted', `panel width = ${panelW}`);

    // ── STATE 0: initial (ADD-LIMIT selected by default) ──────────────────
    console.log('\n=== STATE 0: INITIAL (ADD-LIMIT) ===');
    await shot(page, '01-initial-add-limit.png');

    let status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status before execution is NOT RUN', `got "${status}"`);

    let addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter reads 0/2', `got "${addCount}"`);

    let scenarioSelector = await page.locator('[data-testid="lab-scenario-selector"]').inputValue();
    check(scenarioSelector === 'add-limit', 'default scenario is add-limit', `got "${scenarioSelector}"`);

    // ── Run ADD-LIMIT scenario ────────────────────────────────────────────
    console.log('\n=== RUNNING ADD-LIMIT ===');

    // Step 1: ENTRY
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '02-add-limit-step1-entry.png');
    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status after step 1 is IN_PROGRESS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after entry', `got "${addCount}"`);

    // Step 2: ADD 1/2
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '03-add-limit-step2-add1.png');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 1/2', 'add counter moves to 1/2', `got "${addCount}"`);

    // Step 3: ADD 2/2
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '04-add-limit-step3-add2.png');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'add counter moves to 2/2', `got "${addCount}"`);

    // Step 4: THIRD ADD REFUSED
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '05-add-limit-step4-refused.png');
    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'final status is PASS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'refusal leaves counter at 2/2', `got "${addCount}"`);
    let checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && checksText.includes('PASS'), 'verdict box reports PASS');
    check(checksText !== null && checksText.includes('ADD_LIMIT_EXCEEDED'), 'technical code preserved');
    check(checksText !== null && checksText.includes('Third add rejected: maximum two adds per trade.'), 'plain sentence present');

    // ── Switch to HAMMER ENTRY + FULL STOP ────────────────────────────────
    console.log('\n=== SWITCH TO HAMMER ENTRY + FULL STOP ===');
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'hammer-entry-exit');
    await sleep(1000);
    await shot(page, '06-hammer-entry-selected.png');

    scenarioSelector = await page.locator('[data-testid="lab-scenario-selector"]').inputValue();
    check(scenarioSelector === 'hammer-entry-exit', 'scenario selector shows hammer-entry-exit', `got "${scenarioSelector}"`);

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status reset to NOT RUN after switch', `got "${status}"`);

    // Run Hammer scenario
    await page.click('[data-testid="lab-runall"]');
    await sleep(1000);
    await shot(page, '07-hammer-entry-ran.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'hammer scenario PASS', `got "${status}"`);
    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && checksText.includes('ENTRY'), 'ENTRY event present');
    check(checksText !== null && checksText.includes('FULL_STOP'), 'FULL_STOP event present');
    check(checksText !== null && checksText.includes('FLAT'), 'final position FLAT');

    // ── Switch to STALE FEED REFUSAL ──────────────────────────────────────
    console.log('\n=== SWITCH TO STALE FEED REFUSAL ===');
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'stale-feed-refusal');
    await sleep(1000);
    await shot(page, '08-stale-feed-selected.png');

    scenarioSelector = await page.locator('[data-testid="lab-scenario-selector"]').inputValue();
    check(scenarioSelector === 'stale-feed-refusal', 'scenario selector shows stale-feed-refusal', `got "${scenarioSelector}"`);

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status reset to NOT RUN after switch', `got "${status}"`);

    await page.click('[data-testid="lab-runall"]');
    await sleep(1000);
    await shot(page, '09-stale-feed-ran.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'stale feed scenario PASS', `got "${status}"`);
    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && checksText.includes('NO_TRADE'), 'NO_TRADE event present');
    check(checksText !== null && checksText.includes('QUOTE_STALE'), 'QUOTE_STALE refusal present');
    check(checksText !== null && checksText.includes('FLAT'), 'final position FLAT');

    // ── Switch to EOD FLATTEN ─────────────────────────────────────────────
    console.log('\n=== SWITCH TO EOD FLATTEN ===');
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'eod-close');
    await sleep(1000);
    await shot(page, '10-eod-close-selected.png');

    scenarioSelector = await page.locator('[data-testid="lab-scenario-selector"]').inputValue();
    check(scenarioSelector === 'eod-close', 'scenario selector shows eod-close', `got "${scenarioSelector}"`);

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status reset to NOT RUN after switch', `got "${status}"`);

    await page.click('[data-testid="lab-runall"]');
    await sleep(1000);
    await shot(page, '11-eod-close-ran.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'eod close scenario PASS', `got "${status}"`);
    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && checksText.includes('ENTRY'), 'ENTRY event present');
    check(checksText !== null && checksText.includes('EOD_FLATTEN'), 'EOD_FLATTEN event present');
    check(checksText !== null && checksText.includes('FLAT'), 'final position FLAT');

    // ── Return to ADD-LIMIT and verify clean simulation ───────────────────
    console.log('\n=== RETURN TO ADD-LIMIT (CLEAN) ===');
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'add-limit');
    await sleep(1000);
    await shot(page, '12-add-limit-returned.png');

    scenarioSelector = await page.locator('[data-testid="lab-scenario-selector"]').inputValue();
    check(scenarioSelector === 'add-limit', 'scenario selector shows add-limit', `got "${scenarioSelector}"`);

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status reset to NOT RUN on return', `got "${status}"`);

    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter reset to 0/2', `got "${addCount}"`);

    // Run ADD-LIMIT again to verify clean state
    await page.click('[data-testid="lab-runall"]');
    await sleep(1000);
    await shot(page, '13-add-limit-replay.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'add-limit replay PASS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'replay counter at 2/2', `got "${addCount}"`);

    await browser.close();

    console.log(`\n${failures === 0 ? 'ALL INTERACTION CHECKS PASSED' : `${failures} INTERACTION CHECK(S) FAILED`}`);
    console.log(`Screenshots saved to ${SHOT_DIR}`);
    if (failures > 0) process.exit(1);
  } finally {
    try {
      spawn('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
    } catch {
      vite.kill();
    }
  }
}

run().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});