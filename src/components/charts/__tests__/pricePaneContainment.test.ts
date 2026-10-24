/// <reference types="node" />
/**
 * Beta 0.1.28 — PRICE-PANE CONTAINMENT: nothing that belongs to the price pane may paint
 * across the price ↔ indicator boundary, and nothing that belongs to an indicator pane may
 * paint into price.
 *
 * WHY THIS FILE EXISTS (the audit that found the gaps)
 * ---------------------------------------------------
 * 0.1.27b fixed the REPORTED defect — a key level whose price fell outside the visible scale
 * was drawn across the volume / RVOL panes — by putting the key-level group inside
 * `priceBandClipId`. That fix was correct but incomplete: the same escape was still possible
 * from three OTHER price-side drawings, all reachable only on the 1-minute chart (the only
 * one that HAS indicator panes below price):
 *
 *   1. PAPER STOPS. Range-guarded with a ±2px pick tolerance so a stop on the boundary stays
 *      grabbable — which is right for HIT-TESTING but was also being used as the paint bound.
 *      Its rule plus the "STOP LONG/SHORT" label plus its price box reached ~9px into the
 *      volume pane.
 *   2. THE GHOST H-LINE PREVIEW. `snapPrice` ROUNDS but does NOT clamp to the visible scale,
 *      so a pointer resting on the volume or RVOL pane mapped to a y below the price pane and
 *      the dashed preview line and its price box were drawn straight across the indicator
 *      panes.
 *   3. THE DRAG PREVIEW OVERLAY (cyan). The only genuinely unclipped drawing left: a drag
 *      that continued past the pane edge carried its band, rule and price box with it.
 *
 * The principle this file pins is the one the pane work established: HIT TOLERANCE and PAINT
 * EXTENT may differ (a grab must survive a level sitting exactly on a boundary), but paint is
 * always confined by the clip.
 *
 * The reverse direction is equally part of the contract: candles/VWAP are clipped to price,
 * volume bars to the volume pane, RVOL/vmom to the RVOL pane — and `volumeBarHeightPx` clamps
 * a bar's height to its own strip, so an indicator cannot climb into price even before the
 * clip is consulted.
 *
 * Source-level assertions (the same convention as `keyLevelPaneClip.test.ts` and
 * `volumeRawScale.test.ts`): `CandleChart` is a large SVG component that is impractical to
 * mount. The GEOMETRY half is numeric, straight against `stackedPanes`, so "do the rectangles
 * overlap" is answered with numbers.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHART_TOP,
  DEFAULT_PANE_SHARES,
  LEGACY_VOLUME_GAP,
  LEFT_PAD,
  PANE_GAP,
  stackedPanes,
  type PaneShares,
} from '../chartMath';

const source = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'CandleChart.tsx'),
  'utf8'
).replace(/\r\n/g, '\n');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const code = strip(source);

/** Slice of stripped code between two CODE markers (never comments, so stripping is safe). */
function slice(startMarker: string, endMarker: string): string {
  const s = code.indexOf(startMarker);
  expect(s, `${startMarker} not found`).toBeGreaterThan(-1);
  const e = code.indexOf(endMarker, s + startMarker.length);
  expect(e, `${endMarker} not found after ${startMarker}`).toBeGreaterThan(-1);
  return code.slice(s, e);
}

const CLIP = '<g clipPath={`url(#${priceBandClipId})`}>';

describe('the price-band clip itself', () => {
  it('is full-width and bounded to the price pane', () => {
    // Full width so the right-side price labels (outside `priceClipId`'s x-range) survive;
    // bounded vertically so a price-mapped y beyond the pane is cut at the pane edge.
    expect(code).toMatch(/<rect x=\{0\} y=\{CHART_TOP\} width=\{width\} height=\{plotH\}\s*\/>/);
  });

  it('spans exactly the price rectangle, so it cannot reach an indicator pane', () => {
    // The clip's bottom edge IS the price pane's bottom edge — it is not a padded band.
    for (const h of [90, 150, 300, 486, 618, 900, 1500, 2400]) {
      for (const shares of [DEFAULT_PANE_SHARES, { volume: 0.083, rvol: 0.101 } as PaneShares]) {
        const p = stackedPanes(h, 600, true, shares);
        expect(CHART_TOP + p.price.height).toBe(p.price.y + p.price.height);
        // Strictly above the volume pane: the clip cannot touch it, let alone overlap it.
        expect(CHART_TOP + p.price.height).toBeLessThan(p.volume.y);
        expect(p.volume.y - (CHART_TOP + p.price.height)).toBeLessThanOrEqual(PANE_GAP);
      }
    }
  });
});

describe('every price-side drawing is inside the price-band clip', () => {
  it('key levels, their casing, drag band and label (0.1.27b, preserved)', () => {
    const levels = slice('{scale && keyLevels && keyLevels.length > 0 && (', '{scale && paperStopLegs');
    expect(levels).toContain(CLIP);
  });

  it('paper stops — the ±2px tolerance is for GRABBING, not for painting', () => {
    const stops = slice('{scale && paperStopLegs && paperStopLegs.length > 0 && (', '<g ref={dragOverlayRef}');
    expect(stops).toContain(CLIP);
    // The pick tolerance that keeps a stop on the boundary grabbable is unchanged…
    expect(code).toContain('if (y < CHART_TOP - 2 || y > CHART_TOP + plotH + 2) return null;');
    // …and the shared coordinate-based hit test that consumes it is still passed plotH,
    // so clipping the paint cannot have turned a stop into an ungrabbable stop.
    expect(code).toContain('findNearPaperStop(paperStopLegs ?? [], pt.y, scaleRef.current ?? { lo: 0, hi: 1 }, plotHAt())');
    expect(code).toContain('if (sy < CHART_TOP - 2 || sy > CHART_TOP + plotH + 2) continue;');
  });

  it('the ghost H-LINE preview (its price is ROUNDED, never clamped to the scale)', () => {
    // Regression for the reported escape: pointer on an indicator pane + H-LINE tool on.
    expect(code).toContain(
      '{ghostY !== null && (\n              <g clipPath={`url(#${priceBandClipId})`} pointerEvents="none">'
    );
    // Still pointer-transparent: clipping must not have re-armed it as a hit surface.
    const ghost = slice('{ghostY !== null && (', '<g ref={crosshairGRef}');
    expect(ghost).toContain('pointerEvents="none"');
  });
});

describe('the drag preview overlay is clipped by a WRAPPER, never by itself', () => {
  const overlayAt = code.indexOf(
    `${CLIP}\n              <g ref={dragOverlayRef} pointerEvents="none" style={{ visibility: 'hidden' }}>`
  );
  const overlayEnd = code.indexOf('{ghostY !== null && (');
  const overlay = overlayAt >= 0 && overlayEnd > overlayAt ? code.slice(overlayAt, overlayEnd) : '';

  it('an outer, transform-free group is the IMMEDIATE parent that carries the clip', () => {
    // The overlay is positioned imperatively with `transform`, and an element's own transform
    // also carries its clip-path — clipping the overlay itself would drag the clip along with
    // the pointer and enforce nothing. The wrapper is what makes the boundary hold, so the two
    // tags must be adjacent: nothing may be inserted between the clip and the overlay.
    expect(overlayAt, 'clip wrapper around the drag overlay not found').toBeGreaterThan(-1);
    expect(overlay.startsWith(CLIP)).toBe(true);

    const refTag = (overlay.match(/<g ref={dragOverlayRef}[^>]*>/) ?? [''])[0];
    expect(refTag).not.toContain('clipPath');
    expect(refTag).not.toContain('transform=');
    // The wrapper itself likewise carries neither a transform nor a ref.
    const wrapperTag = overlay.slice(0, CLIP.length);
    expect(wrapperTag).not.toContain('transform=');
    expect(wrapperTag).not.toContain('ref=');
  });

  it('the overlay keeps its ref, its visibility gate and its pointer transparency', () => {
    expect(overlay).toContain('<g ref={dragOverlayRef} pointerEvents="none" style={{ visibility: \'hidden\' }}>');
    // Its band, rule, price box and price text are all still present, in that order.
    const classes = [
      'kl-drag-overlay-band',
      'kl-drag-overlay-line',
      'kl-drag-overlay-box',
      'kl-drag-overlay-text',
    ];
    let previous = -1;
    for (const cls of classes) {
      const at = overlay.indexOf(`className="${cls}"`);
      expect(at, `${cls} missing from the drag overlay`).toBeGreaterThan(-1);
      expect(at, `${cls} out of order`).toBeGreaterThan(previous);
      previous = at;
    }
  });

  it('the drag logic is untouched — positioning stays imperative and coordinate-based', () => {
    // The WebView2-safe path: mutate attributes, never reconcile React-owned positions.
    expect(code).toContain("overlay.querySelector<SVGTextElement>('.kl-drag-overlay-text')");
    expect(code).toContain("dragOverlayRef.current.style.visibility = 'hidden'");
  });
});

describe('the reverse direction: indicators stay in their own panes', () => {
  it('candles and VWAP are clipped to the PRICE rectangle', () => {
    const priceGroups = code.split('clipPath={`url(#${priceClipId})`}').length - 1;
    expect(priceGroups).toBeGreaterThanOrEqual(2);
  });

  it('volume bars and the RVOL / vmom lines are clipped to their own panes', () => {
    expect(code).toContain('<g clipPath={`url(#${volumeClipId})`} data-volume-mode="confirm"');
    expect(code).toContain('data-pane="vmom"');
    expect(code).toContain('data-pane="rvol"');
    expect(code).toMatch(/<g clipPath=\{`url\(#\$\{rvolClipId\}\)`\}/);
  });

  it('the whole-stack clip is reachable ONLY from the daily / 10-minute legacy path', () => {
    // `stackClipId` spans CHART_TOP..axisY — the whole stack. If a 1-minute drawing ever
    // used it, indicator content would be free to reach the price pane.
    const uses = code.split('clipPath={`url(#${stackClipId})`}').length - 1;
    expect(uses).toBe(1);
    // …and it is the legacy branch, i.e. the `:` arm of the 1-minute confirm-mode ternary.
    expect(code.indexOf('data-volume-mode="confirm"')).toBeLessThan(
      code.indexOf('clipPath={`url(#${stackClipId})`}')
    );
    expect(code).toContain('<clipPath id={stackClipId}>');
  });

  it('a bar is clamped to its own strip before the clip is ever consulted', () => {
    // Heights are measured against the pane's OWN height, so the clip is a second line of
    // defence rather than the only one.
    expect(code).toContain('volumeBarHeightPx(bar.volume, maxVol, volumeStripH, VOLUME_MIN_VISIBLE_PX)');
    expect(code).toContain('volumeStripH = volumePane.height');
  });
});

describe('the geometry those clips are derived from', () => {
  const HEIGHTS = [90, 150, 300, 486, 618, 900, 1500, 2400];
  const SHARES: Array<[string, PaneShares]> = [
    ['defaults', DEFAULT_PANE_SHARES],
    ['dragged', { volume: 0.083, rvol: 0.101 }],
    ['price-heavy', { volume: 0.02, rvol: 0.02 }],
    ['indicator-heavy', { volume: 0.45, rvol: 0.35 }],
  ];

  it('the three 1-minute panes never overlap, whatever the shares', () => {
    for (const h of HEIGHTS) {
      for (const [name, shares] of SHARES) {
        const p = stackedPanes(h, 600, true, shares);
        const rects = [p.price, p.volume, p.rvol!];
        for (const r of rects) expect(r.height).toBeGreaterThan(0);
        for (let i = 1; i < rects.length; i += 1) {
          const prev = rects[i - 1];
          const cur = rects[i];
          // Disjoint, and never more than the separator gutter apart.
          expect(prev.y + prev.height, `h=${h} ${name}`).toBeLessThanOrEqual(cur.y);
          expect(cur.y - (prev.y + prev.height), `h=${h} ${name}`).toBeLessThanOrEqual(PANE_GAP);
        }
        // And nothing runs past the time axis.
        expect(p.rvol!.y + p.rvol!.height).toBeLessThanOrEqual(p.axisY);
      }
    }
  });

  it('daily / 10-minute keep the legacy strip and still do not overlap price', () => {
    for (const h of HEIGHTS) {
      const p = stackedPanes(h, 600, false);
      expect(p.rvol).toBeNull();
      expect(p.volume.y - (p.price.y + p.price.height)).toBe(LEGACY_VOLUME_GAP);
      expect(p.volume.y + p.volume.height).toBeLessThanOrEqual(p.axisY);
      expect(p.price.x).toBe(LEFT_PAD);
    }
  });
});
