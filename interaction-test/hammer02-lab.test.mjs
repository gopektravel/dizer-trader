/**
 * Browser-level interaction test for the HAMMER 02 visual scenario
 * (valid Hammer SHORT -> no take profit -> first protective stop leg ->
 *  second protective stop leg -> FLAT at a realized loss).
 *
 * Runs in the SAME isolated Vite + headless Chromium harness as scenario-nav,
 * on its own port (1925), and captures screenshots of every replay stage:
 * initial, entry, favourable drift, reversal, stop 1, stop 2 / FLAT,
 * assertions, reset, replay, edited ATR + risk params, regression.
 *
 * The installed Dizer Trader app is NEVER launched. Paper only.
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const PORT = 1925;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve('interaction-test/screenshots-hammer02');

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

    // ── Select HAMMER 02 in the unified selector ─────────────────────────
    console.log('\n=== SELECT HAMMER 02 ===');
    const options = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="lab-scenario-selector"] option')).map((o) => o.value)
    );
    check(options.includes('hammer02'), 'selector offers hammer02', `options=${options.join(',')}`);
    check(options.length === 6, 'selector offers all six scenarios', `got ${options.length}`);

    await page.selectOption('[data-testid="lab-scenario-selector"]', 'hammer02');
    await sleep(1200);
    await shot(page, '01-hammer02-selected.png');

    let status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status before execution is NOT RUN', `got "${status}"`);

    let addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter reads 0/2', `got "${addCount}"`);

    const panelVisible = await page.evaluate(
      () => document.querySelector('[data-testid="hammer02-lab"]') !== null
    );
    check(panelVisible, 'hammer02 visual panel mounted');

    let text = await bodyText(page);
    check(text.includes('NO TAKE PROFIT'), 'no-take-profit premise shown in the panel');
    check(text.includes('protective stop legs'), 'two-leg protective-stop premise shown');
    check(text.includes('Planned risk'), 'planned-vs-actual risk language present');
    check(text.includes('4 ATR price move is not 4R'), 'the 4 ATR ≠ 4R explainer is visible');
    check(text.includes('riskUSD'), 'R denominator (riskUSD) is identified in the panel');

    // ── STEP 1: ENTRY ────────────────────────────────────────────────────
    console.log('\n=== STEP 1: ENTRY ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '02-entry.png');

    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status after entry is IN PROGRESS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'entry is not an add (0/2)', `got "${addCount}"`);

    const originalQty = await textOf(page, 'lab-original-qty');
    check(originalQty === '500 sh', 'engine sized the entry to 500 sh', `got "${originalQty}"`);

    const entryAtr = await textOf(page, 'lab-entry-atr');
    check(entryAtr === '0.20', 'entry ATR shown as the locked snapshot 0.20', `got "${entryAtr}"`);

    const plannedRisk = await textOf(page, 'lab-planned-risk');
    check(plannedRisk === '$100.00', 'planned risk = 1% sizing budget $100.00', `got "${plannedRisk}"`);

    const initialStopRisk = await textOf(page, 'lab-initial-stop-risk');
    check(initialStopRisk === '$245.00', 'actual initial stop risk = $245.00', `got "${initialStopRisk}"`);

    const remainingRisk = await textOf(page, 'lab-remaining-risk');
    check(remainingRisk === '$245.00', 'remaining risk starts at $245.00', `got "${remainingRisk}"`);

    const currentQty = await textOf(page, 'lab-qty-current');
    check(currentQty === '500 sh', 'current quantity is 500 sh', `got "${currentQty}"`);

    const stopsText = await textOf(page, 'lab-stops');
    check(stopsText !== null && stopsText.includes('100.01'), 'stop 1 leg priced 100.01 is displayed', String(stopsText));
    check(stopsText !== null && stopsText.includes('250'), 'stop 1 leg allocates 250 shares', String(stopsText));
    check(stopsText !== null && stopsText.includes('100.57'), 'stop 2 leg priced 100.57 is displayed', String(stopsText));

    text = await bodyText(page);
    check(text.includes('SHORT'), 'position card shows SHORT');
    check(text.includes('Hammer stop structure built by the engine'), 'engine stop-leg assertion present');
    check(text.includes('Planned risk recorded separately from the stop structure risk'), 'planned-vs-actual risk assertion present');

    const chartSize = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="lab-chart"]');
      if (!el) return { w: 0, h: 0 };
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    check(chartSize.w > 600 && chartSize.h > 380, 'chart is rendered large (not a thumbnail)', `${chartSize.w}×${chartSize.h}`);

    // ── STEP 2: FAVOURABLE DRIFT (never reaches +4 ATR) ──────────────────
    console.log('\n=== STEP 2: FAVOURABLE DRIFT (NO EXIT) ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '03-drift-favourable.png');

    const driftQty = await textOf(page, 'lab-qty-current');
    check(driftQty === '500 sh', 'full 500 sh still open after the drift', `got "${driftQty}"`);

    const driftRealized = await textOf(page, 'lab-realized');
    check(driftRealized === '+$0.00', 'no exit was booked during the drift', `got "${driftRealized}"`);

    text = await bodyText(page);
    check(text.includes('No profit-taking: drift stays short of the +4 ATR target'), 'no-premature-TP assertion present');
    check(text.includes('Drift was favourable'), 'favourable-drift assertion present');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after drift', `got "${addCount}"`);

    // ── STEP 3: ADVERSE REVERSAL (stops untouched) ───────────────────────
    console.log('\n=== STEP 3: ADVERSE REVERSAL ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '04-reversal.png');

    const reversalQty = await textOf(page, 'lab-qty-current');
    check(reversalQty === '500 sh', 'reversal left all 500 sh open', `got "${reversalQty}"`);

    text = await bodyText(page);
    check(text.includes('Adverse reversal (still below the first stop) left the position untouched'), 'reversal assertion present');
    check(text.includes('Protective stops unchanged since entry'), 'stop-preservation assertion present');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after the reversal', `got "${addCount}"`);

    // ── STEP 4: FIRST PROTECTIVE STOP (nearest leg) ──────────────────────
    console.log('\n=== STEP 4: PROTECTIVE STOP 1 ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(800);
    await shot(page, '05-stop-1.png');

    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status still IN PROGRESS after stop 1', `got "${status}"`);

    const afterStop1Qty = await textOf(page, 'lab-qty-current');
    check(afterStop1Qty === '250 sh', 'stop 1 closed half the position, 250 sh left', `got "${afterStop1Qty}"`);

    const stop1Realized = await textOf(page, 'lab-realized');
    check(stop1Realized === '−$52.50', 'stop 1 booked −$52.50 realized', `got "${stop1Realized}"`);

    const stop1Remaining = await textOf(page, 'lab-remaining-risk');
    check(stop1Remaining === '$192.50', 'remaining open risk is $192.50', `got "${stop1Remaining}"`);

    text = await bodyText(page);
    check(text.includes('First protective stop triggered at the nearest leg (PARTIAL_STOP)'), 'stop-1 fill assertion present');
    check(text.includes('Remainder stayed protected by the second stop leg'), 'second stop still active assertion present');
    check(text.includes('Risk accounting: initial stop risk + realized = remaining stop risk'), 'risk accounting assertion present');
    check(text.includes('100.01'), 'stop 1 filled at the first leg price 100.01');
    check(text.includes('HIT'), 'first stop leg is marked HIT');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter still 0/2 after stop 1', `got "${addCount}"`);

    // ── STEP 5: SECOND PROTECTIVE STOP → FLAT ────────────────────────────
    console.log('\n=== STEP 5: PROTECTIVE STOP 2 → FLAT ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(900);
    await shot(page, '06-stop-2-flat.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'final status is PASS', `got "${status}"`);

    const flatFlag = await textOf(page, 'lab-flat');
    check(flatFlag === 'FLAT', 'position card reports FLAT', `got "${flatFlag}"`);

    const flatQty = await textOf(page, 'lab-qty-current');
    check(flatQty === '0 sh', 'engine quantity is 0 sh', `got "${flatQty}"`);

    const flatRealized = await textOf(page, 'lab-realized');
    check(flatRealized === '−$245.00', 'realized loss is −$245.00', `got "${flatRealized}"`);

    const flatR = await textOf(page, 'lab-realized-r');
    check(flatR === '-0.4900R', 'realized R = −0.4900R against the $500 budget', `got "${flatR}"`);

    const rDenominator = await textOf(page, 'lab-r-denominator');
    check(rDenominator === '$500.00', 'R denominator is the configured riskUSD $500.00', `got "${rDenominator}"`);

    const flatChart = await page.evaluate(
      () => document.querySelector('[data-testid="lab-chart-flat"]') !== null
    );
    check(flatChart, 'chart displays the FLAT badge');

    text = await bodyText(page);
    check(text.includes('Second protective stop closed the remainder to FLAT (FULL_STOP)'), 'final stop-out assertion present');
    check(text.includes('Second stop filled at the surviving leg'), 'second stop filled at its own price assertion present');
    check(text.includes('Realized loss reconciles with every engine fill'), 'P&L reconciliation assertion present');
    check(text.includes('R uses the configured riskUSD denominator (4 ATR is not 4R)'), 'R-denominator assertion present');
    check(text.includes('No adds, doubles or VWAP adds anywhere (0/2)'), 'no-adds assertion present');
    check(text.includes('No automatic R-based profit target fired during the trade'), 'no-4R-target assertion present');
    check(text.includes('No future candles appeared before their step'), 'no-lookahead assertion present');
    check(text.includes('100.57'), 'stop 2 filled at the second leg price 100.57');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter ended at 0/2', `got "${addCount}"`);

    // assertions all pass
    const assertionState = await page.evaluate(() => {
      const details = document.querySelector('[data-testid="lab-assertions"]');
      return details ? details.textContent : null;
    });
    check(assertionState !== null && assertionState.includes('✓'), 'collapsible assertions rendered');
    check(assertionState !== null && !assertionState.includes('✗'), 'no failing assertion', assertionState ?? 'null');

    // expand the collapsible assertions for the screenshot
    await page.evaluate(() => {
      const d = document.querySelector('[data-testid="lab-assertions"]');
      if (d) d.open = true;
    });
    await sleep(300);
    await shot(page, '07-assertions-expanded.png');

    // ── RESET → deterministic clean state ────────────────────────────────
    console.log('\n=== RESET ===');
    await page.click('[data-testid="lab-reset"]');
    await sleep(700);
    await shot(page, '08-reset.png');

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status back to NOT RUN after reset', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter back to 0/2 after reset', `got "${addCount}"`);
    const resetQty = await textOf(page, 'lab-original-qty');
    check(resetQty === '0 sh', 'reset clears the position sizing', `got "${resetQty}"`);
    const resetRealized = await textOf(page, 'lab-realized');
    check(resetRealized === '+$0.00', 'reset clears realized P&L', `got "${resetRealized}"`);

    // ── REPLAY → runs automatically and reproduces the same result ────────
    console.log('\n=== REPLAY ===');
    await page.click('[data-testid="lab-replay"]');
    await sleep(5200); // 5 steps × 700 ms + margin
    await shot(page, '09-replay.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'replay reaches PASS again', `got "${status}"`);
    const replayRealized = await textOf(page, 'lab-realized');
    check(replayRealized === '−$245.00', 'replay reproduces the same −$245.00 loss', `got "${replayRealized}"`);
    const replayQty = await textOf(page, 'lab-qty-current');
    check(replayQty === '0 sh', 'replay ends FLAT', `got "${replayQty}"`);

    // ── EDITED PARAMS → the ENGINE recalculates (not just labels) ────────
    console.log('\n=== EDITED PARAMS: ATR 0.10 · riskUSD 250 ===');
    await page.click('[data-testid="lab-inputs-toggle"]');
    await sleep(300);
    await page.fill('[data-testid="lab-param-atr"]', '0.1');
    await sleep(300);
    await page.fill('[data-testid="lab-param-riskUSD"]', '250');
    await sleep(500);
    await shot(page, '10-edited-inputs.png');

    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'editing a param resets the run', `got "${status}"`);

    const editedQty = await textOf(page, 'lab-qty-current');

    // run the edited scenario and prove the numbers changed because the ENGINE changed
    await page.click('[data-testid="lab-runall"]');
    await sleep(1200);
    await shot(page, '11-edited-atr-risk.png');

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'edited scenario still passes every rule', `got "${status}"`);
    check(editedQty === '0 sh', 'editing a param clears the engine position until the run', `got "${editedQty}"`);
    const editedOriginalQty = await textOf(page, 'lab-original-qty');
    check(editedOriginalQty === '1000 sh', 'ATR 0.10 resizes the engine position to 1000 sh', `got "${editedOriginalQty}"`);
    const editedAtr = await textOf(page, 'lab-entry-atr');
    check(editedAtr === '0.10', 'entry ATR locked at the edited 0.10', `got "${editedAtr}"`);
    const editedInitialRisk = await textOf(page, 'lab-initial-stop-risk');
    check(editedInitialRisk === '$440.00', 'edited ATR changes the actual initial stop risk to $440.00', `got "${editedInitialRisk}"`);
    const editedRealized = await textOf(page, 'lab-realized');
    check(editedRealized === '−$440.00', 'edited ATR changes the realized loss to −$440.00', `got "${editedRealized}"`);
    const editedR = await textOf(page, 'lab-realized-r');
    check(editedR === '-1.7600R', 'edited riskUSD 250 resizes R to −1.7600R', `got "${editedR}"`);
    const editedDenominator = await textOf(page, 'lab-r-denominator');
    check(editedDenominator === '$250.00', 'R denominator follows riskUSD 250', `got "${editedDenominator}"`);

    // ── REGRESSION: the other five scenarios still work ──────────────────
    console.log('\n=== REGRESSION: EXISTING FIVE SCENARIOS ===');
    for (const [id, mustInclude] of [
      ['add-limit', ['adds 2/2', 'PASS']],
      ['hammer01', ['PASS']],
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
      await shot(page, `12-regression-${id}.png`);
    }

    // back to hammer02 so the last screenshot is the new scenario
    await page.selectOption('[data-testid="lab-scenario-selector"]', 'hammer02');
    await sleep(900);
    await page.click('[data-testid="lab-runall"]');
    await sleep(1200);
    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'hammer02 still PASS after all switching (fresh defaults)', `got "${status}"`);
    const finalRealized = await textOf(page, 'lab-realized');
    check(finalRealized === '−$245.00', 'fresh hammer02 panel reproduces the default −$245.00', `got "${finalRealized}"`);
    await shot(page, '13-hammer02-final.png');

    await browser.close();

    console.log(`\n${failures === 0 ? 'ALL HAMMER02 INTERACTION CHECKS PASSED' : `${failures} HAMMER02 CHECK(S) FAILED`}`);
    console.log(`Screenshots saved to ${SHOT_DIR}`);
    if (failures > 0) process.exit(1);
  } finally {
    try {
      const killer = spawn('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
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
