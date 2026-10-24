/**
 * NATIVE FAILURE REPRO â€” evidence-first diagnostic run.
 *
 * Drives interaction-test/native.html, which mirrors the real application far
 * more closely than the original harness (real TfChartPane, three charts in the
 * real ratio, real KeyLevelStore, live 1s ticks, short-panel mode).
 *
 * This run collects EVIDENCE about where each key level renders, whether it is
 * hit-testable, whether the inspector is clipped, and whether a delete click
 * reaches the store. It deliberately prints before/after state rather than
 * asserting, so root causes can be pinned to code before any fix is applied.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 1924;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function log(...a) { console.log(...a); }

async function waitForServer(url, maxAttempts = 50) {
  for (let i = 0; i < maxAttempts; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* retry */ }
    await sleep(500);
  }
  throw new Error(`server never came up at ${url}`);
}

/** Per-chart geometry + level inventory (absolute truth from the DOM). */
/** Click a harness control WITHOUT moving the mouse (keeps an in-flight drag alive). */
async function tickHarness(page, testid) {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return { ok: false };
    el.click();
    return { ok: true };
  }, testid);
}

async function actionLog(page) {
  return page.evaluate(() => {
    const w = window;
    return (w.__nativeLog ?? []).join(' | ');
  });
}

async function chartState(page) {
  return page.evaluate(() => {
    const row = document.querySelector('[data-testid="chart-row"]');
    const panels = row ? [...row.querySelectorAll('.dvp-panel')] : [];
    return panels.map((panel) => {
      const pr = panel.getBoundingClientRect();
      const wrap = panel.querySelector('.chart-svg-wrap');
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      const levels = [...panel.querySelectorAll('[data-level-id]')].map((g) => {
        const r = g.getBoundingClientRect();
        const line = g.querySelector('.kl-hitline');
        const band = g.querySelector('.kl-hitband');
        const y1 = line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null;
        const bandY = band ? parseFloat(band.getAttribute('y') ?? 'NaN') : null;
        const cy = r.top + r.height / 2;
        const cx = r.left + r.width / 2;
        // Does the browser think this point belongs to the chart (not an overlay)?
        const topAtCentre = document.elementFromPoint(cx, cy);
        const cls = topAtCentre && topAtCentre.getAttribute ? topAtCentre.getAttribute('class') : null;
        return {
          id: g.getAttribute('data-level-id'),
          price: g.getAttribute('data-level-price'),
          lineY: y1,
          bandY,
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          centre: { x: Math.round(cx), y: Math.round(cy) },
          elementAtCentre: topAtCentre
            ? `${topAtCentre.tagName.toLowerCase()}${cls ? '.' + cls.split(' ')[0] : ''}`
            : null,
          insideChart: topAtCentre ? !!(topAtCentre.closest && topAtCentre.closest('.chart-svg-wrap')) : false,
        };
      });
      const inspector = panel.querySelector('.kl-inspector');
      const ir = inspector ? inspector.getBoundingClientRect() : null;
      return {
        title: panel.querySelector('.kl-inspector') ? 'HAS INSPECTOR' : null,
        panel: { x: Math.round(pr.x), y: Math.round(pr.y), w: Math.round(pr.width), h: Math.round(pr.height) },
        wrap: wr ? { x: Math.round(wr.x), y: Math.round(wr.y), w: Math.round(wr.width), h: Math.round(wr.height) } : null,
        wrapOverflow: wrap ? getComputedStyle(wrap).overflow : null,
        inspector: ir
          ? {
              x: Math.round(ir.x), y: Math.round(ir.y), w: Math.round(ir.width), h: Math.round(ir.height),
              bottom: Math.round(ir.bottom),
              clippedByWrap: wr ? ir.bottom > wr.bottom + 0.5 : null,
            }
          : null,
        levels,
        stateOverlay: panel.querySelector('.chart-state')?.textContent?.trim() ?? null,
      };
    });
  });
}

/** Where does every inspector control sit, and is it inside the visible wrap? */
async function inspectorControlGeometry(page, panelIndex) {
  return page.evaluate((idx) => {
    const panels = [...document.querySelectorAll('[data-testid="chart-row"] .dvp-panel')];
    const panel = panels[idx];
    if (!panel) return null;
    const wrap = panel.querySelector('.chart-svg-wrap');
    const wr = wrap ? wrap.getBoundingClientRect() : null;
    const out = [];
    const inspector = panel.querySelector('.kl-inspector');
    if (!inspector) return { present: false };
    const controls = inspector.querySelectorAll('button, input');
    controls.forEach((el) => {
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      const reachable = wr ? (r.top >= wr.top - 1 && r.bottom <= wr.bottom + 1 && r.left >= wr.left - 1 && r.right <= wr.right + 1) : null;
      out.push({
        text: (el.textContent?.trim() || el.getAttribute('placeholder') || '').slice(0, 20),
        tag: el.tagName.toLowerCase(),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        bottom: Math.round(r.bottom),
        disabled: 'disabled' in el ? el.disabled : null,
        opacity: getComputedStyle(el).opacity,
        insideWrap: reachable,
        elementAtCentre: top ? `${top.tagName.toLowerCase()}` : null,
        hitIsControl: top ? !!top.closest('.kl-inspector') : false,
      });
    });
    const ir = inspector.getBoundingClientRect();
    return {
      present: true,
      inspector: { x: Math.round(ir.x), y: Math.round(ir.y), w: Math.round(ir.width), h: Math.round(ir.height), bottom: Math.round(ir.bottom) },
      wrapBottom: wr ? Math.round(wr.bottom) : null,
      inspectorBottomVsWrap: wr ? Math.round(ir.bottom - wr.bottom) : null,
      controls: out,
    };
  }, panelIndex);
}

async function storeEvidence(page) {
  return (await page.evaluate(() => document.querySelector('[data-testid="store-evidence"]')?.textContent?.trim() ?? ''));
}

async function levelY(page, chartTestId, levelId) {
  return page.evaluate(
    ({ cid, lid }) => {
      const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
      const g = panel?.querySelector(`[data-level-id="${lid}"]`);
      if (!g) return null;
      const line = g.querySelector('.kl-hitline');
      return line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null;
    },
    { cid: chartTestId, lid: levelId }
  );
}

async function dragInPanel(page, chartTestId, levelId, dy, xFrac = 0.5, steps = 5) {
  const { x, y, w } = await page.evaluate(
    ({ cid, lid }) => {
      const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
      const g = panel?.querySelector(`[data-level-id="${lid}"]`);
      if (!g) return null;
      const r = g.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    },
    { cid: chartTestId, lid: levelId }
  );
  if (!x && x !== 0) return { ok: false, reason: 'level not found' };
  const cx = x + w * xFrac;
  const cy = y + 6;
  await page.mouse.move(cx, cy);
  await sleep(60);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.move(cx, cy + dy, { steps });
  await sleep(120);
  await page.mouse.up();
  await sleep(200);
  return { ok: true, cx, cy };
}

async function clickLevelInPanel(page, chartTestId, levelId, xFrac = 0.5) {
  const geo = await page.evaluate(
    ({ cid, lid }) => {
      const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
      const g = panel?.querySelector(`[data-level-id="${lid}"]`);
      if (!g) return null;
      const r = g.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    },
    { cid: chartTestId, lid: levelId }
  );
  if (!geo) return { ok: false, reason: 'level not found' };
  const cx = geo.x + geo.w * xFrac;
  const cy = geo.y + geo.h / 2;
  await page.mouse.move(cx, cy);
  await sleep(60);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
  await sleep(200);
  return { ok: true, cx, cy };
}

async function clickButtonByText(page, panelTestId, text) {
  const found = await page.evaluate(
    ({ pid, t }) => {
      const panel = document.querySelector(`[data-testid="${pid}"]`)?.querySelector('.dvp-panel');
      const btns = panel ? [...panel.querySelectorAll('button')] : [];
      for (const b of btns) {
        if (b.textContent?.trim().toUpperCase() === t.toUpperCase()) {
          b.scrollIntoView({ block: 'nearest' });
          const r = b.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: b.disabled, found: true };
        }
      }
      return { found: false };
    },
    { pid: panelTestId, t: text }
  );
  if (!found.found) return { ok: false, reason: `button "${text}" not found in ${panelTestId}` };
  if (found.disabled) return { ok: false, reason: `button "${text}" is disabled` };
  await page.mouse.move(found.x, found.y);
  await sleep(50);
  await page.mouse.down();
  await sleep(50);
  await page.mouse.up();
  await sleep(250);
  return { ok: true, at: { x: found.x, y: found.y } };
}

async function run() {
  log('starting vite...');
  const vite = spawn('npx', ['vite', '--config', 'interaction-test/vite.config.ts', '--port', String(PORT)], {
    cwd: process.cwd(), stdio: 'pipe', shell: true,
  });
  vite.stdout.on('data', (d) => { const s = String(d); if (/error|Error/.test(s)) process.stdout.write(`[vite] ${s}`); });
  vite.stderr.on('data', (d) => process.stderr.write(`[vite-err] ${String(d)}`));

  try {
    await waitForServer(BASE_URL);
    log('vite ready');

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1600, height: 950 } });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') log(`[browser-error] ${m.text()}`); });

    await page.goto(`${BASE_URL}/native.html`, { waitUntil: 'commit', timeout: 60000 });
    await sleep(5000);

    // â•â• EVIDENCE 1: where does every level render on each chart? â•â•â•â•â•â•â•â•â•â•
    log('\n=========== EVIDENCE 1: level geometry across the three charts ===========');
    const s1 = await chartState(page);
    for (const [i, c] of s1.entries()) {
      const label = ['DAILY', '10 MINUTE', '1 MINUTE'][i];
      log(`\n--- ${label} (panel ${JSON.stringify(c.panel)}, wrap ${JSON.stringify(c.wrap)}, overflow=${c.wrapOverflow}) ---`);
      if (c.stateOverlay) log(`  STATE OVERLAY: "${c.stateOverlay}"`);
      log(`  inspector: ${c.inspector ? JSON.stringify(c.inspector) : 'none'}`);
      for (const l of c.levels) {
        log(`  level ${l.id} price=${l.price} lineY=${l.lineY} bandY=${l.bandY} rect=${JSON.stringify(l.rect)}`);
        log(`     centre=(${l.centre.x},${l.centre.y}) elementAtCentre=${l.elementAtCentre} insideChart=${l.insideChart}`);
      }
    }
    log(`\nSTORE: ${await storeEvidence(page)}`);

    // â•â• EVIDENCE 2: 1-MINUTE drag, with a live tick during the drag â•â•â•â•â•â•â•â•
    log('\n=========== EVIDENCE 2: 1m drag WITH a live tick mid-drag ===========');
    log(`1m live: ${await page.evaluate(() => document.querySelector('[data-testid="toggle-live"]')?.textContent)}`);
    const levelId1 = 'kl-' + ((await storeEvidence(page)).match(/^store levels for \w+: ([^@]+)/) ?? [])[1];
    const firstLevelId = await page.evaluate(() => {
      const g = document.querySelector('[data-testid="chart-1m"]')?.querySelector('.dvp-panel')?.querySelector('[data-level-id]');
      return g?.getAttribute('data-level-id') ?? null;
    });
    log(`target level id = ${firstLevelId}`);

    log('\n-- 2a: 1m drag, no tick (baseline) --');
    let y0 = await levelY(page, 'chart-1m', firstLevelId);
    const r1 = await dragInPanel(page, 'chart-1m', firstLevelId, 40);
    const y1 = await levelY(page, 'chart-1m', firstLevelId);
    log(`   drag ok=${r1.ok} at=${JSON.stringify(r1)} y ${y0} -> ${y1} ${Math.abs(y1 - y0) > 5 ? 'MOVED' : 'DID NOT MOVE'}`);
    log(`   store: ${await storeEvidence(page)}`);

    log('\n-- 2b: 1m drag with ticks FIRED during the drag (the real 1s tick) --');
    y0 = await levelY(page, 'chart-1m', firstLevelId);
    const geo = await page.evaluate((cid) => {
      const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
      const g = panel?.querySelector('[data-level-id]');
      const r = g.getBoundingClientRect();
      return { x: r.x, w: r.width, y: r.y + r.height / 2 };
    }, 'chart-1m');
    const cx = geo.x + geo.w * 0.5;
    await page.mouse.move(cx, geo.y);
    await sleep(60);
    await page.mouse.down();
    await sleep(60);
    await page.mouse.move(cx, geo.y + 20, { steps: 3 });
    await sleep(60);
    // THE REAL TRIGGER: new bars identity on the 1m chart.
    // NOTE: a mouse-driven page.click would MOVE THE MOUSE to the control and end
    // the gesture, so the control is clicked programmatically instead.
    await tickHarness(page, 'tick');
    await sleep(150);
    log(`   overlay visibility after tick: ${await page.evaluate(() => {
      const g = document.querySelector('.kl-drag-overlay-band')?.closest('g');
      return g ? g.style.visibility : 'null';
    })}`);
    const yDuring = await levelY(page, 'chart-1m', firstLevelId);
    await page.mouse.move(cx, geo.y + 45, { steps: 3 });
    await sleep(120);
    await page.mouse.up();
    await sleep(250);
    const yAfter = await levelY(page, 'chart-1m', firstLevelId);
    log(`   y start=${y0} duringTick=${yDuring} after=${yAfter}`);
    log(`   ACTION LOG: ${await actionLog(page)}`);
    log(`   store: ${await storeEvidence(page)}`);
    log(`   overlay visibility after release: ${await page.evaluate(() => {
      const g = document.querySelector('.kl-drag-overlay-band')?.closest('g');
      return g ? g.style.visibility : 'null';
    })}`);

    // â•â• EVIDENCE 3: DAILY delete â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
    log('\n=========== EVIDENCE 3: DAILY delete ===========');
    await tickHarness(page, 'toggle-short').catch(() => {});
    await sleep(400);
    log(`panel mode: ${await page.evaluate(() => document.querySelector('[data-testid="toggle-short"]')?.textContent)}`);
    const dailyLevels = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-daily"]')?.querySelector('.dvp-panel');
      return [...(panel?.querySelectorAll('[data-level-id]') ?? [])].map((g) => ({
        id: g.getAttribute('data-level-id'),
        r: ((rr) => ({ x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) }))(g.getBoundingClientRect()),
      }));
    });
    log(`DAILY levels rendered: ${JSON.stringify(dailyLevels)}`);

    const dLevelId = dailyLevels[0]?.id;
    if (dLevelId) {
      const before = await storeEvidence(page);
      log(`\n-- click level ${dLevelId} on DAILY --`);
      const cl = await clickLevelInPanel(page, 'chart-daily', dLevelId);
      log(`   click ok=${cl.ok} at=${JSON.stringify(cl.at)}`);
      await sleep(500);
      const st = await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent?.trim());
      log(`   state: ${st}`);
      const geo3 = await inspectorControlGeometry(page, 0);
      log(`   inspector geometry: ${JSON.stringify(geo3)}`);
      if (geo3?.present) {
        for (const c of geo3.controls) {
          log(`   control "${c.text}" rect=${JSON.stringify(c.rect)} bottom=${c.bottom} disabled=${c.disabled} opacity=${c.opacity} insideWrap=${c.insideWrap} hitIsControl=${c.hitIsControl}`);
        }
      }
      log('\n-- attempt DELETE on DAILY --');
      const del = await clickButtonByText(page, 'chart-daily', 'DELETE');
      log(`   DELETE click: ${JSON.stringify(del)}`);
      await sleep(500);
      log(`   ACTION LOG: ${await actionLog(page)}`);
      log(`   state after: ${await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent?.trim())}`);
      log(`   store before: ${before}`);
      log(`   store after : ${await storeEvidence(page)}`);
    }

    // â•â• EVIDENCE 4: roomy panel, DAILY delete again â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
    log('\n=========== EVIDENCE 4: DAILY delete with ROOMY panel ===========');
    await tickHarness(page, 'toggle-short');
    await sleep(400);
    log(`panel mode: ${await page.evaluate(() => document.querySelector('[data-testid="toggle-short"]')?.textContent)}`);
    const dl = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-daily"]')?.querySelector('.dvp-panel');
      const g = panel?.querySelector('[data-level-id]');
      return g?.getAttribute('data-level-id') ?? null;
    });
    if (dl) {
      await clickLevelInPanel(page, 'chart-daily', dl);
      await sleep(500);
      const geo4 = await inspectorControlGeometry(page, 0);
      log(`   inspector: ${JSON.stringify(geo4?.inspector ?? null)} wrapBottom=${geo4?.wrapBottom}`);
      if (geo4?.present) {
        for (const c of geo4.controls) {
          if (/DELETE|DISARM|ARM/i.test(c.text)) log(`   control "${c.text}" bottom=${c.bottom} insideWrap=${c.insideWrap} hitIsControl=${c.hitIsControl}`);
        }
      }
      const before4 = await storeEvidence(page);
      const del4 = await clickButtonByText(page, 'chart-daily', 'DELETE');
      log(`   DELETE click: ${JSON.stringify(del4)}`);
      await sleep(400);
      log(`   ACTION LOG: ${await actionLog(page)}`);
      log(`   store before: ${before4}`);
      log(`   store after : ${await storeEvidence(page)}`);
    }

    // â•â• EVIDENCE 5: DAILY candle live update â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
    log('\n=========== EVIDENCE 5: DAILY candle updates ===========');    const dailyCandleY = () => page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-daily"]')?.querySelector('.dvp-panel');
      // The last candle body rect: find the candle group rects.
      const bodies = [...(panel?.querySelectorAll('rect') ?? [])].filter((r) => {
        const f = r.getAttribute('fill') ?? '';
        return !f.includes('rgba(0, 0, 0') && r.getAttribute('width') !== null && parseFloat(r.getAttribute('width')) > 1 && parseFloat(r.getAttribute('height')) > 0;
      });
      return bodies.slice(-3).map((b) => ({
        y: Math.round(parseFloat(b.getAttribute('y') ?? '0')),
        h: Math.round(parseFloat(b.getAttribute('height') ?? '0')),
        w: Math.round(parseFloat(b.getAttribute('width') ?? '0')),
      }));
    });
    log(`   daily candles before: ${JSON.stringify(await dailyCandleY())}`);
    await tickHarness(page, 'daily-tick');
    await sleep(600);
    log(`   daily candles after TICK DAILY: ${JSON.stringify(await dailyCandleY())}`);

    log('\n=========== EVIDENCE 6: short panel, 1m drag under inspector â•=========');
    await tickHarness(page, 'toggle-short');
    await sleep(400);
    const s6 = await chartState(page);
    log(`   1m panel: ${JSON.stringify(s6[2]?.panel)} wrap=${JSON.stringify(s6[2]?.wrap)}`);
    log(`   1m levels: ${JSON.stringify(s6[2]?.levels.map((l) => ({ id: l.id, lineY: l.lineY, centre: l.centre, el: l.elementAtCentre, inside: l.insideChart })))}`);
    if (s6[2]?.inspector) log(`   1m inspector: ${JSON.stringify(s6[2].inspector)}`);

    await browser.close();
  } finally {
    vite.kill();
  }
}

run().catch((e) => { console.error('DIAG RUN FAILED', e); process.exit(1); });
