/**
 * Isolated browser-level interaction test for the SCENARIO LAB · ADD-LIMIT panel.
 *
 * It runs the panel in a bare Vite + headless Chromium harness (NO installed Dizer Trader app,
 * no OpenD, no providers, no paper-account data) and asserts on what is ACTUALLY VISIBLE:
 * the chart, the controls, the status pill, the add counter, the engine-decision explanation,
 * the position panel and the editable inputs.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

const PORT = 1922;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = path.resolve(process.cwd(), 'interaction-test', 'screenshots');

let failures = 0;
function check(ok, label, extra = '') {
  if (ok) {
    console.log(`  PASS  ${label}${extra ? ` — ${extra}` : ''}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ''}`);
  }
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

/** Every visible string inside the lab, so we can prove nothing says `undefined`. */
const panelText = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('[data-testid="add-limit-lab"]');
    return el ? (el.innerText ?? '') : '';
  });

async function chartBox(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="lab-chart"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true });
}

async function run() {
  if (!existsSync(SHOT_DIR)) mkdirSync(SHOT_DIR, { recursive: true });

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

    console.log('\nNavigating to the add-limit harness...');
    await page.goto(`${BASE_URL}/addlimit.html`, { waitUntil: 'commit', timeout: 60000 });
    await sleep(6000);

    const rootChildren = await page.evaluate(() => document.getElementById('root')?.children.length ?? 0);
    check(rootChildren > 0, 'panel mounted', `root children = ${rootChildren}`);

    // ── STATE 0: initial ───────────────────────────────────────────────────
    console.log('\n=== STATE 0: INITIAL ===');
    await shot(page, '01-initial.png');

    const panelW = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="add-limit-lab"]');
      return el ? Math.round(el.getBoundingClientRect().width) : 0;
    });
    let box = await chartBox(page);
    check(box !== null, 'candlestick chart element is rendered');
    check(box && box.w >= panelW * 0.6, 'chart uses most of the available width',
      `chart ${box?.w}px of panel ${panelW}px (${Math.round(((box?.w ?? 0) / panelW) * 100)}%)`);
    check(box && box.h >= 220, 'chart is a real height (not a strip)', `height ${box?.h}px`);

    let status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'status before execution is NOT RUN', `got "${status}"`);

    let checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && !checksText.includes('FAIL'), 'no red FAIL panel before running anything');
    check(checksText !== null && !checksText.includes('✗'), 'no failed assertion before running anything');
    check(checksText !== null && checksText.includes('NOT RUN'), 'verdict box explains NOT RUN');

    let addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'add counter reads 0/2', `got "${addCount}"`);

    let fullText = await panelText(page);
    check(!/undefined/.test(fullText), 'nothing in the panel says "undefined"');

    const posText = await textOf(page, 'lab-position');
    check(posText !== null && posText.includes('FLAT'), 'position panel shows FLAT before the run');
    check(posText !== null && posText.includes('Add count'), 'position panel shows an add-count row');

    // ── STEP 1: ENTRY ─────────────────────────────────────────────────────
    console.log('\n=== STEP 1: ENTRY ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '02-after-entry.png');

    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'status after entry is IN PROGRESS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'entry does not count as an add (0/2)', `got "${addCount}"`);

    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && !checksText.includes('FAIL'), 'still no FAIL verdict mid-run');
    check(checksText !== null && checksText.includes('Accepted'), 'engine acceptance is explained in words');

    const entryPos = await textOf(page, 'lab-position');
    check(entryPos !== null && /SHORT/.test(entryPos), 'position panel shows the SHORT');
    check(entryPos !== null && /Entry price/.test(entryPos), 'position panel shows entry price');
    check(entryPos !== null && /Average entry/.test(entryPos), 'position panel shows average entry');
    check(entryPos !== null && /Quantity/.test(entryPos), 'position panel shows quantity');
    check(entryPos !== null && /Risk \(1R\)/.test(entryPos), 'position panel shows risk');
    check(entryPos !== null && /Open P&L/.test(entryPos), 'position panel shows P&L');
    check(entryPos !== null && /STOPS/.test(entryPos), 'position panel shows stops');

    const candleCount = await page.evaluate(
      () => document.querySelectorAll('[data-testid="lab-chart"] rect').length
    );
    check(candleCount > 0, 'chart is drawing real candles', `${candleCount} rects`);

    const timelineText = await textOf(page, 'lab-timeline');
    check(timelineText !== null && timelineText.includes('ENTRY'), 'timeline lists the entry below the chart');

    // ── STEP 2: first ADD ─────────────────────────────────────────────────
    console.log('\n=== STEP 2: FIRST ADD (DOUBLE) ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '03-first-add.png');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 1/2', 'first add moves the counter to 1/2', `got "${addCount}"`);
    status = await textOf(page, 'lab-status');
    check(status === 'IN PROGRESS', 'still IN PROGRESS after the first add', `got "${status}"`);
    const add1Pos = await textOf(page, 'lab-position');
    check(add1Pos !== null && add1Pos.includes('Add count'), 'position panel shows the add count');
    fullText = await panelText(page);
    check(!/undefined/.test(fullText), 'still no "undefined" anywhere after the first add');

    // ── STEP 3: second ADD (VWAP) ─────────────────────────────────────────
    console.log('\n=== STEP 3: SECOND ADD (VWAP) ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '04-second-add.png');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'second add moves the counter to 2/2', `got "${addCount}"`);
    const markers = await page.evaluate(() => {
      const svg = document.querySelector('[data-testid="lab-chart"]');
      if (!svg) return { entry: 0, add: 0, refused: 0 };
      const t = svg.textContent ?? '';
      return {
        entry: (t.match(/ENTRY/g) || []).length,
        add: (t.match(/ADD /g) || []).length,
        refused: (t.match(/REFUSED/g) || []).length,
      };
    });
    check(markers.entry >= 1, 'chart shows an ENTRY marker', `${markers.entry}`);
    check(markers.add >= 2, 'chart shows both ADD markers', `${markers.add}`);

    // ── STEP 4: third add REFUSED ─────────────────────────────────────────
    console.log('\n=== STEP 4: THIRD ADD REFUSED ===');
    await page.click('[data-testid="lab-step"]');
    await sleep(700);
    await shot(page, '05-third-refused.png');

    const endMarkers = await page.evaluate(() => {
      const svg = document.querySelector('[data-testid="lab-chart"]');
      if (!svg) return { entry: 0, add: 0, refused: 0 };
      const t = svg.textContent ?? '';
      return {
        entry: (t.match(/ENTRY/g) || []).length,
        add: (t.match(/ADD /g) || []).length,
        refused: (t.match(/REFUSED/g) || []).length,
      };
    });
    check(endMarkers.refused >= 1, 'chart shows the REFUSED marker', `${endMarkers.refused}`);

    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'final status is PASS', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'refusal leaves the counter at 2/2', `got "${addCount}"`);

    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && checksText.includes('PASS'), 'verdict box reports PASS');
    check(checksText !== null && checksText.includes('ADD_LIMIT_EXCEEDED'), 'technical code preserved in details');
    check(
      checksText !== null && checksText.includes('Third add rejected: maximum two adds per trade.'),
      'code translated into the plain rule sentence',
      checksText ? checksText.slice(0, 160) : 'no text'
    );
    check(checksText !== null && !checksText.includes('undefined'), 'no "undefined" in the verdict box');
    check(checksText !== null && checksText.includes('✓'), 'checks render as passed');

    const refusedBox = await chartBox(page);
    check(refusedBox !== null && refusedBox.w >= panelW * 0.6, 'chart is still the main element at the end');

    fullText = await panelText(page);
    check(!/undefined/.test(fullText), 'nothing in the panel says "undefined" at the end');
    check(!/NaN/.test(fullText), 'nothing in the panel says "NaN" at the end');

    // Remember the real final quantity so the edited-input run can be compared against it.
    const basePos = await textOf(page, 'lab-position');
    const baseQty = basePos ? parseInt((basePos.match(/SHORT[^0-9]*(\d+)\s*sh/) ?? [])[1] ?? '0', 10) : 0;
    check(baseQty > 0, 'captured the baseline position quantity', `${baseQty} sh`);

    // ── RESET ─────────────────────────────────────────────────────────────
    console.log('\n=== RESET ===');
    await page.click('[data-testid="lab-reset"]');
    await sleep(600);
    await shot(page, '06-reset.png');
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 0/2', 'reset returns the counter to 0/2', `got "${addCount}"`);
    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'reset returns the status to NOT RUN', `got "${status}"`);
    checksText = await textOf(page, 'lab-checks');
    check(checksText !== null && !checksText.includes('FAIL'), 'reset shows no FAIL');
    check(checksText !== null && !checksText.includes('✗'), 'reset shows no failed assertion');

    // ── EDITABLE INPUTS ───────────────────────────────────────────────────
    console.log('\n=== CHANGED INPUT VALUES ===');
    await page.click('[data-testid="lab-inputs-toggle"]');
    await sleep(400);
    const riskInput = page.locator('[data-testid="lab-param-riskPercent"]');
    const beforeValue = await riskInput.inputValue();
    await riskInput.fill('0.005');
    await riskInput.blur();
    await sleep(600);
    const afterValue = await riskInput.inputValue();
    check(beforeValue !== afterValue, 'editable input accepted the new value', `${beforeValue} -> ${afterValue}`);
    status = await textOf(page, 'lab-status');
    check(status === 'NOT RUN', 'editing an input rebuilds the engine and returns to NOT RUN', `got "${status}"`);
    await shot(page, '07-edited.png');

    // The edited value must change a REAL engine outcome, not just the field.
    await page.click('[data-testid="lab-runall"]');
    await sleep(700);
    const editedPos = await textOf(page, 'lab-position');
    const qtyMatch = editedPos ? editedPos.match(/SHORT[^0-9]*(\d+)\s*sh/) : null;
    const editedQty = qtyMatch ? parseInt(qtyMatch[1], 10) : 0;
    check(editedQty > 0, 'edited risk% produced a real position', editedPos ? editedPos.slice(0, 60) : 'none');
    check(
      editedQty > 0 && editedQty < baseQty,
      'edited risk% changed the real engine quantity',
      `${baseQty} sh -> ${editedQty} sh`
    );
    status = await textOf(page, 'lab-status');
    check(status === 'PASS', 'scenario still PASSes with the edited input', `got "${status}"`);
    addCount = await textOf(page, 'lab-addcount');
    check(addCount === 'adds 2/2', 'edited run still stops at 2/2', `got "${addCount}"`);
    await shot(page, '08-edited-ran.png');

    fullText = await panelText(page);
    check(!/undefined/.test(fullText), 'no "undefined" anywhere after editing inputs');

    await browser.close();

    console.log(`\n${failures === 0 ? 'ALL INTERACTION CHECKS PASSED' : `${failures} INTERACTION CHECK(S) FAILED`}`);
    console.log(`Screenshots saved to ${SHOT_DIR}`);
    if (failures > 0) process.exit(1);
  } finally {
    // Kill the WHOLE spawn tree: `vite.kill()` only reaps the npx wrapper and would leave the
    // real dev server orphaned on the port for the next run.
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
