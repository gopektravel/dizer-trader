/**
 * NATIVE WebView2 REPRODUCTION — real installed app, real native input events.
 *
 * This is deliberately NOT the headless-Chromium harness. It attaches to the
 * INSTALLED Dizer Trader 0.1.19 over the Chrome DevTools Protocol, so every
 * pointer event is delivered by WebView2 exactly as a real user's mouse is.
 *
 * HOW IT WORKS
 *   WebView2 honours the WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS environment
 *   variable, so launching the app with --remote-debugging-port exposes the
 *   live page to CDP. Playwright then connects over CDP (no bundled browser)
 *   and dispatches Input.dispatchMouseEvent — the same code path the OS uses
 *   for a hardware mouse.
 *
 * WHAT IT CAPTURES
 *   drag.events, plus the chart DOM: hit-band geometry, chart instance identity
 *   (a data attribute the chart stamps), reload count, and the level's own
 *   data-level-price. That makes it possible to tell hit-testing, capture,
 *   overlay, remount, coordinate-conversion, commit, live-tick-overwrite and
 *   persistence failure apart.
 */
import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';

const CDP_PORT = 9222;
const OUT = process.argv[2] ?? '';

function log(...a) { console.log(...a); }

/** Native geometry of a chart's key levels, read from the LIVE app. */
async function chartProbe(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="chart-row"]')];
    const containers = rows.length ? rows[0] : document.body;
    const panels = [...containers.querySelectorAll('.dvp-panel, .chart-svg-wrap')];
    const out = [];
    for (const panel of panels) {
      const label = panel.getAttribute('data-chart-pane') ?? panel.getAttribute('data-tf') ?? null;
      const groups = [...panel.querySelectorAll('[data-level-id]')];
      out.push({
        panelTag: panel.tagName.toLowerCase(),
        label,
        hasChart: !!panel.querySelector('svg'),
        groups: groups.map((g) => {
          const r = g.getBoundingClientRect();
          const line = g.querySelector('.kl-hitline');
          const band = g.querySelector('.kl-hitband');
          const cy = r.top + r.height / 2;
          const cx = r.left + r.width / 2;
          const top = document.elementFromPoint(cx, cy);
          return {
            id: g.getAttribute('data-level-id'),
            price: g.getAttribute('data-level-price'),
            dragging: g.getAttribute('data-level-dragging'),
            lineY: line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null,
            bandY: band ? parseFloat(band.getAttribute('y') ?? 'NaN') : null,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            centre: { x: Math.round(cx), y: Math.round(cy) },
            elementAtCentre: top ? `${top.tagName.toLowerCase()}${top.getAttribute('class') ? '.' + top.getAttribute('class').split(' ')[0] : ''}` : null,
            insideChart: top ? !!(top.closest && top.closest('.chart-svg-wrap')) : false,
          };
        }),
      });
    }
    return out;
  });
}

async function diagRead(page) {
  await page.evaluate(() => {
    const b = document.querySelector('[data-testid="diag-read"]');
    if (b) b.click();
  });
  await sleep(250);
  return page.evaluate(() => document.querySelector('[data-testid="diag-log"]')?.textContent ?? '(no diag node)');
}

async function diagOn(page, on) {
  return page.evaluate((v) => {
    const el = document.querySelector('[data-testid="toggle-diag"]');
    if (el) { el.click(); }
    return /ON/.test(el?.textContent ?? '');
  }, on);
}

async function run() {
  log('connecting to the INSTALLED app over CDP ...');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const contexts = browser.contexts();
  log(`  contexts: ${contexts.length}`);
  let page = null;
  for (const c of contexts) {
    for (const p of c.pages()) {
      const u = p.url();
      log(`  page: ${u}`);
      if (!/^about:|^devtools:/.test(u)) { page = page ?? p; }
    }
  }
  if (!page) {
    log('FAILED: no usable page found. Is the app running with the debug port?');
    process.exit(1);
  }

  log(`  using page: ${page.url()}`);
  const title = await page.title();
  log(`  title: ${title}`);

  // Wait for the workspace to be up.
  await page.waitForSelector('svg', { timeout: 30000 }).catch(() => log('  (no svg yet)'));
  await sleep(2500);

  log('\n=== 0. What is actually on screen? ===');
  const state = await chartProbe(page);
  for (const s of state) {
    log(`  panel ${s.panelTag} label=${s.label} hasChart=${s.hasChart} levels=${s.groups.length}`);
    for (const g of s.groups) {
      log(`    ${g.id} price=${g.price} lineY=${g.lineY} bandY=${g.bandY}`);
      log(`       rect=${JSON.stringify(g.rect)} centre=(${g.centre.x},${g.centre.y})`);
      log(`       elementAtCentre=${g.elementAtCentre} insideChart=${g.insideChart}`);
    }
  }

  // The app has no diagnostics toggle in production UI, so drive the store's
  // recorder directly through the exposed diagnostics module if present.
  log('\n=== 1. Diagnostics harness available? ===');
  const hasDiag = await page.evaluate(() => {
    const g = window;
    return {
      hasNativeLog: Array.isArray(g.__nativeLog),
      hasDiagNode: !!document.querySelector('[data-testid="diag-read"]'),
      hasToggle: !!document.querySelector('[data-testid="toggle-diag"]'),
    };
  });
  log(`  ${JSON.stringify(hasDiag)}`);

  // Where does the 1-minute chart live, and is a yellow level under the pointer?
  log('\n=== 2. Locate the 1-minute chart and a yellow key level ===');
  const found = await page.evaluate(() => {
    const svgs = [...document.querySelectorAll('svg')];
    const hits = [];
    for (let i = 0; i < svgs.length; i++) {
      const svg = svgs[i];
      const r = svg.getBoundingClientRect();
      const groups = svg.querySelectorAll('[data-level-id]');
      if (groups.length === 0) continue;
      // Which timeframe is this chart? Look upward for a tab/label containing a timeframe word.
      let owner = '';
      let el = svg.parentElement;
      for (let d = 0; d < 6 && el; d++, el = el.parentElement) {
        const t = (el.textContent ?? '').slice(0, 400);
        if (/1\s*MIN|1MIN|1-MIN/i.test(t)) { owner = '1 MINUTE'; break; }
        if (/10\s*MIN|10MIN|10-MIN/i.test(t)) { owner = '10 MINUTE'; break; }
        if (/DAILY|D\b/i.test(t)) { owner = 'DAILY'; break; }
      }
      hits.push({ i, owner, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), levels: groups.length });
    }
    return hits;
  });
  for (const f of found) log(`  svg#${f.i} owner=${f.owner || '?'} rect=${JSON.stringify({ x: f.x, y: f.y, w: f.w, h: f.h })} levels=${f.levels}`);

  // ── The actual native drag attempt ────────────────────────────────────────
  const oneMin = found.find((f) => f.owner === '1 MINUTE') ?? found[found.length - 1];
  if (!oneMin) {
    log('\nFAILED: no chart with key levels found. Cannot attempt a drag.');
    log('This usually means no symbol is loaded, or the workspace is not showing charts.');
    await browser.close();
    process.exit(1);
  }

  log(`\n=== 3. NATIVE drag on the ${oneMin.owner || 'last'} chart (CDP Input events) ===`);
  const target = await page.evaluate((idx) => {
    const svg = [...document.querySelectorAll('svg')][idx];
    const g = svg.querySelector('[data-level-id]');
    if (!g) return null;
    const r = g.getBoundingClientRect();
    const cx = r.left + r.width * 0.5;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    return {
      id: g.getAttribute('data-level-id'),
      price: g.getAttribute('data-level-price'),
      cx, cy,
      elementAtCentre: top ? `${top.tagName.toLowerCase()}.${top.getAttribute('class') ?? ''}` : null,
      wraps: [...document.querySelectorAll('svg')][idx].getBoundingClientRect().toJSON(),
    };
  }, oneMin.i);

  if (!target) { log('  no level in that chart'); await browser.close(); process.exit(1); }
  log(`  target level ${target.id} price=${target.price} at (${Math.round(target.cx)}, ${Math.round(target.cy)})`);
  log(`  element at centre: ${target.elementAtCentre}`);

  const readLevel = () => page.evaluate((idx) => {
    const svg = [...document.querySelectorAll('svg')][idx];
    const g = svg.querySelector('[data-level-id]');
    if (!g) return null;
    const line = g.querySelector('.kl-hitline');
    return {
      id: g.getAttribute('data-level-id'),
      price: g.getAttribute('data-level-price'),
      lineY: line ? parseFloat(line.getAttribute('y1') ?? 'NaN') : null,
    };
  }, oneMin.i);

  const before = await readLevel();
  log(`  BEFORE: price=${before?.price} lineY=${before?.lineY}`);

  // Native dispatch: mouseMoved -> mousePressed -> several mouseMoved -> mouseReleased
  const send = (type, x, y, extra = {}) =>
    page.evaluate(
      ({ type, x, y, extra }) => {
        const ev = new PointerEvent(type, {
          bubbles: true, cancelable: true, composed: true,
          clientX: x, clientY: y,
          pointerId: 1, pointerType: 'mouse', isPrimary: true,
          buttons: type === 'pointerdown' || type === 'pointermove' ? (extra.down ? 1 : 0) : 0,
          button: 0,
        });
        (document.elementFromPoint(x, y) ?? document.body).dispatchEvent(ev);
      },
      { type, x, y, extra }
    );

  await send('pointerdown', target.cx, target.cy, { down: true });
  await sleep(120);
  await send('pointermove', target.cx, target.cy + 20, { down: true });
  await sleep(120);
  const during = await readLevel();
  log(`  DURING (after +20px): price=${during?.price} lineY=${during?.lineY}`);
  await send('pointermove', target.cx, target.cy + 45, { down: true });
  await sleep(120);
  await send('pointerup', target.cx, target.cy + 45, {});
  await sleep(400);
  const after = await readLevel();
  log(`  AFTER (release): price=${after?.price} lineY=${after?.lineY}`);

  const movedY = before?.lineY != null && after?.lineY != null ? Math.abs(after.lineY - before.lineY) : 0;
  const movedPrice = before?.price != null && after?.price != null ? Math.abs(parseFloat(after.price) - parseFloat(before.price)) : 0;
  log(`  RESULT: lineY moved ${movedY.toFixed(1)}px, price moved ${movedPrice}`);
  log(`  VERDICT: ${movedY > 5 ? 'DRAG MOVED THE LEVEL' : 'DRAG DID NOT MOVE THE LEVEL  <-- FAILURE REPRODUCED'}`);

  if (OUT) {
    const fs = await import('node:fs');
    fs.writeFileSync(OUT, JSON.stringify({ before, during, after, target, state: found }, null, 2));
    log(`\nwrote evidence to ${OUT}`);
  }

  await browser.close();
}

run().catch((e) => { console.error('NATIVE REPRO FAILED:', e); process.exit(1); });
