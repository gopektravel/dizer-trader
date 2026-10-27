/**
 * INDEPENDENT AUDIT — walk every Scenario Lab entry end to end in a real browser.
 * Selects each catalog scenario, runs it, records PASS/FAIL/NOT RUN + event evidence,
 * screenshots each panel, and reports page errors. No app code is modified.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PORT = 1927;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve('interaction-test/screenshots-audit');

const IDS = [
  'session-replay',
  'add-limit',
  'hammer01',
  'hammer02',
  'hammer-entry-exit',
  'stale-feed-refusal',
  'eod-close',
  'volcano-confirmed-long',
  'volcano-no-confirmation',
  'volcano-not-eligible-at-open',
  'volcano-price-floor',
  'volcano-new-trade-cutoff',
  'volcano-management-after-cutoff',
  'hammer-window-expired',
  'hammer-failed-attempts-block',
  'floor-break-confirmed-short',
  'floor-break-no-confirmation',
  'floor-break-cutoff',
  'floor-break-add-limit',
  'shared-profit-targets-4r-10r',
  'shared-vwap-trail-monotonic',
  'shared-vwap-stop-merge',
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(url, maxAttempts = 120) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* not ready */ }
    await sleep(500);
  }
  throw new Error(`Server did not start at ${url}`);
}

async function run() {
  if (existsSync(SHOT_DIR)) rmSync(SHOT_DIR, { recursive: true });
  mkdirSync(SHOT_DIR, { recursive: true });
  const rows = [];
  const vite = spawn('npx', ['vite', '--config', 'interaction-test/vite.config.ts', '--port', String(PORT)], {
    stdio: 'ignore', shell: true,
  });
  await waitForServer(`${BASE_URL}/scenario-lab.html`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));

  await page.goto(`${BASE_URL}/scenario-lab.html`);
  await page.waitForSelector('[data-testid="scenario-lab-unified"]', { timeout: 30000 });

  for (const id of IDS) {
    const row = { id, mounted: false, status: 'NOT TESTED', detail: '' };
    try {
      const opt = await page.$(`[data-testid="lab-scenario-selector"] option[value="${id}"]`);
      if (!opt) {
        row.detail = 'option missing from catalog';
        rows.push(row);
        continue;
      }
      await page.selectOption('[data-testid="lab-scenario-selector"]', id);
      await sleep(700);
      const panel = await page.$('[data-testid="replay-lab"],[data-testid="generic-scenario-lab"],[data-testid="add-limit-lab"],[data-testid="hammer01-lab"],[data-testid="hammer02-lab"]');
      row.mounted = !!panel;
      if (!panel) {
        row.detail = 'no panel mounted';
        rows.push(row);
        continue;
      }
      // Run to completion using whichever controls exist.
      if (await page.$('[data-testid="replay-runall"]')) {
        await page.click('[data-testid="replay-runall"]');
        await sleep(2500);
      } else if (await page.$('[data-testid="lab-runall"]')) {
        await page.click('[data-testid="lab-runall"]');
        await sleep(1200);
      }
      const status = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="lab-status"]');
        return el ? el.textContent.trim() : null;
      });
      if (status) row.status = status;
      const checks = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="lab-checks"],[data-testid="replay-events"]');
        return el ? el.innerText.slice(0, 300).replace(/\n/g, ' | ') : null;
      });
      if (checks) row.detail = checks;
      await page.screenshot({ path: path.join(SHOT_DIR, `${id}.png`) });
    } catch (e) {
      row.detail = `harness error: ${String(e).slice(0, 160)}`;
    }
    rows.push(row);
    console.log(`${row.mounted ? 'MOUNT' : '----'} ${row.status.padEnd(9)} ${row.id} ${row.detail.slice(0, 110)}`);
  }

  console.log(`\nPAGE ERRORS: ${errors.length}`);
  errors.slice(0, 10).forEach((e) => console.log('  ' + e));
  writeFileSync(path.join(SHOT_DIR, 'audit-rows.json'), JSON.stringify(rows, null, 1));
  const pass = rows.filter((r) => r.status === 'PASS').length;
  const fail = rows.filter((r) => r.status === 'FAIL').length;
  const other = rows.length - pass - fail;
  console.log(`\nSUMMARY mounted=${rows.filter((r) => r.mounted).length}/${rows.length} PASS=${pass} FAIL=${fail} OTHER=${other}`);
  await browser.close();
  vite.kill();
  await sleep(1000);
  if (vite.exitCode === null) {
    try { process.kill(vite.pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

run().catch((e) => {
  console.error('AUDIT ERROR', e);
  process.exit(2);
});
