/**
 * Paper Party — Daily-chart current-day premarket candle
 *
 * During the CURRENT U.S. trading day's premarket session (04:00–09:30 America/New_York)
 * the DAILY chart shows ONE in-progress "today" candle built ONLY from today's real
 * premarket intraday (1m) bars:
 *
 *   open  = the first available real premarket bar's open
 *   high  = the highest real premarket high
 *   low   = the lowest real premarket low
 *   close = the latest real premarket close
 *   volume = the sum of the real premarket bar volumes
 *
 * Nothing is fabricated. With no real premarket bars the function returns null and the
 * chart keeps the provider's normal daily data. Outside PRE_MARKET — regular session,
 * after hours, weekends, holidays, overnight — it also returns null, so today's slot is
 * whatever the provider's normal daily behavior produces: there is never a second
 * synthetic candle, never a duplicate date, and never a separate after-hours candle.
 *
 * The result is tagged `intradayDerived: true`. The manager serves it to the Daily chart
 * only through `getDailyChartSeries`; `getDailyBars` never contains it, so strategy-engine
 * and indicator inputs (which read `getDailyBars`) remain provider truth.
 */

import type { CandleBar } from '../types/marketData';
import {
  ET_TIME_ZONE,
  compileHolidays,
  etDayKey,
  etWall,
  etWallToMs,
} from '../indicators/session';
import type { SessionOptions, SessionSnapshot } from '../indicators/session';

/** Session configuration for the DAILY display candle (ET + documented NYSE holidays). */
export const DEFAULT_CURRENT_DAY_SESSION_OPTIONS: SessionOptions = {
  timeZone: ET_TIME_ZONE,
  holidays: compileHolidays(),
};

/**
 * Build the in-progress current-day DAILY display candle for the DAILY chart from real
 * intraday bars, or null when today's real premarket data is unavailable or the session
 * phase is not PRE_MARKET (regular/after-hours/weekend/holiday → the normal daily data
 * takes over, so the 09:30 transition is a pure phase gate — nothing to clean up).
 */
export function deriveCurrentDayDisplayCandle(
  nowMs: number,
  session: SessionSnapshot,
  symbol: string,
  intradayBars: readonly CandleBar[]
): CandleBar | null {
  if (session.phase !== 'PRE_MARKET') return null;
  const tz = session.timeZone;
  const today = session.tradingDayKey;
  // Real bars for TODAY inside [premarket open, now]. Bars before 04:00 (overnight) are
  // NOT premarket; bars with future timestamps (clock skew) are excluded.
  const bars = intradayBars
    .filter(
      (b) =>
        etDayKey(b.timestamp, tz) === today &&
        b.timestamp >= session.premarketOpenMs &&
        b.timestamp <= nowMs
    )
    .sort((a, b) => a.timestamp - b.timestamp);
  if (bars.length === 0) return null;

  const first = bars[0];
  let high = first.high;
  let low = first.low;
  let volume = 0;
  for (const b of bars) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    volume += b.volume;
  }
  // Canonical daily timestamp: ET midnight of the trading day (matches the market-data
  // daily-bar convention such as Alpaca's). Index-scaled charts only need it to sort
  // after the previous day and to identify today's single slot by ET date key.
  const wall = etWall(nowMs, tz);
  const timestamp = etWallToMs(wall.year, wall.month, wall.day, 0, 0, tz);
  return {
    symbol,
    timeframe: 'D',
    timestamp,
    open: first.open,
    high,
    low,
    close: bars[bars.length - 1].close,
    volume,
    source: first.source,
    intradayDerived: true,
  };
}

/**
 * Compose the DAILY chart series: the provider's completed daily history with the current
 * trading day's slot REPLACED by the provisional derived candle when one exists.
 *
 * Exactly one bar per ET date — today's provider bar (if any) is dropped in favor of the
 * derived candle, every other bar is kept untouched (same references, never rebuilt from
 * intraday), and with no derived candle the series is returned unchanged.
 *
 * A PROVISIONAL CANDLE IS NOT A CHART. If the composition leaves NO completed history
 * behind it (the provider returned nothing, or only today's bar), the result is an empty
 * series rather than a single derived candle. That lone candle would render as a one-bar
 * "daily chart" masquerading as complete history; an empty series lets the pane show its
 * truthful loading/unavailable state instead. Nothing is fabricated either way.
 */
export function applyCurrentDayDisplayCandle(
  history: readonly CandleBar[],
  derived: CandleBar | null,
  session: SessionSnapshot
): CandleBar[] {
  if (derived === null) return [...history];
  const dayKey = session.tradingDayKey;
  const tz = session.timeZone;
  const out = history.filter((b) => etDayKey(b.timestamp, tz) !== dayKey);
  out.push(derived);
  const sorted = out.sort((a, b) => a.timestamp - b.timestamp);
  // Only a derived candle with no completed history behind it -> not a usable daily chart.
  const hasCompletedHistory = sorted.some((b) => b.intradayDerived !== true);
  return hasCompletedHistory ? sorted : [];
}