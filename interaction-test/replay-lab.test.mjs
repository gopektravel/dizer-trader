/**
 * Browser-level interaction test for the HISTORICAL SESSION REPLAY lab panel.
 *
 * Selects 'session-replay', steps through real SPY bars on the real engine,
 * and verifies chart progression + trade-event inspection.
 * Runs in isolated Vite + headless Chromium harness.
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const PORT = 1926;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve('interaction-test/screenshots-replay');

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

const textOf = (page, testid) =>
  page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return el ? (el.textContent ?? '').trim() : null;
  }, testid);

let failures = 0;
const check = (cond, label, detail = '') => {
  if (!cond) {
    failures += 1;
    console.log(`  FAIL  ${label} — ${detail}`);
  } else {
    console.log(`  PASS  ${label}`);
  }
};

async function run() {
  if (existsSync(SHOT_DIR)) rmSync(SHOT_DIR, { recursive: true });
  mkdirSync(SHOT_DIR, { recursive: true });

  console.log('Starting Vite dev server (isolated replay harness)...');
  const vite = spawn('npx', ['vite', '--config', 'interaction-test/vite.config.ts', '--port', String(PORT)], {
    stdio: 'ignore',
    shell: true,
  });
  await waitForServer(`${BASE_URL}/scenario-lab.html`);

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(`${BASE_URL}/scenario-lab.html`);
  await page.waitForSelector('[data-testid="scenario-lab-unified"]', { timeout: 30000 });

  await page.selectOption('[data-testid="lab-scenario-selector"]', 'session-replay');
  await page.waitForSelector('[data-testid="replay-lab"]', { timeout: 15000 });
  check(true, 'replay panel mounts from catalog');

  const progress0 = await textOf(page, 'replay-progress');
  check(/BAR 0\/390/.test(progress0 ?? ''), 'player auto-arms at bar 0 on mount', `got "${progress0}"`);

  // STEP 30 bars and verify chart progression.
  for (let i = 0; i < 30; i += 1) await page.click('[data-testid="replay-step"]');
  let progress = await textOf(page, 'replay-progress');
  check(/BAR 30\/390/.test(progress ?? ''), 'STEP advances chart progression', `got "${progress}"`);

  // RUN ALL completes the session; events panel inspects engine output.
  // The S1 default (Volcano LONG @ 770.00) genuinely fires on this session.
  await page.click('[data-testid="replay-runall"]');
  await sleep(2500);
  progress = await textOf(page, 'replay-progress');
  check(/BAR 390\/390/.test(progress ?? ''), 'RUN ALL completes 390-bar session', `got "${progress}"`);
  const events = await textOf(page, 'replay-events');
  check(events != null && events.includes('TRADE EVENTS'), 'trade-event inspection renders', `got "${(events ?? '').slice(0, 80)}"`);
  check(events != null && /ENTRY/.test(events), 'default scenario fills engine events (summary)', `got "${(events ?? '').slice(0, 200)}"`);
  const verdict = await textOf(page, 'replay-verdict');
  check(verdict != null && /LAST VERDICT/.test(verdict), 'verdict readout renders', `got "${(verdict ?? '').slice(0, 120)}"`);

  await page.screenshot({ path: path.join(SHOT_DIR, 'replay-done.png'), fullPage: true });

  check(errors.length === 0, 'no page errors', errors.slice(0, 3).join(' | '));

  await browser.close();
  vite.kill();
  await sleep(1000);
  if (vite.exitCode === null) {
    try { process.kill(vite.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  console.log(failures === 0 ? 'REPLAY LAB: ALL PASS' : `REPLAY LAB: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => {
  console.error('REPLAY LAB ERROR', e);
  process.exit(2);
});
