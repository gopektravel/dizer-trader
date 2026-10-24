/**
 * NATIVE decisive test — attached to the INSTALLED app over CDP.
 *
 * The level under test (SPY 765.70) renders far outside the 1-minute chart's
 * visible price range (lineY 2106 vs a 480px plot), so it cannot be hit at all.
 *
 * This script:
 *   1. moves the level INTO the 1-minute chart's visible range using the
 *      inspector's own PRICE field (proves store writes work at all),
 *   2. then attempts a real native drag at that level,
 *   3. repeats the drag five times on the SAME level,
 *   4. reads back drag.events if the diagnostics toggle can be reached.
 *
 * Input is dispatched as real PointerEvents on the element under the coordinate,
 * which is how WebView2 delivers a hardware mouse to the page.
 */
import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';

function log(...a) { console.log(...a); }
const sleep0 = (ms) => new Promise((r) => setTimeout(r, ms));

async function attach() {
  const b = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = b.contexts().find((c) => c.pages().some((p) => /tauri\.localhost/.test(p.url()))) ?? b.contexts()[0];
  const page = ctx.pages().find((p) => /tauri\.localhost/.test(p.url())) ?? ctx.pages()[0];
  return { b, page };
}

/** Chart index by tab label (the app stamps the timeframe in the tab headline). */
async function chartByLabel(page, want) {
  return page.evaluate((want) => {
    const panels = [...document.querySelectorAll('.dvp-panel')];
    for (const p of panels) {
      const svg = p.querySelector('svg');
      if (!svg) continue;
      let el = p.closest('.dv-group-view') ?? p;
      let label = null;
      for (let d = 0; d < 8 && el; d++, el = el.parentElement) {
        const t = el.querySelector?.('.dv-chart-tab-headline, .dv-chart-tab');
        if (t) { label = (t.textContent ?? '').trim(); break; }
      }
      if (label && label.startsWith(want)) return { found: true, label };
    }
    return { found: false };
  }, want);
}

/** Everything needed to aim a pointer at a level, for one chart. */
async function aim(page, wantLabel, xFrac = 0.5) {
  return page.evaluate(
    ({ wantLabel, xFrac }) => {
      const panels = [...document.querySelectorAll('.dvp-panel')];
      for (const p of panels) {
        const svg = p.querySelector('svg');
        if (!svg) continue;
        let el = p.closest('.dv-group-view') ?? p;
        let label = null;
        for (let d = 0; d < 8 && el; d++, el = el.parentElement) {
          const t = el.querySelector?.('.dv-chart-tab-headline, .dv-chart-tab');
          if (t) { label = (t.textContent ?? '').trim(); break; }
        }
        if (!label || !label.startsWith(wantLabel)) continue;
        const g = svg.querySelector('[data-level-id]');
        if (!g) return { found: true, noLevel: true, label };
        const sr = svg.getBoundingClientRect();
        const r = g.getBoundingClientRect();
        const cx = r.left + r.width * xFrac;
        const cy = r.top + r.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const line = g.querySelector('.kl-hitline');
        return {
          found: true, label,
          id: g.getAttribute('data-level-id'),
          price: g.getAttribute('data-level-price'),
          lineY: line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null,
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          plot: { top: Math.round(sr.y), bottom: Math.round(sr.bottom), left: Math.round(sr.left), right: Math.round(sr.right) },
          insidePlot: r.top >= sr.top - 2 && r.bottom <= sr.bottom + 2,
          cx, cy,
          elementAtCentre: top ? `${top.tagName.toLowerCase()}.${top.getAttribute('class') ?? ''}` : null,
          inInspector: top ? !!top.closest('.kl-inspector') : false,
          inChart: top ? !!top.closest('.chart-svg-wrap') : false,
        };
      }
      return { found: false };
    },
    { wantLabel, xFrac }
  );
}

/**
 * Native pointer sequence using TRUSTED input via the CDP Input domain.
 *
 * This is the crucial difference from dispatching synthetic JS events:
 * `setPointerCapture` only succeeds for a pointer the browser actually owns, so a
 * hand-built PointerEvent makes the chart throw before the drag starts and proves
 * nothing. `page.mouse` routes through Input.dispatchMouseEvent, which WebView2
 * treats exactly like a hardware mouse - capture, retargeting and all.
 */
async function nativeDrag(page, from, dy, steps = 4) {
  await page.mouse.move(from.cx, from.cy);
  await sleep0(70);
  await page.mouse.down();
  await sleep0(90);
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.cx, from.cy + (dy * i) / steps);
    await sleep0(50);
  }
  await sleep0(150);
  await page.mouse.up();
  await sleep0(350);
}

async function readPrice(page, wantLabel) {
  return page.evaluate((wantLabel) => {
    const panels = [...document.querySelectorAll('.dvp-panel')];
    for (const p of panels) {
      const svg = p.querySelector('svg');
      if (!svg) continue;
      let el = p.closest('.dv-group-view') ?? p;
      let label = null;
      for (let d = 0; d < 8 && el; d++, el = el.parentElement) {
        const t = el.querySelector?.('.dv-chart-tab-headline, .dv-chart-tab');
        if (t) { label = (t.textContent ?? '').trim(); break; }
      }
      if (!label || !label.startsWith(wantLabel)) continue;
      const g = svg.querySelector('[data-level-id]');
      if (!g) return null;
      const line = g.querySelector('.kl-hitline');
      return { price: g.getAttribute('data-level-price'), lineY: line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null };
    }
    return null;
  }, wantLabel);
}

async function run() {
  const { b, page } = await attach();
  log('attached to the installed app\n');
  await sleep0(2000);

  // ── A. the level as the user sees it on 1 MIN ────────────────────────────
  log('=== A. Level as the user sees it ===');
  for (const lbl of ['SPY · 1 MIN', 'SPY · 10 MIN', 'SPY · DAILY']) {
    const a = await aim(page, lbl);
    log(`  ${lbl}: ${a.found ? `price=${a.price} lineY=${a.lineY?.toFixed?.(1)} insidePlot=${a.insidePlot} centre=(${a.cx?.toFixed?.(0)},${a.cy?.toFixed?.(0)}) el=${a.elementAtCentre}` : 'not found'}`);
  }

  const one = await aim(page, 'SPY · 1 MIN');
  if (!one.found || one.insidePlot === false) {
    log('\n  >>> The level is NOT inside the 1-minute plot. It cannot be hit at all,');
    log('  >>> so a drag is impossible regardless of pointer capture or overlays.');
  }

  // ── B. Put the level inside the 1m visible range via the inspector ───────
  log('\n=== B. Move the level into the 1m visible range (inspector PRICE field) ===');
  // Selection is workspace-wide, so click the level on DAILY (where it IS visible)
  // to open the inspector, then type a price inside the 1m range.
  const daily = await aim(page, 'SPY · DAILY');
  if (daily.found && daily.cx) {
    // A press-and-release with no movement = a click = select.
    await page.mouse.move(daily.cx, daily.cy);
    await sleep0(70);
    await page.mouse.down();
    await sleep0(70);
    await page.mouse.up();
    await sleep0(600);
    const insp = await page.evaluate(() => {
      const inp = document.querySelector('.kl-inspector input');
      if (!inp) return null;
      return { tag: inp.tagName, cls: inp.getAttribute('class'), value: inp.value };
    });
    log(`  inspector after click: ${JSON.stringify(insp)}`);
  }

  // Read the 1m axis to pick a price inside its range.
  const axis = await page.evaluate(() => {
    const panels = [...document.querySelectorAll('.dvp-panel')];
    for (const p of panels) {
      const svg = p.querySelector('svg');
      if (!svg) continue;
      let el = p.closest('.dv-group-view') ?? p;
      let label = null;
      for (let d = 0; d < 8 && el; d++, el = el.parentElement) {
        const t = el.querySelector?.('.dv-chart-tab-headline, .dv-chart-tab');
        if (t) { label = (t.textContent ?? '').trim(); break; }
      }
      if (!label || !label.startsWith('SPY · 1 MIN')) continue;
      // The PRICE rail is the right-hand strip. Filter text by its x so time
      // labels, volumes and "FIT/PRICE/RESET" cannot contaminate the range —
      // and skip anything inside a level group, because a level paints its own
      // right-rail price tag which is NOT part of the axis scale.
      const w = svg.getBoundingClientRect().width;
      const texts = [...svg.querySelectorAll('text')];
      const rail = [];
      for (const t of texts) {
        if (t.closest('[data-level-id]')) continue;
        const x = parseFloat(t.getAttribute('x') ?? 'NaN');
        if (!Number.isFinite(x)) continue;
        if (x < w - 70) continue; // only the right-hand price rail
        const n = parseFloat((t.textContent ?? '').replace(/[^0-9.]/g, ''));
        if (Number.isFinite(n) && n > 1) rail.push(n);
      }
      if (rail.length < 2) return { rail };
      return { min: Math.min(...rail), max: Math.max(...rail), rail };
    }
    return null;
  });
  log(`  1m price rail: ${JSON.stringify(axis)}`);

  if (axis && axis.min != null) {
    const lo = axis.min + (axis.max - axis.min) * 0.15;
    const hi = axis.max - (axis.max - axis.min) * 0.15;
    const targetPrice = (Math.round((lo + (hi - lo) * 0.5) * 100) / 100).toFixed(2);
    log(`  typing PRICE = ${targetPrice} into the inspector`);
    // React owns `draft.price`, so type it, let React flush, THEN blur.
    await page.evaluate((v) => {
      const inp = document.querySelector('.kl-inspector input');
      if (!inp) return false;
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, v);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, targetPrice);
    await sleep0(400); // let React re-render with the new draft
    await page.evaluate(() => {
      const inp = document.querySelector('.kl-inspector input');
      if (inp) { inp.dispatchEvent(new Event('change', { bubbles: true })); inp.blur(); }
    });
    await sleep0(1200); // store write + chart redraw
    const after = await readPrice(page, 'SPY · 1 MIN');
    log(`  1m level now: ${JSON.stringify(after)}`);
    const inRange = after && after.lineY != null && after.lineY > 4 && after.lineY < 470;
    log(`  level now inside the 1m plot: ${inRange ? 'YES' : 'NO'}`);
  }

  // ── C. Five consecutive native drags of the SAME level on 1 MIN ──────────
  log('\n=== C. FIVE consecutive native drags on the SAME 1m level ===');
  let results = [];
  for (let i = 1; i <= 5; i++) {
    const a = await aim(page, 'SPY · 1 MIN');
    const before = a.found ? a : null;
    if (!before || !before.cx) { log(`  drag ${i}: cannot aim (${JSON.stringify(before)})`); results.push({ i, ok: false }); continue; }
    const dy = i % 2 === 1 ? 40 : -40;
    await nativeDrag(page, before, dy);
    await sleep0(350);
    const a2 = await aim(page, 'SPY · 1 MIN');
    const moved = before.lineY != null && a2.lineY != null ? Math.abs(a2.lineY - before.lineY) : 0;
    log(`  drag ${i}: price ${before.price} -> ${a2.price}  lineY ${before.lineY?.toFixed?.(1)} -> ${a2.lineY?.toFixed?.(1)}  moved=${moved.toFixed(1)}px  ${moved > 5 ? 'PASS' : 'FAIL'}`);
    log(`          element at centre: ${a2.elementAtCentre} inChart=${a2.inChart} inInspector=${a2.inInspector}`);
    results.push({ i, ok: moved > 5, before, after: a2 });
  }

  const passed = results.filter((r) => r.ok).length;
  log(`\n  >>> ${passed}/5 consecutive native drags moved the level.`);
  if (passed === 0) log('  >>> NATIVE 1-MINUTE DRAG FAILURE REPRODUCED');
  if (passed === 5) log('  >>> Native dragging works when the level is inside the visible range.');

  // ── D. diagnostics reachable? ───────────────────────────────────────────
  log('\n=== D. Advanced Diagnostics reachable? ===');
  const d = await page.evaluate(() => ({
    gear: !!document.querySelector('[title*=SETTINGS i], [aria-label*=SETTINGS i], button:has(svg)'),
    settingsText: (document.body.innerText.match(/SETTINGS|DIAGNOSTIC|Advanced/gi) ?? []).slice(0, 5),
    diagNodes: document.querySelectorAll('[data-testid^="diag"]').length,
  }));
  log(`  ${JSON.stringify(d)}`);

  await b.close();
}

run().catch((e) => { console.error('FAILED:', e); process.exit(1); });
