/**
 * NATIVE trace — find out WHY the drag does nothing, on the installed app.
 *
 * Hooks are installed into the LIVE page over CDP, then a real trusted-input
 * drag is performed, then the hooks are read back. This is the only way to see
 * inside a pointerdown handler that throws.
 */
import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';

function log(...a) { console.log(...a); }
const sleep0 = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const b = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = b.contexts().find((c) => c.pages().some((p) => /tauri\.localhost/.test(p.url()))) ?? b.contexts()[0];
  const page = ctx.pages().find((p) => /tauri\.localhost/.test(p.url())) ?? ctx.pages()[0];

  // ── Install hooks in the LIVE page ───────────────────────────────────────
  await page.evaluate(() => {
    const w = window;
    w.__trace = [];
    const push = (k, v) => { w.__trace.push(`${Date.now() % 100000} ${k} ${v}`); if (w.__trace.length > 400) w.__trace.shift(); };

    w.addEventListener('error', (e) => push('WINDOW-ERROR', `${e.message} @ ${e.filename}:${e.lineno}`));
    w.addEventListener('unhandledrejection', (e) => push('UNHANDLED', String(e.reason)));
    const ce = console.error.bind(console);
    console.error = (...a) => { push('CONSOLE-ERROR', a.map(String).join(' ').slice(0, 300)); ce(...a); };

    // Did the press even REACH the chart container?
    document.addEventListener('pointerdown', (e) => {
      push('DOC-POINTERDOWN', `target=${e.target.tagName}.${e.target.getAttribute?.('class') ?? ''} buttons=${e.buttons} pointerId=${e.pointerId}`);
    }, true);
    document.addEventListener('pointermove', (e) => {
      if (e.buttons === 1) push('DOC-POINTERMOVE(down)', `target=${e.target.tagName} y=${Math.round(e.clientY)}`);
    }, true);
    document.addEventListener('pointerup', (e) => push('DOC-POINTERUP', `target=${e.target.tagName} y=${Math.round(e.clientY)}`), true);
    document.addEventListener('lostpointercapture', (e) => push('DOC-LOSTCAPTURE', `target=${e.target.tagName}`), true);
    document.addEventListener('gotpointercapture', (e) => push('DOC-GOTCAPTURE', `target=${e.target.tagName}`), true);

    // Was setPointerCapture called, and did it throw?
    const orig = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (id) {
      try { orig.call(this, id); push('SET-CAPTURE-OK', `el=${this.tagName}.${this.getAttribute('class') ?? ''} id=${id}`); }
      catch (err) { push('SET-CAPTURE-THREW', `el=${this.tagName} id=${id} ${err.name}: ${err.message}`); throw err; }
    };
    const origRel = Element.prototype.releasePointerCapture;
    Element.prototype.releasePointerCapture = function (id) {
      try { origRel.call(this, id); push('REL-CAPTURE-OK', `el=${this.tagName} id=${id}`); }
      catch (err) { push('REL-CAPTURE-THREW', `el=${this.tagName} id=${id} ${err.name}: ${err.message}`); }
    };

    // Does the chart expose its drag state? Watch the DOM attributes it toggles.
    setInterval(() => {
      const dragging = document.querySelectorAll('[data-level-dragging="true"]').length;
      if (dragging) push('DATA-LEVEL-DRAGGING', `count=${dragging}`);
    }, 30);
  });
  log('hooks installed in the live page\n');
  await sleep0(500);

  const state = () => page.evaluate(() => {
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
      if (!g) return null;
      const r = g.getBoundingClientRect();
      const line = g.querySelector('.kl-hitline');
      return { price: g.getAttribute('data-level-price'), lineY: parseFloat(line.getAttribute('y1') ?? 'NaN'),
               cx: r.left + r.width / 2, cy: r.top + r.height / 2, dragging: g.getAttribute('data-level-dragging') };
    }
    return null;
  });

  const before = await state();
  log(`before: ${JSON.stringify(before)}`);

  log('\n=== trusted-input drag ===');
  await page.mouse.move(before.cx, before.cy);
  await sleep0(80);
  await page.mouse.down();
  await sleep0(120);
  await page.mouse.move(before.cx, before.cy + 30, { steps: 3 });
  await sleep0(150);
  const mid = await state();
  await page.mouse.move(before.cx, before.cy + 60, { steps: 3 });
  await sleep0(150);
  await page.mouse.up();
  await sleep0(500);

  const after = await state();
  log(`during: ${JSON.stringify(mid)}`);
  log(`after:  ${JSON.stringify(after)}`);
  log(`moved:  ${Math.abs((after?.lineY ?? 0) - (before?.lineY ?? 0)).toFixed(1)}px  price ${before?.price} -> ${after?.price}`);

  const trace = await page.evaluate(() => window.__trace);
  log('\n=== EVENT TRACE (live app) ===');
  for (const t of trace) log('  ' + t);

  await b.close();
}
run().catch((e) => { console.error('FAILED', e); process.exit(1); });
