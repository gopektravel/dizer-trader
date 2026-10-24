/**
 * Paper Party — premarket availability reporting (UI-perfection pass)
 *
 * The three charts must show every REAL premarket candle, in every session state.
 * The chart viewport can only guarantee that if it always spans at least one full
 * extended-hours session (04:00-20:00 ET) plus margin; that guarantee lives in
 * `panels.tsx` (`CHART_SESSION_SLOTS`). This module answers the companion
 * question the user actually asks: "are there premarket candles in here at all?"
 *
 * HONESTY RULES (this is the whole point of the module):
 *  - It COUNTS bars that are present. It never synthesizes, gaps, back-fills or
 *    estimates a bar. A count of 0 means the feed genuinely supplied none, and the
 *    UI says "NO PRE DATA" rather than drawing a plausible-looking empty session.
 *  - Only the NEWEST ET day present in the series is reported, because that is the
 *    day a trader is looking at. Older days stay visible in the chart but do not
 *    inflate the badge.
 *  - Daily bars are session-aggregated: a daily candle has no intraday premarket
 *    segment, so a daily series reports zero premarket bars. That is a true answer,
 *    not a gap in the implementation.
 *
 * Pure functions over already-loaded bars. No provider, no subscription, no clock
 * read — everything is derived from the data handed in, so the badge can never
 * disagree with what is actually drawn.
 */

import { ET_TIME_ZONE, etWall } from '../../indicators/session';
import type { CandleBar } from '../../types/marketData';

/** Minutes-from-midnight ET bounds of the pre-market session. */
const PREMARKET_START_MIN = 4 * 60; // 04:00 ET
const PREMARKET_END_MIN = 9 * 60 + 30; // 09:30 ET

export interface PremarketReport {
  /** ET date (YYYY-MM-DD) of the newest day present in the series; '' when empty. */
  etDayKey: string;
  /** Count of REAL premarket bars present for that day. 0 = the feed supplied none. */
  barCount: number;
  /** Index of the first premarket bar in the series, or null when there are none. */
  firstIndex: number | null;
  /** Index of the first regular-hours bar for that day, or null when there are none. */
  regularOpenIndex: number | null;
}

const EMPTY_REPORT: PremarketReport = {
  etDayKey: '',
  barCount: 0,
  firstIndex: null,
  regularOpenIndex: null,
};

/** 'YYYY-MM-DD' for an ET instant. */
function etDateKey(ts: number): string {
  const wall = etWall(ts, ET_TIME_ZONE);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${wall.year}-${p2(wall.month)}-${p2(wall.day)}`;
}

/** Minutes from ET midnight for an instant. */
function etMinutes(ts: number): number {
  const wall = etWall(ts, ET_TIME_ZONE);
  return wall.hour * 60 + wall.minute;
}

/** True when this instant sits inside the 04:00-09:30 ET pre-market window. */
export function isPremarketInstant(ts: number): boolean {
  const minutes = etMinutes(ts);
  return minutes >= PREMARKET_START_MIN && minutes < PREMARKET_END_MIN;
}

/** True when this instant sits inside the 09:30-16:00 ET regular session. */
export function isRegularInstant(ts: number): boolean {
  const minutes = etMinutes(ts);
  return minutes >= PREMARKET_END_MIN && minutes < 16 * 60;
}

/**
 * Report the real pre-market content of the newest ET day in `bars`.
 *
 * Ordering is irrelevant: the newest day is chosen by the maximum ET date key, not
 * by array position, so a buffer that is not perfectly sorted still reports the
 * truth. Duplicate timestamps are counted once per array entry, which mirrors what
 * the chart draws.
 */
export function reportPremarket(bars: readonly CandleBar[]): PremarketReport {
  if (bars.length === 0) return EMPTY_REPORT;

  let newestKey = '';
  for (const bar of bars) {
    const key = etDateKey(bar.timestamp);
    if (key > newestKey) newestKey = key;
  }
  if (newestKey === '') return EMPTY_REPORT;

  let barCount = 0;
  let firstIndex: number | null = null;
  let regularOpenIndex: number | null = null;

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    if (etDateKey(bar.timestamp) !== newestKey) continue;
    if (isPremarketInstant(bar.timestamp)) {
      if (firstIndex === null) firstIndex = index;
      barCount += 1;
    } else if (regularOpenIndex === null && isRegularInstant(bar.timestamp)) {
      regularOpenIndex = index;
    }
  }

  return { etDayKey: newestKey, barCount, firstIndex, regularOpenIndex };
}

/** Compact, honest badge text for the chart header. */
export function premarketBadgeText(report: PremarketReport): string {
  if (report.etDayKey === '') return 'NO DATA';
  if (report.barCount === 0) return 'NO PRE DATA';
  return `PRE ${report.barCount}`;
}
