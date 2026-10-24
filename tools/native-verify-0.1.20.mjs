/**
 * NATIVE VERIFICATION (Beta 0.1.20) — attached to the INSTALLED app over CDP.
 *
 * The bug: `plotHAt()` used default pane shares while rendering used the user's
 * persisted shares, so on a 1m chart with volume=0.083/rvol=0.101 the painted
 * price pane is ~373px but hit-testing assumed ~439px — a ~27px offset that made
 * the yellow level unpickable and every drag dead.
 *
 * This drives REAL trusted input at the level's own painted coordinates on the
 * 1m chart and asserts the level actually moves.
 */
import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.argv[2] ?? 9223);
const log = (...a) => console.log(...a);
const sleep0 = (ms) => new Promise((r) => setTimeout(r, ms));

async function chartState(page) {
  return page.evaluate(() => {
    const panels = [...document.querySelectorAll('.dvp-panel')];
    const out = [];
    for (const p of panels) {
      const svg = p.querySelector('svg');
      if (!svg) continue;
      let el = p.closest('.dv-group-view') ?? p;
      let label = null;
      for (let d = 0; d < 8 && el; d++, el = el.parentElement) {
        const t = el.querySelector?.('.dv-chart-tab-headline, .dv-chart-tab');
        if (t) { label = (t.textContent ?? '').trim(); break; }
      }
      if (!label) continue;
      const wrap = p.querySelector('.chart-svg-wrap');
      const sr = svg.getBoundingClientRect();
      // The price pane rect proves which shares are in force.
      let priceH = null;
      for (const r of svg.querySelectorAll('rect')) {
        if (parseFloat(r.getAttribute('y')) === 4 && parseFloat(r.getAttribute('width')) > 100 && parseFloat(r.getAttribute('height')) > 50) {
          priceH = parseFloat(r.getAttribute('height')); break;
        }
      }
      out.push({ label, priceH, svgTop: sr.top, svgBottom: sr.bottom, svgLeft: sr.left });
    }
    return out;
  });
}

/** Aim at the 1m chart's level, in VIEWPORT coordinates. */
async function aim(page) {
  return page.evaluate(() => {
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
      const g = svg.querySelector('[data-level-id]');
      if (!g) return { found: false, label };
      const r = g.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      const line = g.querySelector('.kl-hitline');
      let priceH = null;
      for (const rr of svg.querySelectorAll('rect')) {
        if (parseFloat(rr.getAttribute('y')) === 4 && parseFloat(rr.getAttribute('width')) > 100 && parseFloat(rr.getAttribute('height')) > 50) { priceH = parseFloat(rr.getAttribute('height')); break; }
      }
      return {
        found: true, label,
        id: g.getAttribute('data-level-id'),
        price: g.getAttribute('data-level-price'),
        lineY: line ? parseFloat(line.getAttribute('y1')) : null,
        cx, cy, priceH,
        elementAtCentre: top ? `${top.tagName.toLowerCase()}.${top.getAttribute('class') ?? ''}` : null,
        inChart: top ? !!top.closest('.chart-svg-wrap') : false,
        inInspector: top ? !!top.closest('.kl-inspector') : false,
      };
    }
    return { found: false };
  });
}

async function run() {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const ctx = b.contexts().find((c) => c.pages().some((p) => /tauri\.localhost/.test(p.url()))) ?? b.contexts()[0];
  const page = ctx.pages().find((p) => /tauri\.localhost/.test(p.url())) ?? ctx.pages()[0];
  log(`attached to the installed app: ${page.url()}`);
  await sleep0(3000);

  log('\n=== pane geometry (must show the CUSTOM shares) ===');
  for (const c of await chartState(page)) log(`  ${c.label}: pricePaneHeight=${c.priceH}`);

  log('\n=== reposition the level INSIDE the 1m visible range (inspector PRICE) ===');
  // A level outside the auto-scaled range is legitimately unpickable
  // (`findNearLevel` skips out-of-plot levels), so put it mid-plot first.
  const rail = await page.evaluate(() => {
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
      const w = svg.getBoundingClientRect().width;
      // Exclude the level's own right-rail price tag by CONTAINMENT, not a CSS
      // selector: `closest()` on SVG text nodes is unreliable across namespaces.
      const levelGroups = [...svg.querySelectorAll('[data-level-id]')];
      const raw = [];
      for (const t of svg.querySelectorAll('text')) {
        if (levelGroups.some((g) => g.contains(t))) continue;
        const x = parseFloat(t.getAttribute('x') ?? 'NaN');
        if (!Number.isFinite(x) || x < w - 70) continue;
        const n = parseFloat((t.textContent ?? '').replace(/[^0-9.]/g, ''));
        if (Number.isFinite(n) && n > 1) raw.push(n);
      }
      // Axis labels are evenly spaced. Derive the step from the SMALLEST adjacent
      // gap, then keep the longest run whose gaps stay near it. That both excludes
      // stray volumes and the level's own right-rail price tag (whose gap is
      // unrelated to the axis step).
      const uniq = [...new Set(raw)].sort((a, b) => a - b);
      if (uniq.length < 2) return uniq;
      const gaps = [];
      for (let i = 1; i < uniq.length; i++) gaps.push(uniq[i] - uniq[i - 1]);
      const step = Math.min(...gaps.filter((g) => g > 0.0001));
      const limit = step * 3;
      let best = [uniq[0]];
      let run = [uniq[0]];
      for (let i = 1; i < uniq.length; i++) {
        if (uniq[i] - uniq[i - 1] <= limit) run.push(uniq[i]);
        else run = [uniq[i]];
        if (run.length > best.length) best = [...run];
      }
      return best;
    }
    return [];
  });
  log(`  1m price rail (filtered): [${rail.join(', ')}]`);

  if (rail.length >= 2) {
    const lo = Math.min(...rail);
    const hi = Math.max(...rail);
    const target = (lo + (hi - lo) * 0.5).toFixed(2);
    log(`  setting PRICE = ${target} so the level is mid-plot`);
    // Click the level on DAILY (where it is visible) to open the inspector.
    const dailyAim = await page.evaluate(() => {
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
        if (!label || !label.startsWith('SPY · DAILY')) continue;
        const g = svg.querySelector('[data-level-id]');
        if (!g) continue;
        const r = g.getBoundingClientRect();
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }
      return null;
    });
    if (dailyAim) {
      await page.mouse.move(dailyAim.cx, dailyAim.cy);
      await sleep0(70);
      await page.mouse.down();
      await sleep0(70);
      await page.mouse.up();
      await sleep0(700);
    }
    await page.evaluate((v) => {
      const inp = document.querySelector('.kl-inspector input');
      if (!inp) return false;
      inp.focus();
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(inp, v);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, target);
    await sleep0(500);
    await page.evaluate(() => {
      const inp = document.querySelector('.kl-inspector input');
      if (inp) { inp.dispatchEvent(new Event('change', { bubbles: true })); inp.blur(); }
    });
    await sleep0(1200);
    // Close the inspector so it cannot intercept anything.
    await page.keyboard.press('Escape');
    await sleep0(400);
    log(`  level now: ${JSON.stringify(await aim(page))}`);
  }

  log('\n=== NATIVE DRAG on the 1-minute level ===');
  const before = await aim(page);
  log(`  level ${before.id?.slice(0, 8)} price=${before.price} lineY=${before.lineY}`);
  log(`  aim (${before.cx?.toFixed(1)}, ${before.cy?.toFixed(1)}) elementAtCentre=${before.elementAtCentre} inChart=${before.inChart}`);
  if (!before.inChart) {
    log('  >>> pointer is NOT on the chart - level is still not pickable');
    await b.close();
    process.exit(1);
  }

  const read = () => aim(page);
  let pass = 0;
  // Use a small amplitude: a 40px step from the mid-plot carries the level below
  // the plot's bottom edge, where `findNearLevel` deliberately ignores it.
  for (let i = 1; i <= 5; i++) {
    const a = await read();
    const dy = i % 2 === 1 ? 10 : -10;
    await page.mouse.move(a.cx, a.cy);
    await sleep0(60);
    await page.mouse.down();
    await sleep0(80);
    await page.mouse.move(a.cx, a.cy + dy, { steps: 3 });
    await sleep0(120);
    await page.mouse.up();
    await sleep0(400);
    const a2 = await read();
    const moved = Math.abs((a2.lineY ?? 0) - (a.lineY ?? 0));
    const inside = (a2.lineY ?? -1) >= 2 && (a2.lineY ?? 1e9) <= (before.priceH ?? 373) + 2;
    log(`  drag ${i}: price ${a.price} -> ${a2.price}  lineY ${a.lineY?.toFixed(1)} -> ${a2.lineY?.toFixed(1)}  moved=${moved.toFixed(1)}px  inPlot=${inside}  ${moved > 2 ? 'PASS' : 'FAIL'}`);
    if (moved > 2) pass++;
  }

  log(`\n  >>> ${pass}/5 consecutive native drags moved the level.`);
  if (pass === 5) log('  >>> NATIVE 1-MINUTE DRAGGING FIXED AND VERIFIED ON THE INSTALLED APP.');
  else log('  >>> STILL FAILING natively.');

  await b.close();
  process.exit(pass === 5 ? 0 : 1);
}
run().catch((e) => { console.error('FAILED:', e); process.exit(1); });
