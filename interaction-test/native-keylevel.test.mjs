/**
 * NATIVE-MIRROR REGRESSION SUITE — key levels across the real three-chart layout.
 *
 * Drives interaction-test/native.html, which mounts the REAL `TfChartPane` (not a
 * bare CandleChart) in the real DAILY : 10m : 1m = 1 : 1.3 : 1.7 ratio, with a
 * real `KeyLevelStore` wired through the same `levelActions` shape the workspace
 * uses, workspace-level selection, a short-panel mode and a live 1-minute tick.
 *
 * Covers the defects found in native testing of 0.1.18:
 *   - deleting a key level was impossible (pointer capture stole the button's click)
 *   - the inspector's ARM/DISARM + DELETE row was clipped on a short panel
 *   - five consecutive drags of the SAME level
 *   - dragging across a live provider tick (the 1m re-render)
 *   - cross-timeframe drag, symbol remount, arm/disarm
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 1925;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}

async function waitForServer(url, attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* retry */ }
    await sleep(500);
  }
  throw new Error(`server never came up at ${url}`);
}

/** Click a harness control WITHOUT moving the mouse (a mouse click would end an in-flight drag). */
async function control(page, testid) {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return { ok: false };
    el.click();
    return { ok: true };
  }, testid);
}

function panelOf(page, chartTestId) {
  return (levelSelector = '[data-level-id]') =>
    page.evaluate(
      ({ cid, sel }) => {
        const outer = document.querySelector(`[data-testid="${cid}"]`);
        const panel = outer ? outer.querySelector('.dvp-panel') : null;
        const g = panel ? panel.querySelector(sel) : null;
        return g ? g.getAttribute('data-level-id') : null;
      },
      { cid: chartTestId, sel: levelSelector }
    );
}

async function levelLineY(page, chartTestId, levelId) {
  return page.evaluate(
    ({ cid, lid }) => {
      const outer = document.querySelector(`[data-testid="${cid}"]`);
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      const g = panel ? panel.querySelector(`[data-level-id="${lid}"]`) : null;
      const line = g ? g.querySelector('.kl-hitline') : null;
      return line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null;
    },
    { cid: chartTestId, lid: levelId }
  );
}

/** The level's own hit band, in viewport coordinates, or null when absent. */
async function levelBand(page, chartTestId, levelId) {
  return page.evaluate(
    ({ cid, lid }) => {
      const outer = document.querySelector(`[data-testid="${cid}"]`);
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      const g = panel ? panel.querySelector(`[data-level-id="${lid}"]`) : null;
      if (!g) return null;
      const b = g.querySelector('.kl-hitband');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    },
    { cid: chartTestId, lid: levelId }
  );
}

/** Is the point hit-testable to the chart (not to an overlay)? */
async function hitOwnerAt(page, chartTestId, levelId, xFrac = 0.5) {
  return page.evaluate(
    ({ cid, lid, f }) => {
      const outer = document.querySelector(`[data-testid="${cid}"]`);
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      const g = panel ? panel.querySelector(`[data-level-id="${lid}"]`) : null;
      if (!g) return { found: false };
      const r = g.getBoundingClientRect();
      const cx = r.x + r.width * f;
      const cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return {
        found: true,
        x: cx,
        y: cy,
        tag: top ? top.tagName.toLowerCase() : null,
        cls: top && top.getAttribute ? top.getAttribute('class') : null,
        inInspector: top ? !!top.closest('.kl-inspector') : false,
      };
    },
    { cid: chartTestId, lid: levelId, f: xFrac }
  );
}

async function dragLevel(page, chartTestId, levelId, dy, xFrac = 0.5) {
  const b = await levelBand(page, chartTestId, levelId);
  if (!b) return { ok: false, reason: 'band not found' };
  const cx = b.x + b.w * xFrac;
  const cy = b.y + b.h / 2;
  await page.mouse.move(cx, cy);
  await sleep(50);
  await page.mouse.down();
  await sleep(50);
  await page.mouse.move(cx, cy + dy, { steps: 4 });
  await sleep(80);
  await page.mouse.up();
  await sleep(220);
  return { ok: true, cx, cy };
}

async function clickLevel(page, chartTestId, levelId, xFrac = 0.5) {
  const b = await levelBand(page, chartTestId, levelId);
  if (!b) return { ok: false, reason: 'band not found' };
  const cx = b.x + b.w * xFrac;
  const cy = b.y + b.h / 2;
  await page.mouse.move(cx, cy);
  await sleep(50);
  await page.mouse.down();
  await sleep(50);
  await page.mouse.up();
  await sleep(220);
  return { ok: true, cx, cy };
}

/** Find a button by label inside one chart panel and click it at its centre. */
async function clickPanelButton(page, chartTestId, label) {
  const target = await page.evaluate(
    ({ cid, t }) => {
      const outer = document.querySelector(`[data-testid="${cid}"]`);
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      if (!panel) return { found: false, reason: 'panel missing' };
      const btns = [...panel.querySelectorAll('button')];
      const b = btns.find((x) => (x.textContent ?? '').trim().toUpperCase() === t.toUpperCase());
      if (!b) return { found: false, reason: `no "${t}" button`, available: btns.map((x) => (x.textContent ?? '').trim()).join(',') };
      b.scrollIntoView({ block: 'nearest' });
      const r = b.getBoundingClientRect();
      return { found: true, disabled: b.disabled, x: r.x + r.width / 2, y: r.y + r.height / 2 };
    },
    { cid: chartTestId, t: label }
  );
  if (!target.found) return target;
  if (target.disabled) return { found: true, disabled: true, clicked: false };
  await page.mouse.move(target.x, target.y);
  await sleep(40);
  await page.mouse.down();
  await sleep(40);
  await page.mouse.up();
  await sleep(250);
  return { found: true, disabled: false, clicked: true };
}

async function storeLevels(page) {
  const text = await page.evaluate(() => document.querySelector('[data-testid="store-evidence"]')?.textContent ?? '');
  const head = text.split('updatePrice')[0].split('remove')[0].trim();
  const ids = [...head.matchAll(/([0-9a-f-]{8,})@([\d.]+)/g)].map((m) => ({ id: m[1], price: parseFloat(m[2]) }));
  return { head, ids };
}

/** The store snapshot line for ONE level id (e.g. `abc...@449.25·SETUP[...]·ARMED`), or null. */
async function levelEntryFor(page, levelId) {
  const text = await page.evaluate(() => document.querySelector('[data-testid="store-evidence"]')?.textContent ?? '');
  const head = text.split('updatePrice')[0].trim();
  const parts = head.split(',').map((s) => s.trim()).filter((s) => s.includes('@'));
  const entry = parts.find((s) => s.includes(levelId + '@'));
  return { entry, ids: parts.map((p) => p.split('@')[0]) };
}

async function actionLog(page) {
  return page.evaluate(() => {
    const w = window;
    return (w.__nativeLog ?? []).join(' | ');
  });
}

/** Turn diagnostics on (or off). */
async function setDiag(page, on) {
  return page.evaluate((v) => {
    const el = document.querySelector('[data-testid="toggle-diag"]');
    const isOn = /ON/.test(el?.textContent ?? '');
    if (isOn !== v) el?.click();
    return true;
  }, on);
}

/** Read the bounded event log the chart recorded. */
async function diagLog(page) {
  await page.evaluate(() => document.querySelector('[data-testid="diag-read"]')?.click());
  await sleep(200);
  return page.evaluate(() => document.querySelector('[data-testid="diag-log"]')?.textContent ?? '');
}

async function diagMeta(page) {
  return page.evaluate(() => document.querySelector('[data-testid="diag-meta"]')?.textContent ?? '');
}

async function selection(page) {
  const t = await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? '');
  return { sel: (t.match(/sel=(\S+)/) ?? [])[1] ?? '-', owner: (t.match(/owner=(\S+)/) ?? [])[1] ?? '-' };
}

/** The last rendered PRICE-candle body rect (fill is one of the two series colours). */
async function lastCandleBody(page, chartTestId) {
  return page.evaluate(
    (cid) => {
      const outer = document.querySelector(`[data-testid="${cid}"]`);
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      if (!panel) return null;
      const bodies = [...panel.querySelectorAll('rect')].filter((r) => {
        const f = r.getAttribute('fill') ?? '';
        return f === '#22C55E' || f === '#EF4444';
      });
      // The price pane draws last-to-first in DOM order? Take the greatest x, which is the
      // newest candle in every chart (x grows with time).
      let best = null;
      for (const r of bodies) {
        const x = parseFloat(r.getAttribute('x') ?? 'NaN');
        if (Number.isFinite(x) && (!best || x > best.x)) best = { x, el: r };
      }
      if (!best) return null;
      return {
        x: best.x,
        y: Math.round(parseFloat(best.el.getAttribute('y') ?? 'NaN')),
        h: Math.round(parseFloat(best.el.getAttribute('height') ?? 'NaN')),
        w: Math.round(parseFloat(best.el.getAttribute('width') ?? 'NaN')),
        fill: best.el.getAttribute('fill'),
      };
    },
    chartTestId
  );
}

async function run() {
  console.log('starting vite...');
  const vite = spawn('npx', ['vite', '--config', 'interaction-test/vite.config.ts', '--port', String(PORT)], {
    cwd: process.cwd(), stdio: 'pipe', shell: true,
  });
  vite.stdout.on('data', (d) => { const s = String(d); if (/error|Error/i.test(s)) process.stdout.write(`[vite] ${s}`); });
  vite.stderr.on('data', (d) => process.stderr.write(`[vite-err] ${String(d)}`));

  let browser;
  try {
    await waitForServer(BASE_URL);
    browser = await chromium.launch({ headless: true });
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.log(`  [browser-error] ${m.text()}`); });
    await page.goto(`${BASE_URL}/native.html`, { waitUntil: 'commit', timeout: 60000 });
    await sleep(5000);

    const firstPanelLevel = panelOf(page, 'chart-1m');
    const levelId = await firstPanelLevel();
    console.log(`\n== Setup: seeded level id = ${levelId} ==`);

    // ═══ 1. DAILY delete (pointer-capture regression) ═══════════════════════
    console.log('\n=== TEST 1: delete a key level on the DAILY chart ===');
    const before = await storeLevels(page);
    check('store seeded with 2 levels', before.ids.length === 2, JSON.stringify(before.ids.map((l) => l.price)));
    await clickLevel(page, 'chart-daily', levelId);
    await sleep(400);
    const sel1 = await selection(page);
    check('click selects the level on DAILY', sel1.sel === levelId, `sel=${sel1.sel} owner=${sel1.owner}`);
    check('owner is the DAILY chart', sel1.owner === 'DAILY', sel1.owner);

    const del = await clickPanelButton(page, 'chart-daily', 'DELETE');
    check('DELETE button present and enabled', del.found && !del.disabled, JSON.stringify(del));
    await sleep(400);
    const log1 = await actionLog(page);
    check('remove() reached the store', log1.includes(`remove(${levelId})`), log1.slice(-120));
    const after = await storeLevels(page);
    check('level removed from the store', after.ids.length === before.ids.length - 1, `${before.ids.length} -> ${after.ids.length}`);
    check('level line gone from the DOM', (await levelBand(page, 'chart-daily', levelId)) === null);
    const sel1b = await selection(page);
    check('selection cleared after delete', sel1b.sel === '-', `sel=${sel1b.sel}`);

    // ═══ 2. Delete does not resurrect after a remount (symbol switch) ═════════
    console.log('\n=== TEST 2: deletion survives a chart remount ===');
    await control(page, 'switch-symbol');
    await sleep(600);
    await control(page, 'switch-symbol');
    await sleep(600);
    const afterRemount = await storeLevels(page);
    check('level count still reduced after remount', afterRemount.ids.length === 1, JSON.stringify(afterRemount.ids));
    check('deleted level not recreated', afterRemount.ids.every((l) => l.id !== levelId));

    // ═══ 3. Five consecutive drags of the SAME level on 1m ═══════════════════
    console.log('\n=== TEST 3: 5 consecutive drags on the 1-minute chart ===');
    await control(page, 'reset-levels');
    await sleep(500);
    const id3 = await panelOf(page, 'chart-1m')();
    // Pick the level that is actually INSIDE the 1m plot: the chart's own
    // hit test ignores anything outside [CHART_TOP-2, CHART_TOP+plotH+2].
    const id3OnScreen = await page.evaluate(() => {
      const panels = [...document.querySelectorAll('[data-testid="chart-1m"]')][0]
        ?.querySelector('.dvp-panel');
      const ids = [...(panels?.querySelectorAll('[data-level-id]') ?? [])];
      const wrap = panels?.querySelector('.chart-svg-wrap');
      if (!wrap) return null;
      const wr = wrap.getBoundingClientRect();
      for (const g of ids) {
        const r = g.getBoundingClientRect();
        if (r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
      }
      return null;
    });
    check('an on-screen level exists on 1m', id3OnScreen !== null, String(id3OnScreen));
    const dragId = id3OnScreen ?? id3;
    let last = await levelLineY(page, 'chart-1m', dragId);
    let allMoved = true;
    for (let i = 1; i <= 5; i++) {
      const r = await dragLevel(page, 'chart-1m', dragId, i % 2 === 1 ? 30 : -30);
      const y = await levelLineY(page, 'chart-1m', dragId);
      const moved = r.ok && y !== null && last !== null && Math.abs(y - last) > 5;
      if (!moved) allMoved = false;
      console.log(`    drag ${i}: ${last === null ? '?' : last.toFixed(1)} -> ${y === null ? '?' : y.toFixed(1)} ${moved ? '' : '(no move)'}`);
      last = y;
    }
    check('all five consecutive drags moved the level', allMoved);

    // ═══ 4. Drag across a live provider tick (the 1m re-render) ══════════════
    console.log('\n=== TEST 4: drag survives a live 1m tick ===');
    const y0 = await levelLineY(page, 'chart-1m', dragId);
    const b = await levelBand(page, 'chart-1m', dragId);
    let survived = false;
    if (b) {
      const cx = b.x + b.w * 0.5;
      const cy = b.y + b.h / 2;
      await page.mouse.move(cx, cy);
      await sleep(50);
      await page.mouse.down();
      await sleep(50);
      await page.mouse.move(cx, cy + 25, { steps: 4 });
      await sleep(60);
      // The real trigger: a NEW bars-array identity on the 1m pane. Clicked
      // programmatically so the mouse never leaves the gesture.
      await control(page, 'tick');
      await sleep(150);
      await page.mouse.move(cx, cy + 45, { steps: 4 });
      await sleep(80);
      await page.mouse.up();
      await sleep(250);
      const y1 = await levelLineY(page, 'chart-1m', dragId);
      survived = y0 !== null && y1 !== null && Math.abs(y1 - y0) > 10;
      check('drag continued and committed across the tick', survived, `${y0?.toFixed(1)} -> ${y1?.toFixed(1)}`);
      const stillThere = (await storeLevels(page)).ids.find((l) => l.id === dragId);
      check('level still exists after the tick drag', !!stillThere, JSON.stringify(stillThere));
    } else {
      check('drag survived a live tick', false, 'level band missing');
    }

    // ═══ 5. Click-to-select then ARM, then drag after arming ═════════════════
    console.log('\n=== TEST 5: ARM / DISARM then drag ===');
    await control(page, 'reset-levels');
    await sleep(500);
    const id5 = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-1m"]')?.querySelector('.dvp-panel');
      const wrap = panel?.querySelector('.chart-svg-wrap');
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      for (const g of panel?.querySelectorAll('[data-level-id]') ?? []) {
        const r = g.getBoundingClientRect();
        if (wr && r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
      }
      return null;
    });
    check('on-screen level for ARM test', id5 !== null, String(id5));
    if (id5) {
      await clickLevel(page, 'chart-1m', id5);
      await sleep(400);
      // A freshly seeded level is disarmed, so the inspector must show ARM,
      // never DISARM. That is the BUG 2 regression guard.
      const inspectorButtons = await page.evaluate((cid) => {
        const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
        const insp = panel?.querySelector('.kl-inspector');
        if (!insp) return null;
        return [...insp.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim());
      }, 'chart-1m');
      check('fresh level shows ARM, not DISARM', !!inspectorButtons && inspectorButtons.includes('ARM') && !inspectorButtons.includes('DISARM'), JSON.stringify(inspectorButtons));
      const armClick = await clickPanelButton(page, 'chart-1m', 'ARM');
      check('ARM button clickable', armClick.found && armClick.clicked, JSON.stringify(armClick));
      await sleep(300);
      check('ARM armed the level', (await storeLevels(page)).head.includes('ARMED'), (await storeLevels(page)).head.slice(0, 140));
      const back = await clickPanelButton(page, 'chart-1m', 'DISARM');
      check('DISARM button now shown and clickable', back.found && back.clicked, JSON.stringify(back));
      await sleep(300);
      check('DISARM cleared the flag', !(await storeLevels(page)).head.includes('ARMED'));
      // Drag after arming must still work, and must not flip the armed state.
      await clickPanelButton(page, 'chart-1m', 'ARM');
      await sleep(300);
      const y5 = await levelLineY(page, 'chart-1m', id5);
      const d5 = await dragLevel(page, 'chart-1m', id5, 35);
      const y6 = await levelLineY(page, 'chart-1m', id5);
      check('drag after arming moves the level', d5.ok && y5 !== null && y6 !== null && Math.abs(y6 - y5) > 5, `${y5?.toFixed(1)} -> ${y6?.toFixed(1)}`);
      check('arming survived the drag', (await storeLevels(page)).head.includes('ARMED'));
    }

    // ═══ 6. Short panel: inspector controls must remain reachable ════════════
    console.log('\n=== TEST 6: inspector controls reachable on a 120px panel ===');
    await control(page, 'reset-levels');
    await sleep(500);
    await control(page, 'toggle-short');
    await sleep(500);
    const id6 = await panelOf(page, 'chart-daily')();
    await clickLevel(page, 'chart-daily', id6 ?? '');
    await sleep(400);
    const geo = await page.evaluate(() => {
      const outer = document.querySelector('[data-testid="chart-daily"]');
      const panel = outer ? outer.querySelector('.dvp-panel') : null;
      const wrap = panel ? panel.querySelector('.chart-svg-wrap') : null;
      const insp = panel ? panel.querySelector('.kl-inspector') : null;
      if (!insp) return { present: false };
      const r = insp.getBoundingClientRect();
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      const cs = getComputedStyle(insp);
      const del = [...insp.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'DELETE');
      let delReach = null;
      if (del) {
        del.scrollIntoView({ block: 'nearest' });
        const dr = del.getBoundingClientRect();
        const cx = dr.x + dr.width / 2;
        const cy = dr.y + dr.height / 2;
        const top = document.elementFromPoint(cx, cy);
        delReach = { bottom: Math.round(dr.bottom), hitIsDelete: top === del, insideWrap: wr ? dr.bottom <= wr.bottom + 1 : null };
      }
      return {
        present: true,
        inspectorBottom: Math.round(r.bottom),
        wrapBottom: wr ? Math.round(wr.bottom) : null,
        inspectorHeight: Math.round(r.height),
        maxHeight: cs.maxHeight,
        overflowY: cs.overflowY,
        delReach,
      };
    });
    check('inspector present on the short panel', geo.present, JSON.stringify(geo));
    check('inspector is capped, not clipped away', geo.present && geo.overflowY === 'auto' && geo.wrapBottom !== null && geo.inspectorBottom <= geo.wrapBottom + 1, JSON.stringify(geo));
    check('DELETE still reachable after scroll', !!geo.delReach && geo.delReach.hitIsDelete, JSON.stringify(geo.delReach));

    // ═══ 7. Cross-timeframe drag ════════════════════════════════════════════
    console.log('\n=== TEST 7: drag on DAILY and 10 MINUTE ===');
    await control(page, 'reset-levels');
    await control(page, 'toggle-short');
    await sleep(600);
    for (const tf of ['chart-daily', 'chart-10m']) {
      const lt = await page.evaluate((cid) => {
        const panel = document.querySelector(`[data-testid="${cid}"]`)?.querySelector('.dvp-panel');
        const wrap = panel?.querySelector('.chart-svg-wrap');
        const wr = wrap ? wrap.getBoundingClientRect() : null;
        for (const g of panel?.querySelectorAll('[data-level-id]') ?? []) {
          const r = g.getBoundingClientRect();
          if (wr && r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
        }
        return null;
      }, tf);
      if (!lt) { check(`${tf} has an on-screen level`, false); continue; }
      const yb = await levelLineY(page, tf, lt);
      const hit = await hitOwnerAt(page, tf, lt, 0.5);
      check(`${tf} level is hit-testable`, hit.found && hit.cls === 'kl-hitband', JSON.stringify(hit));
      const r = await dragLevel(page, tf, lt, 28);
      const ya = await levelLineY(page, tf, lt);
      check(`${tf} drag moves the level`, r.ok && yb !== null && ya !== null && Math.abs(ya - yb) > 5, `${yb?.toFixed(1)} -> ${ya?.toFixed(1)}`);
    }

    // ═══ 8. DAILY candle reflects new live data ═════════════════════════════
    console.log('\n=== TEST 8: DAILY candle updates on new live data ===');
    const c0 = await lastCandleBody(page, 'chart-daily');
    await control(page, 'daily-tick');
    await sleep(900);
    const c1 = await lastCandleBody(page, 'chart-daily');
    check('daily candle repainted on new data', !!c0 && !!c1 && (c0.y !== c1.y || c0.h !== c1.h), `before=${JSON.stringify(c0)} after=${JSON.stringify(c1)}`);
    const state8 = await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? '');
    check('daily tick was applied', /dTick=[1-9]/.test(state8), state8);

    // ═══ 9. Diagnostics record the full gesture lifecycle (Phase 2) ═════════
    console.log('\n=== TEST 9: diagnostics capture the lifecycle ===');
    // Diagnostics must be OFF until explicitly switched on.
    let preMeta = await diagMeta(page);
    check('diagnostics off by default', /none/.test(preMeta) || /enabled=false/.test(preMeta), preMeta);
    await setDiag(page, true);
    await sleep(400);
    await setDiag(page, true);
    await sleep(400);

    const id9 = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-1m"]')?.querySelector('.dvp-panel');
      const wrap = panel?.querySelector('.chart-svg-wrap');
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      for (const g of panel?.querySelectorAll('[data-level-id]') ?? []) {
        const r = g.getBoundingClientRect();
        if (wr && r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
      }
      return null;
    });
    // Self-contained lifecycle: drag FIRST (the level must still exist), then
    // click-to-select, then delete. Deleting before the drag would leave nothing
    // to grab and would make drag-start/pointermove/commit unobservable.
    if (id9) {
      await dragLevel(page, 'chart-1m', id9, 28);
      await sleep(200);
      await clickLevel(page, 'chart-1m', id9);
      await sleep(300);
      await clickPanelButton(page, 'chart-1m', 'DELETE');
      await sleep(300);
    }
    const log9 = await diagLog(page);
    for (const kind of ['pointerdown', 'capture-acquired', 'drag-start', 'pointermove', 'drag-commit', 'pointerup', 'delete-click', 'select']) {
      check(`log records ${kind}`, log9.includes(`${kind}:`));
    }
    check('log records the selected level id on select', !!id9 && log9.includes(`select: level=${id9}`), log9.split('\n').find((l) => l.startsWith('select:')) ?? '');
    check('log records the delete result with the level id', !!id9 && log9.includes(`delete-click: level=${id9}`));
    const meta9 = await diagMeta(page);
    check('log is bounded and non-empty', /events=[1-9]/.test(meta9), meta9);
    check('mount bookkeeping present', /mounts=[1-9]/.test(meta9), meta9);

    // The log must be credential-free.
    const lower = log9.toLowerCase();
    const clean = !['apikey', 'api_key', 'secret', 'password', 'token'].some((s) => lower.includes(s));
    check('event log is credential-free', clean);

    // ═══ 10. Daily diagnostics distinguish data arrival from rendering ══════
    console.log('\n=== TEST 10: daily diagnostics distinguish data / render ===');
    await control(page, 'reset-levels');
    await sleep(400);
    const dailyBefore = await diagLog(page);
    await control(page, 'daily-tick');
    await sleep(900);
    const dailyAfter = await diagLog(page);
    const dailyLines = dailyAfter.split('\n').filter((l) => l.startsWith('daily-bar:'));
    const renderLines = dailyAfter.split('\n').filter((l) => l.startsWith('chart-render:'));
    const dailyDaily = dailyLines.filter((l) => l.startsWith('daily-bar: DAILY'));
    check('daily-bar events are recorded', dailyLines.length > 0, `${dailyLines.length} line(s)`);
    check('DAILY box has its own daily-bar event', dailyDaily.length > 0, dailyDaily.slice(-1)[0] ?? 'none');
    check('chart-render events are recorded too', renderLines.length > 0, `${renderLines.length} line(s)`);
    // The DAILY daily-bar line must show the tick (a changed lastClose), proving the
    // three failure modes are separable: no line at all, or a line with a stable close.
    const dailyDailyAfter = dailyAfter.split('\n').filter((l) => l.startsWith('daily-bar: DAILY'));
    check(
      'DAILY lastClose changes on new data',
      dailyBefore !== dailyAfter && dailyDailyAfter.length > 0,
      dailyDailyAfter.slice(-1)[0] ?? 'none'
    );

    // ═══ 11. H-LINE tool: one real click creates one level at that price ═══════
    console.log('\n=== TEST 11: H-LINE creates exactly one level per click ===');
    await control(page, 'toggle-short'); // back to roomy panels if TEST 6 left it short
    await control(page, 'reset-levels');
    await sleep(500);
    if (/hline=ON/.test(await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? ''))) {
      await control(page, 'toggle-hline');
      await sleep(200);
    }

    /** A point inside the chart's price plot (not the axis), in viewport coordinates. */
    const plotPoint = async (cid, fx, fy) =>
      page.evaluate(
        ({ c, x, y }) => {
          const panel = document.querySelector(`[data-testid="${c}"]`)?.querySelector('.dvp-panel');
          const wrap = panel ? panel.querySelector('.chart-svg-wrap') : null;
          if (!wrap) return null;
          const r = wrap.getBoundingClientRect();
          return { x: r.x + r.width * x, y: r.y + r.height * y };
        },
        { c: cid, x: fx, y: fy }
      );

    const clickPoint = async (p) => {
      await page.mouse.move(p.x, p.y);
      await sleep(40);
      await page.mouse.down();
      await sleep(40);
      await page.mouse.up();
      await sleep(300);
    };

    const levelsNow = async () => (await storeLevels(page)).ids;
    const before11 = await levelsNow();
    await control(page, 'toggle-hline');
    await sleep(250);
    check(
      'H-LINE control engages the tool',
      /hline=ON/.test(await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? ''))
    );

    const p1 = await plotPoint('chart-daily', 0.55, 0.30);
    check('DAILY plot point resolved', !!p1, JSON.stringify(p1));
    await clickPoint(p1);
    const afterClickA = await levelsNow();
    const stateA = await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? '');
    check('one H-LINE click created exactly ONE level', afterClickA.length === before11.length + 1, `${before11.length} -> ${afterClickA.length}`);
    const newA = afterClickA.find((l) => !before11.some((b) => b.id === l.id));
    check('the new level has a real identity and price', !!newA && Number.isFinite(newA.price) && newA.price > 0, JSON.stringify(newA));
    check('the new level is selected (inspector opened)', !!newA && stateA.includes(`sel=${newA.id}`), stateA);
    check('the tool left creation mode after one click', /hline=OFF/.test(stateA), stateA);
    const inspA = await page.evaluate(() => !!document.querySelector('.kl-inspector'));
    check('inspector is mounted for the new level', inspA);

    // A second click at a LOWER plot position must produce a LOWER price: this proves the
    // price comes from the clicked coordinate, not a default / stale / cached one.
    await control(page, 'reset-levels');
    await sleep(400);
    const before11b = await levelsNow();
    await control(page, 'toggle-hline');
    await sleep(200);
    const pHigh = await plotPoint('chart-daily', 0.55, 0.25);
    const pLow = await plotPoint('chart-daily', 0.55, 0.60);
    await clickPoint(pHigh);
    await control(page, 'toggle-hline');
    await sleep(200);
    await clickPoint(pLow);
    const after11b = await levelsNow();
    const created = after11b.filter((l) => !before11b.some((b) => b.id === l.id));
    check('two clicks created two levels', created.length === 2, JSON.stringify(created.map((l) => l.price)));
    if (created.length === 2) {
      const [hi, lo] = created.sort((a, b) => b.price - a.price);
      check('clicked Y drives the price (upper click = higher price)', hi.price > lo.price, `${hi.price} > ${lo.price}`);
      check('neither level sits at a seeded default (450/448)', ![450, 448].includes(hi.price) && ![450, 448].includes(lo.price), `${hi.price}, ${lo.price}`);
    }

    // A DRAG with the tool engaged must create nothing and must leave the tool engaged.
    await control(page, 'reset-levels');
    await sleep(400);
    const beforeDrag = await levelsNow();
    await control(page, 'toggle-hline');
    await sleep(200);
    const pDrag = await plotPoint('chart-10m', 0.55, 0.40);
    await page.mouse.move(pDrag.x, pDrag.y);
    await sleep(40);
    await page.mouse.down();
    await sleep(40);
    await page.mouse.move(pDrag.x, pDrag.y + 45, { steps: 5 });
    await sleep(80);
    await page.mouse.up();
    await sleep(300);
    const afterDrag = await levelsNow();
    check('H-LINE drag creates no level', afterDrag.length === beforeDrag.length, `${beforeDrag.length} -> ${afterDrag.length}`);
    check(
      'H-LINE drag leaves the tool engaged (nothing was created)',
      /hline=ON/.test(await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? ''))
    );
    await control(page, 'toggle-hline');
    await sleep(200);

    // ═══ 12. Inspector is operable with REAL mouse clicks (D2) ═══════════════
    console.log('\n=== TEST 12: inspector PRICE / STRATEGY / ARM by real mouse ===');
    await control(page, 'reset-levels');
    await sleep(500);
    const id12 = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-1m"]')?.querySelector('.dvp-panel');
      const wrap = panel?.querySelector('.chart-svg-wrap');
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      for (const g of panel?.querySelectorAll('[data-level-id]') ?? []) {
        const r = g.getBoundingClientRect();
        if (wr && r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
      }
      return null;
    });
    check('on-screen level for the inspector test', id12 !== null, String(id12));
    await clickLevel(page, 'chart-1m', id12 ?? '');
    await sleep(400);
    check('clicking the level opened its inspector', await page.evaluate(() => !!document.querySelector('.kl-inspector')));

    // PRICE: a real click must FOCUS the input (it used to unmount before focus).
    const priceBox = await page.evaluate(() => {
      const el = document.querySelector('.kl-inspector-price');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    check('PRICE input present', !!priceBox, JSON.stringify(priceBox));
    if (priceBox) {
      await page.mouse.move(priceBox.x, priceBox.y);
      await sleep(40);
      await page.mouse.down();
      await sleep(40);
      await page.mouse.up();
      await sleep(250);
      const focus = await page.evaluate(() => {
        const a = document.activeElement;
        return { cls: a ? a.getAttribute('class') : null, inspector: !!document.querySelector('.kl-inspector') };
      });
      check('a real click FOCUSES the PRICE input', focus.cls === 'kl-inspector-input kl-inspector-price', JSON.stringify(focus));
      check('the inspector survived the click', focus.inspector);
      await page.keyboard.press('Control+A');
      await page.keyboard.type('449.25');
      await page.keyboard.press('Enter');
      await sleep(350);
      const priceAfter = (await storeLevels(page)).ids.find((l) => l.id === id12);
      check('typed PRICE is committed exactly', priceAfter?.price === 449.25, JSON.stringify(priceAfter));
      check('inspector still open after the PRICE edit', await page.evaluate(() => !!document.querySelector('.kl-inspector')));
    }

    // STRATEGY: a real click must ADD the permission and keep the editor open.
    const floorClick = await clickPanelButton(page, 'chart-1m', 'FLOOR');
    check('FLOOR strategy button clickable', floorClick.found && floorClick.clicked, JSON.stringify(floorClick));
    await sleep(300);
    const stratEv = await levelEntryFor(page, id12);
    check('FLOOR click added FLOOR_BREAK permission to the SELECTED level', !!stratEv.entry && stratEv.entry.includes('FLOOR_BREAK'), stratEv.entry ?? '(no entry)');
    check('inspector still open after STRATEGY click', await page.evaluate(() => !!document.querySelector('.kl-inspector')));

    // ARM / DISARM by real mouse, with the inspector staying open.
    const arm12 = await clickPanelButton(page, 'chart-1m', 'ARM');
    check('ARM clickable by mouse', arm12.found && arm12.clicked, JSON.stringify(arm12));
    await sleep(300);
    const armedEv = await levelEntryFor(page, id12);
    check('ARM set armed=true on the level', !!armedEv.entry && armedEv.entry.includes('ARMED'), armedEv.entry ?? '(no entry)');
    check('inspector still open after ARM', await page.evaluate(() => !!document.querySelector('.kl-inspector')));
    const disarm12 = await clickPanelButton(page, 'chart-1m', 'DISARM');
    check('DISARM clickable by mouse', disarm12.found && disarm12.clicked, JSON.stringify(disarm12));
    await sleep(300);
    const disarmedEv = await levelEntryFor(page, id12);
    check('DISARM cleared the armed flag', !!disarmedEv.entry && !disarmedEv.entry.includes('ARMED'), disarmedEv.entry ?? '(no entry)');
    check('permission survived DISARM', !!disarmedEv.entry && disarmedEv.entry.includes('FLOOR_BREAK'), disarmedEv.entry ?? '(no entry)');

    // Regression guard: a click on GENUINE empty chart space must still deselect.
    const empty = await plotPoint('chart-daily', 0.5, 0.82);
    await clickPoint(empty);
    const state12 = await page.evaluate(() => document.querySelector('[data-testid="state"]')?.textContent ?? '');
    check('empty-chart click still clears the selection', /sel=-/.test(state12), state12);
    check('empty-chart click closes the inspector', !(await page.evaluate(() => !!document.querySelector('.kl-inspector'))));

    // A drag of the selected/armed level still works after using the inspector.
    const id12b = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="chart-1m"]')?.querySelector('.dvp-panel');
      const wrap = panel?.querySelector('.chart-svg-wrap');
      const wr = wrap ? wrap.getBoundingClientRect() : null;
      for (const g of panel?.querySelectorAll('[data-level-id]') ?? []) {
        const r = g.getBoundingClientRect();
        if (wr && r.top >= wr.top && r.bottom <= wr.bottom) return g.getAttribute('data-level-id');
      }
      return null;
    });
    if (id12b) {
      const yb = await levelLineY(page, 'chart-1m', id12b);
      const dragged = await dragLevel(page, 'chart-1m', id12b, 30);
      const ya = await levelLineY(page, 'chart-1m', id12b);
      check('level drag still works after inspector use', dragged.ok && yb !== null && ya !== null && Math.abs(ya - yb) > 5, `${yb?.toFixed(1)} -> ${ya?.toFixed(1)}`);
    }

    await browser.close();
    browser = null;
    console.log(`\n================ ${failures === 0 ? 'ALL TESTS PASSED' : failures + ' CHECK(S) FAILED'} ================`);
    if (failures > 0) process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    vite.kill();
  }
}

run().catch((e) => { console.error('SUITE FAILED', e); process.exit(1); });
