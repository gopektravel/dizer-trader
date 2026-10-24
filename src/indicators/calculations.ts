import type { CandleBar } from '../types/marketData';
import { bucketBar, etDayKey, etWall, ET_TIME_ZONE, type SessionSnapshot } from './session';
import type { AtrSmoothing, IndicatorSettings } from './settings';

export interface PriceAtTime {
  price: number;
  barTs: number;
  source?: string;
}

export interface VwapPoint {
  value: number;
  barTs: number;
  source?: string;
}

export interface VwapCalculation {
  value: number;
  points: VwapPoint[];
  volume: number;
  lastBarTs: number;
  source?: string;
}

export interface VwapSessionHistory extends VwapCalculation {
  tradingDayKey: string;
}

export interface AtrCalculation {
  value: number;
  period: number;
  smoothing: AtrSmoothing;
  timeframe: CandleBar['timeframe'];
  lastBarTs: number;
  source?: string;
}

export interface RvolCalculation {
  value: number;
  sessionVolume: number;
  averageDailyVolume: number;
  daysUsed: number;
  lastDailyBarTs: number;
}

export interface SessionCalculations {
  vwap: VwapCalculation | null;
  /** Per-ET-day VWAP curves for historical chart navigation; each resets at 04:00 ET. */
  vwapHistory: VwapSessionHistory[];
  atr: AtrCalculation | null;
  rvol: RvolCalculation | null;
  hod: PriceAtTime | null;
  lod: PriceAtTime | null;
  premarketHigh: PriceAtTime | null;
  premarketLow: PriceAtTime | null;
  sessionVolume: number;
  lastSessionBarTs: number | null;
}

function validBar(bar: CandleBar): boolean {
  return Number.isFinite(bar.timestamp) &&
    Number.isFinite(bar.open) && Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) && Number.isFinite(bar.close) &&
    Number.isFinite(bar.volume) && bar.volume >= 0;
}

function extreme(bars: readonly CandleBar[], field: 'high' | 'low'): PriceAtTime | null {
  let picked: CandleBar | null = null;
  for (const bar of bars) {
    if (!picked || (field === 'high' ? bar.high > picked.high : bar.low < picked.low)) picked = bar;
  }
  return picked ? { price: picked[field], barTs: picked.timestamp, source: picked.source } : null;
}

/**
 * Cumulative session VWAP. Uses a provider's per-bar VWAP when supplied, otherwise
 * the OHLC typical price (H+L+C)/3 as a documented candle-level approximation.
 */
export function calculateVwap(bars: readonly CandleBar[]): VwapCalculation | null {
  const sorted = bars.filter(validBar).slice().sort((a, b) => a.timestamp - b.timestamp);
  let volumeSum = 0;
  let pvSum = 0;
  const points: VwapPoint[] = [];
  for (const bar of sorted) {
    if (bar.volume <= 0) continue;
    const price = Number.isFinite(bar.vwap) ? bar.vwap! : (bar.high + bar.low + bar.close) / 3;
    volumeSum += bar.volume;
    pvSum += price * bar.volume;
    points.push({ value: pvSum / volumeSum, barTs: bar.timestamp, source: bar.source });
  }
  if (volumeSum <= 0 || points.length === 0) return null;
  const lastPoint = points[points.length - 1];
  return { value: pvSum / volumeSum, points, volume: volumeSum, lastBarTs: lastPoint.barTs, source: lastPoint.source };
}

/** Calculate isolated 04:00–20:00 ET VWAP curves for every session represented in bars. */
export function calculateVwapHistory(
  bars: readonly CandleBar[],
  timeZone: string = ET_TIME_ZONE,
  holidays: ReadonlySet<string> = new Set()
): VwapSessionHistory[] {
  const byDay = new Map<string, CandleBar[]>();
  for (const bar of bars) {
    if (!validBar(bar)) continue;
    const wall = etWall(bar.timestamp, timeZone);
    if (wall.weekday === 0 || wall.weekday === 6) continue;
    const dayKey = etDayKey(bar.timestamp, timeZone);
    if (holidays.has(dayKey)) continue;
    const minute = wall.hour * 60 + wall.minute;
    if (minute < 4 * 60 || minute >= 20 * 60) continue;
    const list = byDay.get(dayKey) ?? [];
    list.push(bar);
    byDay.set(dayKey, list);
  }
  const history: VwapSessionHistory[] = [];
  for (const [tradingDayKey, dayBars] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const calculated = calculateVwap(dayBars);
    if (calculated) history.push({ tradingDayKey, ...calculated });
  }
  return history;
}

/**
 * Standard True Range ATR. Simple mode uses the arithmetic mean of the last `period`
 * true ranges. Wilder mode seeds with that mean and applies Wilder's recursive average.
 * Requires at least `period + 1` bars to form `period` true ranges.
 */
export function calculateAtr(
  bars: readonly CandleBar[],
  period: number,
  smoothing: AtrSmoothing,
  timeframe: CandleBar['timeframe']
): AtrCalculation | null {
  if (!Number.isInteger(period) || period <= 0) return null;
  const sorted = bars.filter(validBar).slice().sort((a, b) => a.timestamp - b.timestamp);
  if (sorted.length < period + 1) return null;
  const trueRanges: number[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const bar = sorted[i];
    const prevClose = sorted[i - 1].close;
    trueRanges.push(Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose)));
  }
  if (trueRanges.length < period) return null;
  const tail = trueRanges.slice(-period);
  let value: number;
  if (smoothing === 'simple') {
    value = tail.reduce((sum, tr) => sum + tr, 0) / period;
  } else {
    // Seed from the earliest available period, then Wilder-smooth all newer TRs.
    value = trueRanges.slice(0, period).reduce((sum, tr) => sum + tr, 0) / period;
    for (let i = period; i < trueRanges.length; i += 1) {
      value = (value * (period - 1) + trueRanges[i]) / period;
    }
  }
  const last = sorted[sorted.length - 1];
  return { value, period, smoothing, timeframe, lastBarTs: last.timestamp, source: last.source };
}

/**
 * RVOL default definition: today's regular-session volume divided by the mean daily
 * volume of up to the most recent `windowDays` completed daily bars. Missing history
 * produces null rather than a fabricated denominator.
 */
export function calculateRvol(
  dailyBars: readonly CandleBar[],
  currentDayKey: string,
  sessionVolume: number,
  timeZone: string,
  windowDays: number,
  dayKeyForTimestamp: (ts: number, tz: string) => string
): RvolCalculation | null {
  if (!Number.isInteger(windowDays) || windowDays <= 0) return null;
  const completed = dailyBars
    .filter((bar) => validBar(bar) && dayKeyForTimestamp(bar.timestamp, timeZone) < currentDayKey && bar.volume > 0)
    .slice()
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, windowDays);
  if (completed.length === 0) return null;
  const averageDailyVolume = completed.reduce((sum, bar) => sum + bar.volume, 0) / completed.length;
  if (!Number.isFinite(averageDailyVolume) || averageDailyVolume <= 0) return null;
  const lastDailyBarTs = Math.max(...completed.map((bar) => bar.timestamp));
  return {
    value: sessionVolume / averageDailyVolume,
    sessionVolume,
    averageDailyVolume,
    daysUsed: completed.length,
    lastDailyBarTs,
  };
}

/** Pure intraday indicator calculation for a single symbol and session snapshot. */
export function calculateSessionIndicators(
  bars1m: readonly CandleBar[],
  atrBars: readonly CandleBar[],
  dailyBars: readonly CandleBar[],
  session: SessionSnapshot,
  settings: IndicatorSettings,
  dayKeyForTimestamp: (ts: number, tz: string) => string
): SessionCalculations {
  const buckets = new Map<'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS', CandleBar[]>();
  buckets.set('PRE_MARKET', []);
  buckets.set('REGULAR', []);
  buckets.set('AFTER_HOURS', []);
  for (const bar of bars1m) {
    if (!validBar(bar)) continue;
    const bucket = bucketBar(bar.timestamp, session);
    if (bucket !== 'EXCLUDED') buckets.get(bucket)!.push(bar);
  }
  for (const bars of buckets.values()) bars.sort((a, b) => a.timestamp - b.timestamp);

  const premarketBars = buckets.get('PRE_MARKET')!;
  const regularBars = buckets.get('REGULAR')!;
  const afterHoursBars = buckets.get('AFTER_HOURS')!;
  const extendedBars = [...premarketBars, ...regularBars, ...afterHoursBars];
  const sessionVolume = regularBars.reduce((sum, bar) => sum + bar.volume, 0);
  const vwapBars = settings.vwap.sessionWindow === 'regular' ? regularBars : extendedBars;
  const extremeBars = settings.hodLod.includeExtended ? extendedBars : regularBars;
  const lastSessionBarTs = extendedBars.reduce<number | null>((last, bar) => last === null ? bar.timestamp : Math.max(last, bar.timestamp), null);

  return {
    vwap: calculateVwap(vwapBars),
    vwapHistory: calculateVwapHistory(bars1m, session.timeZone, settings.session.holidays),
    atr: calculateAtr(atrBars, settings.atr.period, settings.atr.smoothing, settings.atr.timeframe),
    rvol: calculateRvol(dailyBars, session.tradingDayKey, sessionVolume, session.timeZone, settings.rvol.windowDays, dayKeyForTimestamp),
    hod: extreme(extremeBars, 'high'),
    lod: extreme(extremeBars, 'low'),
    premarketHigh: extreme(premarketBars, 'high'),
    premarketLow: extreme(premarketBars, 'low'),
    sessionVolume,
    lastSessionBarTs,
  };
}
