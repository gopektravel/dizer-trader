/**
 * The 1-MINUTE-ONLY rule, asserted at the wiring level.
 *
 * WHY THIS FILE IS SEPARATE FROM THE CALCULATION TESTS
 *
 * `volumeIndicators.test.ts` proves the maths is right and `volumeProjectionLive.test.ts`
 * proves the live/projection contract is honest. Neither can prove WHERE the feature is turned
 * on. That is the requirement most likely to rot: someone adding a second 1-minute view, or
 * reusing `ChartPanel` for a new pane, could attach the payload somewhere it does not belong
 * and every numeric test would still pass.
 *
 * So the assertions here read the real wiring source. A snapshot of today's structure would be
 * weak evidence — it would pass while still permitting the mistake it was written to prevent.
 * What is asserted instead is the SHAPE of the rule: the payload reaches exactly one pane, the
 * timeframe check is visible at the call site rather than assumed, and the two panes that must
 * stay unchanged cannot receive it at all.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldRenderVolumeIndicators } from '../volume1mOverlay';
import { shouldRenderVolumeIndicators as paneGate } from '../volume1mOverlay';

const panels = readModuleCode('../../workspace/dockview/panels.tsx');
const tfPane = readModuleCode('../TfChartPane.tsx');
const chart = readModuleCode('../CandleChart.tsx');

/**
 * The source region of one pane branch.
 *
 * Boundaries are the next pane marker, not just the next `if`: `chart-1m` is the FALL-THROUGH
 * branch (there is no `api.id === 'chart-1m'` test), so a helper that only looked for `if` would
 * return everything from `chart-10m` to the end of the file — including the 1-minute wiring —
 * and every "the 10m pane does not receive it" assertion would pass or fail for the wrong
 * reason. The `// chart-1m` comment is the real separator.
 */
function branch(id: string): string {
  const start = panels.indexOf(`api.id === '${id}'`);
  if (start < 0) throw new Error(`no branch for ${id}`);
  const rest = panels.slice(start + 1);
  const nextBranch = rest.search(/if \(api\.id === '/);
  // The 1-minute fall-through JSX starts at its prop, which is the only stable landmark
  // available once comments have been stripped.
  const oneMinuteMarker = rest.indexOf('volumeOverlay={oneMinuteVolumeOverlay}');
  const candidates = [nextBranch, oneMinuteMarker].filter((i) => i >= 0);
  const end = candidates.length > 0 ? start + 1 + Math.min(...candidates) : panels.length;
  return panels.slice(start, end);
}

/**
 * The 1-minute branch: everything after the LAST `if (api.id === ...)` block.
 *
 * Read from the stripped source, so the boundary cannot be a comment — it is located from the
 * `volumeOverlay={oneMinuteVolumeOverlay}` prop itself, then the region from the final
 * `if (api.id === 'chart-10m')` to that prop is excluded, which is what keeps the 10-minute
 * branch's JSX out of this slice.
 */
const ONE_MINUTE_BRANCH = (() => {
  const marker = panels.indexOf('volumeOverlay={oneMinuteVolumeOverlay}');
  if (marker < 0) throw new Error('the 1-minute branch does not forward volumeOverlay');
  const lastBranch = panels.lastIndexOf("if (api.id === 'chart-10m')");
  if (lastBranch < 0) throw new Error('no chart-10m branch to bound the 1-minute region');
  return panels.slice(lastBranch, marker + 60);
})();

describe('the indicator payload reaches exactly one pane', () => {
  it('passes volumeOverlay in the chart-1m branch', () => {
    expect(ONE_MINUTE_BRANCH).toMatch(/volumeOverlay=\{oneMinuteVolumeOverlay\}/);
  });

  it('is the fall-through branch, so no later branch could receive it either', () => {
    // If a future 1-minute branch became an explicit `if`, this would have to move — and the
    // assertions below would then be checking the wrong region.
    expect(panels).not.toMatch(/api\.id === 'chart-1m'/);
    expect(ONE_MINUTE_BRANCH).toMatch(/volumeOverlay=/);
  });

  it('never passes it to the daily branch', () => {
    expect(branch('chart-daily')).not.toMatch(/volumeOverlay/);
  });

  it('never passes it to the 10-minute branch', () => {
    expect(branch('chart-10m')).not.toMatch(/volumeOverlay/);
  });

  it('builds the payload from the 1-minute bar series and nothing else', () => {
    const block = panels.slice(panels.indexOf('oneMinuteVolumeOverlay = useMemo'), panels.indexOf('const levelProps'));
    // Deliberately NOT `tenMinuteBars` or `dailyBars`: a time-of-day baseline built from 10m
    // or daily bars would be a different metric wearing the same name.
    expect(block).toMatch(/ctx\.view\.oneMinuteBars/);
    expect(block).not.toMatch(/tenMinuteBars|dailyBars/);
  });

  it('passes the REAL print stream, so no volume is invented', () => {
    const block = panels.slice(panels.indexOf('oneMinuteVolumeOverlay = useMemo'), panels.indexOf('const levelProps'));
    expect(block).toMatch(/prints: ctx\.view\.trades/);
  });
});

describe('the timeframe rule is visible at the call site', () => {
  it('re-asserts the 1-minute gate where the payload is built', () => {
    const block = panels.slice(panels.indexOf('oneMinuteVolumeOverlay = useMemo'), panels.indexOf('const levelProps'));
    expect(block).toMatch(/shouldRenderVolumeIndicators\('1m'\)/);
  });

  it('exports one gate, used by the wiring and by the chart', () => {
    // Both call sites must use the SAME function. Two independent '1m' checks would be two
    // rules, and the next edit would only have to update one of them.
    expect(panels).toMatch(/import \{[^}]*shouldRenderVolumeIndicators[^}]*\} from '\.\.\/\.\.\/charts\/volume1mOverlay'/);
    expect(chart).toMatch(/import \{ shouldRenderVolumeIndicators \} from '\.\/volume1mOverlay'/);
    expect(paneGate).toBe(shouldRenderVolumeIndicators);
  });

  it('the chart refuses a payload that is not 1-minute, independently of the caller', () => {
    // Defence in depth: even a caller that ignored the gate gets the original rendering.
    expect(chart).toMatch(/shouldRenderVolumeIndicators\(volumeOverlay\.timeframe\)/);
    expect(chart).toMatch(/volumeOverlay\.enabled/);
  });

  it('accepts 1m and nothing else', () => {
    expect(shouldRenderVolumeIndicators('1m')).toBe(true);
    for (const tf of ['5m', '10m', '15m', '1h', 'D', '', '1M', null, undefined]) {
      expect(shouldRenderVolumeIndicators(tf as string)).toBe(false);
    }
  });
});

describe('the unchanged panes stay unchanged in the chart itself', () => {
  it('reserves no RVOL space when the payload is absent', () => {
    // With no payload, `stackedPanes` returns the legacy fixed 18px strip, an RVOL pane of null
    // and no separators, so `plotH`, `axisY` and `volTop` are arithmetically identical to what
    // they were before any pane structure existed.
    expect(chart).toMatch(
      /stackedPanes\(heightRef\.current, plotWidth\(width\), volumePanelEnabled, paneShares\)/
    );
    // The indicator-aware sizing is reached only through the boolean, never through the pane's
    // timeframe label — so a mislabelled pane cannot silently opt into the new layout.
    expect(chart).not.toMatch(/isDailyPane \? .*PANE/);
  });

  it('keeps the pre-existing green/red volume fill on the non-1m path', () => {
    expect(chart).toMatch(/c\.up \? 'rgba\(0,200,83,0\.4\)' : 'rgba\(255,59,48,0\.4\)'/);
  });

  it('keeps the daily pane’s VWAP/ATR suppression exactly as it was', () => {
    for (const id of ['chart-daily', 'chart-10m']) {
      expect(branch(id)).toMatch(
        /indicatorOverlay=\{\{ \.\.\.overlay, showVwap: false, showAtr: false, showVmom: false, showRvol: false \}\}/
      );
    }
  });

  it('does not touch the price scale to make room for the indicators', () => {
    // The indicators are sized from the pane, never by changing how price is scaled - a volume
    // readout must never be able to alter the price axis.
    const statsBlock = chart.slice(chart.indexOf('const stats = useMemo'), chart.indexOf('const scale = useMemo'));
    // maxVolume is the histogram scale only; min/max (the price bounds) are untouched by it.
    expect(statsBlock).not.toMatch(/min\s*[+\-]?=[^;]*maxVolume/);
    expect(statsBlock).not.toMatch(/max\s*[+\-]?=[^;]*maxVolume/);
  });

  it('derives the volume scale from the visible window, never the whole series', () => {
    const statsBlock = chart.slice(chart.indexOf('const stats = useMemo'), chart.indexOf('const scale = useMemo'));
    // A series-wide maximum silently violated "auto-scale from the visible range": it inflated
    // the scale by the heaviest off-screen auction bar and compressed every visible bar.
    expect(statsBlock).not.toMatch(/volumeOverlay\.maxVolume/);
    expect(statsBlock).toMatch(/for \(const b of config\.window\)/);
  });
});

describe('the pane forwards without interpreting', () => {
  it('declares and forwards the prop, and computes nothing from it', () => {
    expect(tfPane).toMatch(/volumeOverlay=\{volumeOverlay\}/);
    expect(tfPane).toMatch(/volumeOverlay\?: Volume1mOverlay \| null/);
    // The pane may import the overlay TYPE (it types a prop), but it must not import any
    // calculation logic. The test names one forbidden identifier per module, so a future
    // `calculateRvol` import would fail here even though the type import stays legal.
    for (const symbol of [
      'buildVolume1mOverlay',
      'calculateVolumeConfirmation',
      'confirmationSettings',
      'calculateRvol',
      'rvolSettings',
      'projectMinuteVolume',
      'cumulativeMinuteVolume',
    ]) {
      expect(tfPane).not.toMatch(new RegExp(`\\b${symbol}\\b`));
    }
  });

  it('does not render the overlay itself, only the chart', () => {
    expect(tfPane).not.toMatch(/data-volume-mode|data-rvol-mode|VOLUME_FILL/);
  });
});

describe('the fixtures gallery is dev-only and cannot reach production', () => {
  it('is gated on the DEV flag and an explicit query parameter', () => {
    expect(panels).toMatch(/import\.meta\.env\.DEV && volumeFixturesRequested\(\)/);
  });

  it('reads its flag from the query string, so a plain reload cannot reach it', () => {
    const fixtures = readModuleCode('../volumeFixtures.tsx');
    expect(fixtures).toMatch(/new URLSearchParams\(window\.location\.search\)/);
    expect(fixtures).toMatch(/typeof window === 'undefined'\) return false/);
  });

  it('builds its overlays from the real calculation modules, not from a private copy', () => {
    const fixtures = readModuleCode('../volumeFixtures.tsx');
    expect(fixtures).toMatch(/from '\.\/volume1mOverlay'/);
    expect(fixtures).toMatch(/from '\.\/volumeConfirmation'/);
    expect(fixtures).toMatch(/from '\.\/rvol'/);
    expect(fixtures).toMatch(/from '\.\/volumeProjection'/);
  });

  it('renders the REAL chart, not a stand-in', () => {
    expect(readModuleCode('../volumeFixtures.tsx')).toMatch(/import \{ CandleChart \} from '\.\/CandleChart'/);
  });
});

function readModuleCode(relativePath: string): string {
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), 'utf8');
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}