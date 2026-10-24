/**
 * BETA 0.1.18 — KEY-LEVEL INTERACTION REGRESSION TESTS
 *
 * Real-browser pointer tests for two native defects:
 *  BUG 1 — Second drag fails: dragging the SAME key level repeatedly must work,
 *         including a level whose hitband passes under the floating inspector.
 *  BUG 2 — ARM button disappears: click a level → ARM/DISARM must be visible and clickable.
 *
 * This test drives the REAL CandleChart via Playwright + Vite dev server.
 * No source-string assertions; only DOM/visual/state checks.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 1923;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function waitForServer(url, maxAttempts = 40) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* not ready */ }
    await sleep(500);
  }
  throw new Error(`Server did not start at ${url}`);
}

async function getLevelLineY(page, levelId) {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-level-id="${id}"]`);
    if (!el) return null;
    const line = el.querySelector('.kl-hitline');
    if (!line) return null;
    const y = line.getAttribute('y1');
    return y ? parseFloat(y) : null;
  }, levelId);
}

async function getLevelBandRect(page, levelId) {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-level-id="${id}"]`);
    if (!el) return null;
    const band = el.querySelector('.kl-hitband');
    if (!band) return null;
    return band.getBoundingClientRect();
  }, levelId);
}

async function getInspectorRect(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.kl-inspector');
    if (!el) return null;
    return el.getBoundingClientRect();
  });
}

/** Find the ARM/DISARM button specifically (text contains ARM or DISARM). */
async function getArmButtonRect(page) {
  return page.evaluate(() => {
    const inspector = document.querySelector('.kl-inspector');
    if (!inspector) return null;
    const buttons = inspector.querySelectorAll('button');
    for (const btn of buttons) {
      const text = btn.textContent?.trim().toUpperCase() ?? '';
      if (text === 'ARM' || text === 'DISARM') {
        return {
          rect: btn.getBoundingClientRect(),
          text: btn.textContent?.trim(),
          disabled: btn.disabled,
          opacity: window.getComputedStyle(btn).opacity,
          cursor: window.getComputedStyle(btn).cursor,
        };
      }
    }
    return null;
  });
}

/** Audit ALL inspector controls for clickability. */
async function getInspectorControlAudit(page) {
  return page.evaluate(() => {
    const inspector = document.querySelector('.kl-inspector');
    if (!inspector) return null;
    const results = [];
    const controls = inspector.querySelectorAll('button, input, select, textarea');
    controls.forEach((el, index) => {
      const cs = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      results.push({
        index,
        tag: el.tagName.toLowerCase(),
        text: (el.textContent?.trim() || el.getAttribute('placeholder') || '').slice(0, 24),
        pointerEvents: cs.pointerEvents,
        cursor: cs.cursor,
        opacity: cs.opacity,
        disabled: 'disabled' in el ? el.disabled : null,
        visible: rect.width > 0 && rect.height > 0,
        // The element that actually receives the pointer at its own centre must be it (or a descendant)
        hitAtCenter: (() => {
          const cx = rect.x + rect.width / 2;
          const cy = rect.y + rect.height / 2;
          const top = document.elementFromPoint(cx, cy);
          return top ? top.closest('.kl-inspector') !== null : false;
        })(),
      });
    });
    return results;
  });
}

/** Verify production CSS is loaded and inspector geometry is correct. */
async function getProductionCssEvidence(page) {
  return page.evaluate(() => {
    const inspector = document.querySelector('.kl-inspector');
    if (!inspector) return null;
    const cs = window.getComputedStyle(inspector);
    const sheets = [...document.styleSheets].map((s) => s.href ?? s.ownerNode?.textContent?.slice(0, 40) ?? 'unknown').filter(Boolean);
    return {
      position: cs.position,
      top: cs.top,
      left: cs.left,
      width: cs.width,
      zIndex: cs.zIndex,
      pointerEvents: cs.pointerEvents,
      sheetCount: document.styleSheets.length,
      terminalLoaded: sheets.some((s) => String(s).includes('terminal')) || document.styleSheets.length > 2,
    };
  });
}

async function getCommitLog(page) {
  return page.evaluate(() => {
    const container = document.querySelector('[data-testid="chart-container"]');
    if (!container) return [];
    const statusBar = container.parentElement?.querySelector('div:last-child');
    if (!statusBar) return [];
    return statusBar.textContent?.split(' | ').filter(Boolean) ?? [];
  });
}

async function clickTimeframe(page, tf) {
  await page.click(`[data-testid="tf-${tf}"]`);
  await sleep(500);
}

async function dragLevel(page, levelId, deltaY, steps = 5, clickXOffset = 0.5) {
  const band = await getLevelBandRect(page, levelId);
  if (!band) return { success: false, reason: 'band not found' };
  // clickXOffset: 0 = left edge, 0.5 = center, 1 = right edge
  const cx = band.x + band.width * clickXOffset;
  const cy = band.y + band.height / 2;

  await page.mouse.move(cx, cy);
  await sleep(80);
  await page.mouse.down();
  await sleep(80);
  await page.mouse.move(cx, cy + deltaY, { steps });
  await sleep(200);
  await page.mouse.up();
  await sleep(300);

  return { success: true, startY: cy, endY: cy + deltaY, clickX: cx };
}

async function clickLevel(page, levelId) {
  const band = await getLevelBandRect(page, levelId);
  if (!band) return { success: false, reason: 'band not found' };
  const cx = band.x + band.width / 2;
  const cy = band.y + band.height / 2;

  await page.mouse.move(cx, cy);
  await sleep(80);
  await page.mouse.down();
  await sleep(80);
  await page.mouse.up();
  await sleep(300);

  return { success: true };
}

async function run() {
  console.log('Starting Vite dev server...');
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
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[browser-error] ${msg.text()}`);
    });

    console.log('Navigating to test page...');
    await page.goto(BASE_URL, { waitUntil: 'commit', timeout: 60000 });
    await sleep(6000);

    // ── TEST A1: 5 consecutive drags on MID-CHART level (regression) ───────
    console.log('\n=== TEST A1: 5 consecutive drags on mid-chart level (kl-resistance) ===');
    await clickTimeframe(page, '1m');

    let levelId = 'kl-resistance';
    let prevY = await getLevelLineY(page, levelId);
    console.log(`Initial level Y: ${prevY}`);

    let allDragsPassed = true;
    for (let i = 1; i <= 5; i++) {
      const bandBefore = await getLevelBandRect(page, levelId);
      const result = await dragLevel(page, levelId, (i % 2 === 1 ? 40 : -40));
      const yAfter = await getLevelLineY(page, levelId);

      console.log(`Drag ${i}: bandBefore=${bandBefore ? Math.round(bandBefore.y) : 'null'} yAfter=${yAfter}`);

      if (yAfter === null || prevY === null || Math.abs(yAfter - prevY) < 5) {
        console.log(`  → FAIL (did not move)`);
        allDragsPassed = false;
      } else {
        console.log(`  → PASS (moved ${Math.abs(yAfter - prevY).toFixed(1)}px)`);
      }
      prevY = yAfter;
    }
    console.log(`5 consecutive drags (mid-chart): ${allDragsPassed ? 'ALL PASS' : 'SOME FAILED'}`);

    // ── TEST A2: 5 consecutive drags on TOP-CHART level (BUG 1 reproduction) ──
    console.log('\n=== TEST A2: 5 consecutive drags on TOP level (kl-top) clicking LEFT side — BUG 1 ===');
    levelId = 'kl-top';
    prevY = await getLevelLineY(page, levelId);
    console.log(`Initial top level Y: ${prevY}`);

    let topDragsPassed = true;
    for (let i = 1; i <= 5; i++) {
      const bandBefore = await getLevelBandRect(page, levelId);
      // Click at 10% from left (x≈4+1224*0.1≈126) - UNDER the inspector (x=4-156)
      const result = await dragLevel(page, levelId, (i % 2 === 1 ? 30 : -30), 5, 0.1);
      const yAfter = await getLevelLineY(page, levelId);

      console.log(`Drag ${i}: bandBefore=${bandBefore ? Math.round(bandBefore.y) : 'null'} clickX=${Math.round(result.clickX)} yAfter=${yAfter}`);

      if (yAfter === null || prevY === null || Math.abs(yAfter - prevY) < 5) {
        console.log(`  → FAIL (did not move)`);
        topDragsPassed = false;
      } else {
        console.log(`  → PASS (moved ${Math.abs(yAfter - prevY).toFixed(1)}px)`);
      }
      prevY = yAfter;
    }
    console.log(`5 consecutive drags (top level, left click): ${topDragsPassed ? 'ALL PASS' : 'SOME FAILED (BUG 1 reproduced)'}`);

    // ── TEST B: Click level → inspector & ARM button (BUG 2) ───────────────
    console.log('\n=== TEST B: Click level → inspector & ARM button (BUG 2) ===');
    await clickTimeframe(page, '1m');
    await sleep(300);

    // Click the resistance level to select it (it has setupPermission so ARM is enabled)
    levelId = 'kl-resistance';
    await clickLevel(page, levelId);
    await sleep(500);

    const inspector = await getInspectorRect(page);
    const armBtn = await getArmButtonRect(page);

    console.log(`Inspector rect: ${inspector ? JSON.stringify({x: Math.round(inspector.x), y: Math.round(inspector.y), w: Math.round(inspector.width), h: Math.round(inspector.height)}) : 'NOT FOUND'}`);
    console.log(`ARM/DISARM button: ${armBtn ? JSON.stringify({text: armBtn.text, rect: armBtn.rect ? {x: Math.round(armBtn.rect.x), y: Math.round(armBtn.rect.y), w: Math.round(armBtn.rect.width), h: Math.round(armBtn.rect.height)} : null, disabled: armBtn.disabled, opacity: armBtn.opacity, cursor: armBtn.cursor}) : 'NOT FOUND'}`);

    let inspectorVisible = inspector !== null && inspector.width > 0 && inspector.height > 0;
    let armVisible = armBtn !== null && armBtn.rect !== null && armBtn.rect.width > 0 && armBtn.rect.height > 0;
    let armClickable = armBtn !== null && !armBtn.disabled && armBtn.opacity !== '0' && armBtn.cursor !== 'not-allowed';

    console.log(`Inspector visible: ${inspectorVisible ? 'PASS' : 'FAIL'}`);
    console.log(`ARM/DISARM button visible: ${armVisible ? 'PASS' : 'FAIL'}`);
    console.log(`ARM/DISARM button clickable: ${armClickable ? 'PASS' : 'FAIL'}`);

    // ── TEST F: EVERY inspector control is clickable (BUG 1/2 review) ──────
    // Run while inspector is STILL OPEN (before we click ARM or drag)
    console.log('\n=== TEST F: Every inspector control is clickable (production CSS) ===');
    const audit = await getInspectorControlAudit(page);
    const cssEvidence = await getProductionCssEvidence(page);
    console.log(`Production CSS evidence: ${JSON.stringify(cssEvidence)}`);

    let allControlsClickable = true;
    if (audit) {
      console.log(`Found ${audit.length} inspector control(s):`);
      for (const c of audit) {
        const clickable =
          c.pointerEvents === 'auto' &&
          c.visible &&
          c.hitAtCenter &&
          c.disabled !== true &&
          c.opacity !== '0' &&
          c.cursor !== 'not-allowed';
        console.log(`  [${c.index}] ${c.tag} "${c.text}" → pointerEvents=${c.pointerEvents} cursor=${c.cursor} disabled=${c.disabled} opacity=${c.opacity} visible=${c.visible} hitAtCentre=${c.hitAtCenter} ${clickable ? 'PASS' : 'FAIL'}`);
        if (!clickable) allControlsClickable = false;
      }
    } else {
      console.log('No inspector found — FAIL');
      allControlsClickable = false;
    }
    console.log(`All inspector controls clickable: ${allControlsClickable ? 'PASS' : 'FAIL'}`);

    // ── TEST G: Inspector background does NOT intercept chart ───────────────
    console.log('\n=== TEST G: Inspector background does NOT intercept chart ===');
    const backgroundPassthrough = await page.evaluate(() => {
      const inspector = document.querySelector('.kl-inspector');
      if (!inspector) return null;
      const cs = window.getComputedStyle(inspector);
      // Probe a point in the inspector's padding area (inside the box, not on a control)
      const rect = inspector.getBoundingClientRect();
      const probeX = rect.x + 2;
      const probeY = rect.y + rect.height / 2;
      const top = document.elementFromPoint(probeX, probeY);
      return {
        inspectorPointerEvents: cs.pointerEvents,
        elementAtBackgroundPoint: top ? top.tagName.toLowerCase() + '.' + (top.getAttribute('class') ?? '') : null,
        insideInspector: top ? top.closest('.kl-inspector') !== null : false,
      };
    });
    console.log(`Inspector root pointer-events: ${backgroundPassthrough?.inspectorPointerEvents}`);
    console.log(`Element at background probe point: ${backgroundPassthrough?.elementAtBackgroundPoint}`);
    console.log(`Background falls through to chart: ${backgroundPassthrough?.inspectorPointerEvents === 'none' && !backgroundPassthrough?.insideInspector ? 'PASS' : 'FAIL'}`);

    // NOW click ARM and verify it toggles to DISARM
    if (armBtn && !armBtn.disabled) {
      console.log('\n→ Clicking ARM button...');
      await page.mouse.move(armBtn.rect.x + armBtn.rect.width / 2, armBtn.rect.y + armBtn.rect.height / 2);
      await sleep(50);
      await page.mouse.down();
      await sleep(50);
      await page.mouse.up();
      await sleep(300);

      // Re-check ARM button now shows DISARM
      const armBtnAfter = await getArmButtonRect(page);
      console.log(`ARM button after click: ${armBtnAfter ? armBtnAfter.text : 'NOT FOUND'}`);
      const armToggled = armBtnAfter?.text === 'DISARM';
      console.log(`ARM → DISARM toggle: ${armToggled ? 'PASS' : 'FAIL'}`);
    } else {
      console.log('ARM button not clickable - skipping arm click');
    }

    // ── TEST C: Drag after arming (should still work) ──────────────────────
    console.log('\n=== TEST C: Drag same level after arming ===');
    levelId = 'kl-resistance';
    const yBeforeDrag = await getLevelLineY(page, levelId);
    const dragAfter = await dragLevel(page, levelId, 30);
    const yAfterDrag = await getLevelLineY(page, levelId);
    console.log(`Y before: ${yBeforeDrag} → after: ${yAfterDrag}`);
    const dragAfterArmingPassed = dragAfter.success && yAfterDrag && yBeforeDrag && Math.abs(yAfterDrag - yBeforeDrag) > 5;
    console.log(`Drag after arming: ${dragAfterArmingPassed ? 'PASS' : 'FAIL'}`);

    // ── TEST D: Inspector position vs chart (overlap check) ────────────────
    console.log('\n=== TEST D: Inspector position vs chart (overlap check) ===');
    const chartDims = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chart-container"]');
      return el ? el.getBoundingClientRect() : null;
    });
    console.log(`Chart rect: ${chartDims ? JSON.stringify({x: Math.round(chartDims.x), y: Math.round(chartDims.y), w: Math.round(chartDims.width), h: Math.round(chartDims.height)}) : 'null'}`);
    console.log(`Inspector at top: ${inspector ? Math.round(inspector.y) : 'N/A'}px, left: ${inspector ? Math.round(inspector.x) : 'N/A'}px, width: ${inspector ? Math.round(inspector.width) : 'N/A'}px, height: ${inspector ? Math.round(inspector.height) : 'N/A'}px`);

    // Check if inspector overlaps the top level's hitband
    const topBand = await getLevelBandRect(page, 'kl-top');
    if (inspector && topBand) {
      const overlap = !(
        inspector.x + inspector.width < topBand.x ||
        topBand.x + topBand.width < inspector.x ||
        inspector.y + inspector.height < topBand.y ||
        topBand.y + topBand.height < inspector.y
      );
      console.log(`Inspector overlaps kl-top hitband: ${overlap ? 'YES (BUG 1 trigger)' : 'NO'}`);
      console.log(`  Inspector: y=${Math.round(inspector.y)}-${Math.round(inspector.y + inspector.height)}`);
      console.log(`  kl-top band: y=${Math.round(topBand.y)}-${Math.round(topBand.y + topBand.height)}`);
    }

    // ── TEST E: Cross-timeframe drag (1m, 10m, Daily) ──────────────────────
    console.log('\n=== TEST E: Cross-timeframe drag ===');
    const timeframes = ['1m', '10m', 'D'];
    for (const tf of timeframes) {
      await clickTimeframe(page, tf);
      const yBefore = await getLevelLineY(page, 'kl-resistance');
      const band = await getLevelBandRect(page, 'kl-resistance');
      if (band && yBefore !== null && yBefore > 0 && yBefore < (chartDims?.height ?? 800)) {
        const result = await dragLevel(page, 'kl-resistance', 25);
        const yAfter = await getLevelLineY(page, 'kl-resistance');
        console.log(`${tf.toUpperCase()}: before=${Math.round(yBefore || 0)} after=${Math.round(yAfter || 0)} ${yAfter && Math.abs(yAfter - yBefore) > 5 ? 'PASS' : 'FAIL/SKIP'}`);
      } else {
        console.log(`${tf.toUpperCase()}: level off-screen (Y=${yBefore}), skipped`);
      }
    }

    // ── SUMMARY ────────────────────────────────────────────────────────────
    console.log('\n=== SUMMARY ===');
    const overall = allDragsPassed && topDragsPassed && inspectorVisible && armVisible && armClickable && dragAfterArmingPassed && allControlsClickable;
    console.log(`Mid-chart 5-drags: ${allDragsPassed ? 'PASS' : 'FAIL'}`);
    console.log(`Top-level 5-drags (under inspector): ${topDragsPassed ? 'PASS' : 'FAIL (BUG 1 reproduced)'}`);
    console.log(`Inspector visible: ${inspectorVisible ? 'PASS' : 'FAIL'}`);
    console.log(`ARM button visible: ${armVisible ? 'PASS' : 'FAIL'}`);
    console.log(`ARM button clickable: ${armClickable ? 'PASS' : 'FAIL'}`);
    console.log(`Drag after arm: ${dragAfterArmingPassed ? 'PASS' : 'FAIL'}`);
    console.log(`All inspector controls clickable: ${allControlsClickable ? 'PASS' : 'FAIL'}`);
    console.log(`Inspector background passthrough: ${backgroundPassthrough?.inspectorPointerEvents === 'none' && !backgroundPassthrough?.insideInspector ? 'PASS' : 'FAIL'}`);
    console.log(`Overall: ${overall ? 'ALL PASS' : 'FAILURES DETECTED'}`);

    await browser.close();

    if (!overall) {
      process.exit(1);
    }
  } finally {
    vite.kill();
  }
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});