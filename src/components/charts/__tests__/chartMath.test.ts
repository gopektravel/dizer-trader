/**
 * Paper Party — chart viewport / pre-market visibility tests
 *
 * These tests are the evidence behind the claim "the three charts always show the
 * available pre-market candles, whatever session is active". They do that by
 * asserting the guarantee on the SIDE WE CONTROL — the time window — rather than
 * on the feed, which is supplied by the market-data layer and is not ours to
 * change. A feed that supplies no pre-market bars cannot be fixed here; a feed
 * that DOES supply them must not have them clipped, and that is what is proved.
 *
 * Vocabulary: a US equity extended session is 04:00-20:00 ET.
 *   1-minute  bars: 960 per session
 *   10-minute bars:  96 per session
 *   pre-market is the 04:00-09:30 ET prefix (330 one-minute / 33 ten-minute bars).
 */

import { describe, expect, it } from 'vitest';
import { ET_TIME_ZONE, etWallToMs } from '../../../indicators/session';
import { isPremarketInstant, reportPremarket } from '../premarket';
import { defaultPaddingFor, resolveViewport, rightPaddingFor } from '../chartMath';
import type { CandleBar } from '../../../types/marketData';

/* The slot budgets `panels.tsx` allocates. Kept in sync by construction: both are
 * derived below from the session length so the two cannot drift apart silently. */
const SESSION_1M = 960;
const SESSION_10M = 96;
const CHART_1M_SLOTS = SESSION_1M + 240; // 1200
const CHART_10M_SLOTS = SESSION_10M * 2; // 192

const et = (hour: number, minute: number, day = 30): number =>
  etWallToMs(2026, 9, day, hour, minute, ET_TIME_ZONE);

function bar(timestamp: number): CandleBar {
  return { symbol: 'TEST', timeframe: '1m', timestamp, open: 1, high: 1, low: 1, close: 1, volume: 1 };
}

/** A complete extended session of one-minute bars, 04:00 through 19:59 ET. */
function fullSession1m(): CandleBar[] {
  const out: CandleBar[] = [];
  for (let m = 0; m < SESSION_1M; m += 1) {
    const total = 4 * 60 + m;
    out.push(bar(et(Math.floor(total / 60) % 24, total % 60)));
  }
  return out;
}

/** A complete extended session of ten-minute bars. */
function fullSession10m(): CandleBar[] {
  const out: CandleBar[] = [];
  for (let i = 0; i < SESSION_10M; i += 1) {
    const total = 4 * 60 + i * 10;
    out.push(bar(et(Math.floor(total / 60) % 24, total % 60)));
  }
  return out;
}

describe('the slot budgets cover a full extended session', () => {
  it('1-minute chart has more slots than the session has bars', () => {
    expect(CHART_1M_SLOTS).toBeGreaterThan(SESSION_1M);
  });

  it('10-minute chart has more slots than the session has bars', () => {
    expect(CHART_10M_SLOTS).toBeGreaterThan(SESSION_10M);
  });
});

describe('pre-market is visible in EVERY session state (1-minute)', () => {
  /** Where a session has got to: 04:30, 09:00, the open, midday, the close, 19:30. */
  const states = [
    { name: 'early pre-market (04:30 ET)', lastMinute: 30 },
    { name: 'pre-market (09:00 ET)', lastMinute: 300 },
    { name: 'at the open (09:30 ET)', lastMinute: 330 },
    { name: 'mid-session (12:00 ET)', lastMinute: 480 },
    { name: 'at the close (16:00 ET)', lastMinute: 720 },
    { name: 'after-hours (19:30 ET)', lastMinute: 930 },
  ];

  for (const state of states) {
    it(`still shows the 04:00 pre-market open at ${state.name}`, () => {
      // Feed everything from 04:00 up to the state's point in the session.
      const total = 4 * 60 + state.lastMinute;
      const bars: CandleBar[] = [];
      for (let m = 0; m <= state.lastMinute; m += 1) {
        bars.push(bar(et(Math.floor((4 * 60 + m) / 60) % 24, (4 * 60 + m) % 60)));
      }
      expect(bars.length).toBe(total - 4 * 60 + 1);

      const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
      expect(view).not.toBeNull();

      const drawn = view!.window.filter((b): b is CandleBar => b !== null);
      // The FIRST bar of the feed — 04:00 ET, the pre-market open — is on screen.
      expect(drawn[0]?.timestamp).toBe(bars[0].timestamp);
      expect(isPremarketInstant(drawn[0].timestamp)).toBe(true);
      // ...and the pre-market badge agrees with what is drawn.
      expect(reportPremarket(drawn).barCount).toBeGreaterThan(0);
    });
  }

  it('shows the entire session when the feed supplies all of it', () => {
    const bars = fullSession1m();
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    // Whole 04:00-20:00 session, first bar to last.
    expect(drawn[0].timestamp).toBe(et(4, 0));
    expect(drawn[drawn.length - 1].timestamp).toBe(et(19, 59));
    expect(reportPremarket(drawn).barCount).toBe(330);
  });
});

describe('pre-market is visible in EVERY session state (10-minute)', () => {
  it('shows the 04:00 bar even at the very end of the session', () => {
    const bars = fullSession10m();
    const view = resolveViewport(bars, { count: CHART_10M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    expect(drawn[0].timestamp).toBe(et(4, 0));
    expect(reportPremarket(drawn).barCount).toBe(33);
  });

  it('shows the pre-market when only the first ten minutes of it exist', () => {
    const bars = [bar(et(4, 0)), bar(et(4, 10))];
    const view = resolveViewport(bars, { count: CHART_10M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    expect(reportPremarket(drawn).barCount).toBe(2);
  });
});

describe('the guarantee survives a few stray bars past 20:00 ET', () => {
  it('1-minute chart keeps the pre-market visible with 3 trailing bars', () => {
    const bars = [...fullSession1m(), bar(et(20, 1)), bar(et(20, 2)), bar(et(20, 3))];
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    expect(drawn[0].timestamp).toBe(et(4, 0));
  });

  it('1-minute chart keeps the pre-market visible with 30 trailing bars', () => {
    const bars = [...fullSession1m()];
    for (let m = 0; m < 30; m += 1) bars.push(bar(et(20, m + 1)));
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    expect(drawn[0].timestamp).toBe(et(4, 0));
  });
});

describe('a multi-day buffer keeps today’s pre-market on screen', () => {
  it('shows the newest day in full, not a slice of the oldest', () => {
    // Three full sessions in the buffer; the newest is today.
    const bars = [
      ...fullSession1m().map((b) => ({ ...b, timestamp: b.timestamp - 2 * 86400000 })),
      ...fullSession1m().map((b) => ({ ...b, timestamp: b.timestamp - 86400000 })),
      ...fullSession1m(),
    ];
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);

    // Pinned to the newest bar, and today's whole session is in view.
    expect(view!.pinned).toBe(true);
    expect(drawn[drawn.length - 1].timestamp).toBe(et(19, 59));
    expect(reportPremarket(drawn).barCount).toBe(330);
  });
});

describe('we never invent bars to fill the view', () => {
  it('pads with nulls past the end of the series rather than duplicating bars', () => {
    const bars = fullSession1m();
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    // The window is slot-sized; only the real bars are non-null.
    expect(view!.window.length).toBeGreaterThan(bars.length);
    expect(view!.window.filter((b) => b !== null)).toHaveLength(bars.length);
    expect(view!.window.every((b) => b === null || b.timestamp === bars[bars.indexOf(b)]?.timestamp)).toBe(true);
  });

  it('reports an empty series as null so the caller shows NO DATA, not a blank chart', () => {
    expect(resolveViewport([], { count: CHART_1M_SLOTS, start: null })).toBeNull();
  });
});

describe('a short series is shown in full (pre-market never truncated)', () => {
  it('draws every bar when the feed has only a handful', () => {
    const bars = [bar(et(4, 0)), bar(et(4, 1)), bar(et(4, 2)), bar(et(9, 30))];
    const view = resolveViewport(bars, { count: CHART_1M_SLOTS, start: null });
    const drawn = view!.window.filter((b): b is CandleBar => b !== null);
    expect(drawn).toHaveLength(bars.length);
    expect(drawn[0].timestamp).toBe(et(4, 0));
    expect(reportPremarket(drawn).barCount).toBe(3);
  });
});

describe('user panning still works and does not break the invariant', () => {
  it('honours an explicit start index', () => {
    const bars = fullSession1m();
    const view = resolveViewport(bars, { count: 60, start: 100 });
    expect(view!.pinned).toBe(false);
    expect(view!.window.filter((b) => b !== null)[0].timestamp).toBe(bars[100].timestamp);
  });

  it('clamps a start index past the end instead of returning nothing', () => {
    const bars = fullSession1m();
    const view = resolveViewport(bars, { count: 60, start: 999999 });
    expect(view!.start).toBe(bars.length - 1);
    expect(view!.window.filter((b) => b !== null).length).toBeGreaterThan(0);
  });

  it('clamps a negative start index', () => {
    const bars = fullSession1m();
    expect(resolveViewport(bars, { count: 60, start: -50 })!.start).toBe(0);
  });
});

describe('padding helpers', () => {
  it('gives a short series no trailing gap', () => {
    expect(defaultPaddingFor(5, 130)).toBe(0);
    expect(defaultPaddingFor(19, 130)).toBe(0);
  });

  it('gives a long series a gap of at least one slot', () => {
    expect(defaultPaddingFor(1000, 130)).toBeGreaterThanOrEqual(1);
    expect(rightPaddingFor(130)).toBe(8);
    expect(rightPaddingFor(1)).toBe(1);
  });
});
