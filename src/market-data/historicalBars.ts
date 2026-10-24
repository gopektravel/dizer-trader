import type { CandleBar } from '../types/marketData';
import type { HistoricalRequestStatusValue } from './MarketDataProvider';
import {
  AFTER_HOURS_CLOSE,
  compileHolidays,
  etWall,
  etWallToMs,
  ET_TIME_ZONE,
  PREMARKET_OPEN,
  sessionFor
} from '../indicators/session';

/** Ten complete extended-hours sessions are at most 9,600 one-minute slots (04:00–20:00). */
export const HISTORICAL_1M_TRADING_DAYS = 10;
export const HISTORICAL_1M_MAX_BARS = 10_000;
/** Leave room for weekends/holidays before limiting the returned newest bars. */
export const HISTORICAL_1M_CALENDAR_LOOKBACK_DAYS = 21;
/**
 * Fast-seed window: a fresh ticker paints from ONE small recent request instead of
 * waiting for a full 21-day backfill. The window bounds the payload (the 10k limit is a
 * ceiling that never truncates a 3-day range; Webull's count-based endpoint clamps
 * server-side regardless).
 */
export const HISTORICAL_1M_FAST_CALENDAR_DAYS = 3;

const KNOWN_HOLIDAYS = compileHolidays();
const MIN_PM_COVERAGE_DAYS = Math.ceil(HISTORICAL_1M_TRADING_DAYS / 2);
const MIN_AH_COVERAGE_DAYS = Math.ceil(HISTORICAL_1M_TRADING_DAYS / 2);

// Honest expected minute-slot baselines per ET trading day.
const PM_SLOTS = 330; // 04:00–09:30
const RTH_SLOTS = 390; // 09:30–16:00
const AH_SLOTS = 240; // 16:00–20:00
// A session day is only "usefully covered" when real bars fill a meaningful share of
// its minute slots (quiet minutes legitimately carry no trades). A date with one or two
// stray bars is NOT premarket/after-hours coverage.
const MIN_PM_DENSITY = 0.25;
const MIN_RTH_DENSITY = 0.5;
const MIN_AH_DENSITY = 0.25;
const MIN_PM_BARS = Math.ceil(PM_SLOTS * MIN_PM_DENSITY);
const MIN_RTH_BARS = Math.ceil(RTH_SLOTS * MIN_RTH_DENSITY);
const MIN_AH_BARS = Math.ceil(AH_SLOTS * MIN_AH_DENSITY);

export interface HistoricalBarsRequestWindow {
  startIso: string;
  endIso: string;
  limit: number;
}

export interface ExtendedHistorySummary {
  totalBars: number;
  tradingDates: number;
  earliestTimestamp: number | null;
  latestTimestamp: number | null;
  latestCompleteDate: string | null;
  latestCompleteDateBars: number;
  latestCompleteDateFirstTimestamp: number | null;
  latestCompleteDateLastTimestamp: number | null;
  latestCompleteDatePremarketBars: number;
  latestCompleteDateRegularBars: number;
  latestCompleteDateAfterHoursBars: number;
}

/** Summarize real 1m bars by ET date/session for runtime boundary diagnostics. */
export function summarizeExtendedHistory(
  bars: readonly CandleBar[],
  nowMs: number = Date.now()
): ExtendedHistorySummary {
  const dates = new Map<string, {
    bars: CandleBar[];
    premarket: number;
    regular: number;
    afterHours: number;
  }>();
  const usable = bars.filter((bar) => bar.timeframe === '1m' && Number.isFinite(bar.timestamp))
    .slice().sort((a, b) => a.timestamp - b.timestamp);
  for (const bar of usable) {
    const wall = etWall(bar.timestamp, ET_TIME_ZONE);
    const key = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    const entry = dates.get(key) ?? { bars: [], premarket: 0, regular: 0, afterHours: 0 };
    entry.bars.push(bar);
    const minute = wall.hour * 60 + wall.minute;
    if (minute >= 4 * 60 && minute < 9 * 60 + 30) entry.premarket += 1;
    else if (minute >= 9 * 60 + 30 && minute < 16 * 60) entry.regular += 1;
    else if (minute >= 16 * 60 && minute < 20 * 60) entry.afterHours += 1;
    dates.set(key, entry);
  }
  const today = etWall(nowMs, ET_TIME_ZONE);
  const todayKey = `${String(today.year).padStart(4, '0')}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
  const completeKeys = [...dates.keys()].filter((key) => key < todayKey).sort();
  const completeKey = completeKeys.length > 0 ? completeKeys[completeKeys.length - 1] : null;
  const complete = completeKey ? dates.get(completeKey)! : null;
  return {
    totalBars: usable.length,
    tradingDates: dates.size,
    earliestTimestamp: usable[0]?.timestamp ?? null,
    latestTimestamp: usable.length > 0 ? usable[usable.length - 1].timestamp : null,
    latestCompleteDate: completeKey,
    latestCompleteDateBars: complete?.bars.length ?? 0,
    latestCompleteDateFirstTimestamp: complete?.bars[0]?.timestamp ?? null,
    latestCompleteDateLastTimestamp: complete?.bars.length ? complete.bars[complete.bars.length - 1].timestamp : null,
    latestCompleteDatePremarketBars: complete?.premarket ?? 0,
    latestCompleteDateRegularBars: complete?.regular ?? 0,
    latestCompleteDateAfterHoursBars: complete?.afterHours ?? 0,
  };
}

/**
 * Shared ET stamp formatter. `Intl.DateTimeFormat` construction is expensive relative to
 * `format()`, and this summary stamps up to FOUR timestamps per call on the seed/write hot
 * path, so the formatter is built once instead of per stamp.
 */
export const ET_STAMP_FORMATTER = new Intl.DateTimeFormat('sv-SE', {
  timeZone: ET_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Compact, timezone-explicit summary shared by provider/manager/chart boundary logs. */
export function formatExtendedHistorySummary(bars: readonly CandleBar[], nowMs: number = Date.now()): string {
  const s = summarizeExtendedHistory(bars, nowMs);
  const stamp = (value: number | null) => value === null
    ? 'none'
    : ET_STAMP_FORMATTER.format(value).replace(' ', 'T') + ' ET';
  return `bars=${s.totalBars} dates=${s.tradingDates} first=${stamp(s.earliestTimestamp)} last=${stamp(s.latestTimestamp)} ` +
    `completeDate=${s.latestCompleteDate ?? 'none'} completeBars=${s.latestCompleteDateBars} ` +
    `completeFirst=${stamp(s.latestCompleteDateFirstTimestamp)} completeLast=${stamp(s.latestCompleteDateLastTimestamp)} ` +
    `complete(PRE/RTH/ATH)=${s.latestCompleteDatePremarketBars}/${s.latestCompleteDateRegularBars}/${s.latestCompleteDateAfterHoursBars}`;
}

/**
 * Array-index range for the LATEST LOADED ET date in the given series, used by the chart
 * FIT action (works for ANY single-timeframe series — 1m and the derived 10m alike,
 * since a bar's timestamp always belongs to its ET session date). FIT therefore shows
 * ONE loaded ET session (including whatever extended hours actually loaded for it —
 * premarket, RTH and after-hours bars) instead of every retained day at once.
 *
 * Stability contract (manual-QA requirement): the target is the most recent date that
 * currently carries bars — TODAY's in-progress session when present. A background
 * refresh (a deep backfill ADDING prior days, live bars APPENDING to the current day)
 * never changes which date is the target, so FIT stays stable across refreshes. Only a
 * genuinely newer session appearing in the data (the next ET trading day with bars — "a
 * legitimate new trading session") moves the target.
 */
export function latestCompleteEtDateRange(
  bars: readonly CandleBar[],
  _nowMs: number = Date.now()
): { date: string; start: number; count: number } | null {
  const keys = [...new Set(bars
    .filter((bar) => Number.isFinite(bar.timestamp))
    .map((bar) => {
      const wall = etWall(bar.timestamp, ET_TIME_ZONE);
      return `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    }))].sort();
  const date = keys[keys.length - 1];
  if (!date) return null;
  const indexes = bars.flatMap((bar, index) => {
    if (!Number.isFinite(bar.timestamp)) return [];
    const wall = etWall(bar.timestamp, ET_TIME_ZONE);
    const key = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    return key === date ? [index] : [];
  });
  const start = indexes[0];
  const last = indexes[indexes.length - 1];
  return start === undefined || last === undefined ? null : { date, start, count: last - start + 1 };
}

export interface HistoricalBarCoverage {
  provider: string;
  requestedTradingDays: number;
  /** Actual provider payload before the manager's ten-trading-day trim. */
  barCount: number;
  retainedBarCount: number;
  retainedTradingDays: number;
  retainedRegularDays: number;
  retainedPremarketDays: number;
  retainedAfterHoursDays: number;
  tradingDayKeys: string[];
  /**
   * Days with at least one real bar in that session (raw availability). For the
   * diagnostic report only — a day with one stray bar is NOT "covered".
   */
  regularDays: number;
  premarketDays: number;
  afterHoursDays: number;
  /**
   * Days whose session is USEFULLY covered per density thresholds (real bar count fills
   * a meaningful share of the session's minute slots). These drive `complete`/`score` so
   * AUTO ranks real coverage and never a handful of stray bars.
   */
  regularUsableDays: number;
  pmUsableDays: number;
  ahUsableDays: number;
  premarketBars: number;
  regularBars: number;
  afterHoursBars: number;
  /** Newest/oldest recognized ET-session bar timestamps (real delivery evidence). */
  earliestBarTs: number | null;
  latestBarTs: number | null;
  /** Newest/oldest present ET trading day keys (`YYYY-MM-DD`), for recency comparison. */
  latestTradingDay: string | null;
  earliestTradingDay: string | null;
  /**
   * Largest count of missing WEEKDAYS between two consecutive present trading days
   * (0 = contiguous). A larger value means a more broken series.
   */
  maxTradingDayGap: number;
  /**
   * D3: honest request status from the provider (`complete`/`partial`/`empty`/`fallback`/
   * `failed`). Undefined when the provider cannot report it. A degraded status must never be
   * treated as an ordinary full success.
   */
  requestStatus?: HistoricalRequestStatusValue;
  requestDetail?: string;
  /** Measured request duration for the fetch that produced this coverage, or null. */
  fetchDurationMs: number | null;
  complete: boolean;
  /** Comparable score for AUTO ranking; more recent sessions and ext-hour days win. */
  score: number;
  fetchedAtMs: number;
  attemptedProviders: string[];
  attemptErrors: string[];
  fallbackUsed: boolean;
}

/**
 * Floor a request-window start to the 04:00 ET pre-market open of the ET date it lands on.
 *
 * The lookback is a wall-clock subtraction, so `now - N days` lands at the CURRENT time of
 * day (e.g. 06:41 ET), not at midnight. That silently amputated the first ~2h40m of the
 * oldest included session: the window began at 06:41 ET, so the 04:00-06:41 pre-market was
 * never even requested. Measured live against Moomoo/OpenD: the window cursor was
 * `2026-09-25 06:27 ET` and the resulting session started at 06:28 ET with
 * `complete(PRE/RTH/ATH)=182/390/228` instead of the full `330/390/240`. This is a DATA
 * defect, provider-independent (all three providers pass this `startIso` straight to their
 * gateway), and it is invisible to any check that only counts bars or shades the bands.
 *
 * Flooring to the session open never truncates: it can only widen the request, and only by
 * the pre-market hours of the single oldest session, well inside `HISTORICAL_1M_MAX_BARS`.
 */
function flooredToSessionOpen(startMs: number): number {
  const wall = etWall(startMs, ET_TIME_ZONE);
  return etWallToMs(wall.year, wall.month, wall.day, PREMARKET_OPEN.hour, PREMARKET_OPEN.minute);
}

/** Request enough calendar time to naturally span about ten exchange trading days. */
export function historical1mRequestWindow(nowMs: number = Date.now()): HistoricalBarsRequestWindow {
  const endMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const rawStart = endMs - HISTORICAL_1M_CALENDAR_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const startMs = flooredToSessionOpen(rawStart);
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    limit: HISTORICAL_1M_MAX_BARS,
  };
}

/** Fast 1m seed window: just the most recent days, so the chart paints in one round-trip. */
export function historical1mFastRequestWindow(nowMs: number = Date.now()): HistoricalBarsRequestWindow {
  const endMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const rawStart = endMs - HISTORICAL_1M_FAST_CALENDAR_DAYS * 24 * 60 * 60 * 1000;
  const startMs = flooredToSessionOpen(rawStart);
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    limit: HISTORICAL_1M_MAX_BARS,
  };
}

/** Count weekdays STRICTLY between two `YYYY-MM-DD` keys (0 for Fri->Mon, 1 for Thu->Mon). */
export function missingWeekdaysBetween(aKey: string, bKey: string): number {
  const a = Date.parse(`${aKey}T00:00:00Z`);
  const b = Date.parse(`${bKey}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  let gap = 0;
  for (let t = a + 86_400_000; t < b; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) gap += 1;
  }
  return gap;
}

/**
 * Inspect actual normalized timestamps (never assumes bars were returned just because a
 * request succeeded). Bars are sparse by design: no per-minute count is fabricated.
 * "Covered" days require a useful bar DENSITY (see thresholds above); raw counts are
 * still reported for the diagnostic table.
 */
export function evaluateHistoricalBarCoverage(
  bars: readonly CandleBar[],
  provider: string,
  fetchedAtMs: number = Date.now(),
  attemptedProviders: readonly string[] = [provider]
): HistoricalBarCoverage {
  const dayBuckets = new Map<string, { pm: number; regular: number; ah: number }>();
  let premarketBars = 0;
  let regularBars = 0;
  let afterHoursBars = 0;
  let earliestBarTs: number | null = null;
  let latestBarTs: number | null = null;

  for (const bar of bars) {
    if (bar.timeframe !== '1m' || !Number.isFinite(bar.timestamp) || !Number.isFinite(bar.volume)) continue;
    const wall = etWall(bar.timestamp, ET_TIME_ZONE);
    if (wall.weekday === 0 || wall.weekday === 6) continue;
    const dayKey = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    if (KNOWN_HOLIDAYS.has(dayKey)) continue;
    const minute = wall.hour * 60 + wall.minute;
    if (minute < 4 * 60 || minute >= 20 * 60) continue;
    if (earliestBarTs === null || bar.timestamp < earliestBarTs) earliestBarTs = bar.timestamp;
    if (latestBarTs === null || bar.timestamp > latestBarTs) latestBarTs = bar.timestamp;
    const bucket = dayBuckets.get(dayKey) ?? { pm: 0, regular: 0, ah: 0 };
    if (minute >= 4 * 60 && minute < 9 * 60 + 30) {
      bucket.pm += 1;
      premarketBars += 1;
    } else if (minute >= 9 * 60 + 30 && minute < 16 * 60) {
      bucket.regular += 1;
      regularBars += 1;
    } else if (minute >= 16 * 60 && minute < 20 * 60) {
      bucket.ah += 1;
      afterHoursBars += 1;
    }
    dayBuckets.set(dayKey, bucket);
  }

  const tradingDayKeys = [...dayBuckets.keys()].sort();
  const latestTradingDay = tradingDayKeys.length > 0 ? tradingDayKeys[tradingDayKeys.length - 1] : null;
  const earliestTradingDay = tradingDayKeys.length > 0 ? tradingDayKeys[0] : null;
  let maxTradingDayGap = 0;
  for (let i = 1; i < tradingDayKeys.length; i++) {
    const gap = missingWeekdaysBetween(tradingDayKeys[i - 1], tradingDayKeys[i]);
    if (gap > maxTradingDayGap) maxTradingDayGap = gap;
  }
  const regularDays = [...dayBuckets.values()].filter((day) => day.regular > 0).length;
  const premarketDays = [...dayBuckets.values()].filter((day) => day.pm > 0).length;
  const afterHoursDays = [...dayBuckets.values()].filter((day) => day.ah > 0).length;
  const regularUsableDays = [...dayBuckets.values()].filter((day) => day.regular >= MIN_RTH_BARS).length;
  const pmUsableDays = [...dayBuckets.values()].filter((day) => day.pm >= MIN_PM_BARS).length;
  const ahUsableDays = [...dayBuckets.values()].filter((day) => day.ah >= MIN_AH_BARS).length;
  const dayScore = Math.min(regularUsableDays, HISTORICAL_1M_TRADING_DAYS) * 1_000;
  const extendedScore =
    Math.min(pmUsableDays, HISTORICAL_1M_TRADING_DAYS) * 120 +
    Math.min(ahUsableDays, HISTORICAL_1M_TRADING_DAYS) * 120;
  const barScore = Math.min(bars.length, HISTORICAL_1M_MAX_BARS) / HISTORICAL_1M_MAX_BARS;
  const complete =
    regularUsableDays >= HISTORICAL_1M_TRADING_DAYS &&
    pmUsableDays >= MIN_PM_COVERAGE_DAYS &&
    ahUsableDays >= MIN_AH_COVERAGE_DAYS;

  return {
    provider,
    requestedTradingDays: HISTORICAL_1M_TRADING_DAYS,
    barCount: bars.length,
    retainedBarCount: bars.length,
    retainedTradingDays: tradingDayKeys.length,
    retainedRegularDays: regularDays,
    retainedPremarketDays: premarketDays,
    retainedAfterHoursDays: afterHoursDays,
    tradingDayKeys,
    regularDays,
    premarketDays,
    afterHoursDays,
    regularUsableDays,
    pmUsableDays,
    ahUsableDays,
    premarketBars,
    regularBars,
    afterHoursBars,
    earliestBarTs,
    latestBarTs,
    latestTradingDay,
    earliestTradingDay,
    maxTradingDayGap,
    fetchDurationMs: null,
    complete,
    score: dayScore + extendedScore + barScore,
    fetchedAtMs,
    attemptedProviders: [...attemptedProviders],
    attemptErrors: [],
    fallbackUsed: false,
  };
}

/**
 * Freshness tolerance while a session is running: the newest 1m bar must be within this of
 * `now`. Two minutes is honest for a 1-minute bar over a REST round-trip without pretending
 * a genuinely stale feed is fresh.
 */
const FAST_ADEQUATE_LIVE_MAX_AGE_MS = 2 * 60 * 1000;

/**
 * Grace applied to session boundaries: a session that has been running (or has been closed)
 * for less than this cannot yet be expected to carry a newer bar than the previous session's
 * close, and the close itself is allowed this much slack against wall-clock drift.
 */
const FAST_ADEQUATE_FRESH_GRACE_MS = 3 * 60 * 1000;

/** Stable source filter for a single-provider 1m series; never blends known suppliers. */
export function barsFromSource(bars: readonly CandleBar[], source: string): CandleBar[] {
  return bars.filter((bar) => !bar.source || bar.source === source);
}

/**
 * Most recent 20:00 ET extended-hours close at or before `referenceMs`, walking back over
 * weekends and holidays. Used only to decide whether a delivered dataset is *recent*, never
 * to accept weaker coverage.
 */
function lastExtendedSessionCloseMs(referenceMs: number): number | null {
  const wall = etWall(referenceMs, ET_TIME_ZONE);
  const dayAnchor = Date.UTC(wall.year, wall.month - 1, wall.day);
  for (let back = 0; back <= 7; back += 1) {
    const day = new Date(dayAnchor - back * 86_400_000);
    const key = day.toISOString().slice(0, 10);
    const dow = day.getUTCDay();
    if (dow === 0 || dow === 6 || KNOWN_HOLIDAYS.has(key)) continue;
    const close = etWallToMs(
      Number(key.slice(0, 4)),
      Number(key.slice(5, 7)),
      Number(key.slice(8, 10)),
      AFTER_HOURS_CLOSE.hour,
      AFTER_HOURS_CLOSE.minute
    );
    if (close <= referenceMs) return close;
  }
  return null;
}

export interface FastPaintAdequacy {
  /**
   * True only when this dataset would be acceptable to PAINT RIGHT NOW as the canonical
   * series: it carries real bars, no request error, the most recent COMPLETE ET session is
   * usefully covered in all three sessions at the same density thresholds that drive
   * `coverage.complete`, and its newest bar is genuinely RECENT for the current moment.
   */
  adequate: boolean;
  /** Human-readable gate outcome for the runtime boundary log. */
  reason: string;
  /** Newest session in the payload that finished before `nowMs` (ET date), or null. */
  completeSessionDate: string | null;
  completeSessionPremarketBars: number;
  completeSessionRegularBars: number;
  completeSessionAfterHoursBars: number;
  newestBarTs: number | null;
  newestBarAgeMs: number | null;
}

/**
 * Fast-paint ADEQUACY: may the initial chart paint happen now, on this dataset alone?
 *
 * Why this exists at all: `coverage.complete` is the DEEP target (ten usable sessions plus
 * half-session premarket AND after-hours density) and can therefore NEVER be satisfied by the
 * three-calendar-day fast request window. Using it as the first-paint gate would make every
 * fast probe permanently inadequate and the optimization a no-op.
 *
 * Why it is not "first response wins": the gate reuses the SAME integrity thresholds as the
 * canonical winner selection, so a merely-fast-but-thin dataset cannot release the race. A
 * slow provider that returns a genuinely complete, fresh, valid recent dataset is what ends
 * the wait — never a quicker, worse reply. Adequacy is a SETTLEMENT TRIGGER ONLY: it never
 * selects the winner, and `pickHistoricalWinner` still ranks every settled outcome by
 * coverage first, so a fast-but-incomplete dataset can never beat a slightly slower adequate
 * one, and a late adequate straggler can never displace an already painted series.
 *
 * Freshness is judged against the CURRENT moment rather than wall-clock age, because the most
 * recent session legitimately ends at 20:00 ET: during an open session the newest bar must be
 * near-current, but a dataset ending at the last session close is correct and recent during
 * the pre-market open, a weekend, or a holiday. When the session has only just opened there is
 * a short grace period, since no bar can exist yet for the new session.
 */
export function evaluateFastPaintAdequacy(
  bars: readonly CandleBar[],
  nowMs: number = Date.now()
): FastPaintAdequacy {
  const usable = bars
    .filter((bar) => bar.timeframe === '1m' && Number.isFinite(bar.timestamp) && Number.isFinite(bar.volume))
    .sort((a, b) => a.timestamp - b.timestamp);
  const empty: FastPaintAdequacy = {
    adequate: false,
    reason: 'no 1m bars delivered',
    completeSessionDate: null,
    completeSessionPremarketBars: 0,
    completeSessionRegularBars: 0,
    completeSessionAfterHoursBars: 0,
    newestBarTs: null,
    newestBarAgeMs: null
  };
  if (usable.length === 0) return empty;

  const newestBarTs = usable[usable.length - 1].timestamp;
  const newestBarAgeMs = nowMs - newestBarTs;

  // --- FRESHNESS -------------------------------------------------------------
  // The floor the newest bar must reach to count as recent for this exact moment.
  let freshnessFloor: number;
  let freshnessReason: string;
  const snap = sessionFor(nowMs, { timeZone: ET_TIME_ZONE, holidays: KNOWN_HOLIDAYS });
  if (snap.phase === 'CLOSED') {
    const lastClose = lastExtendedSessionCloseMs(nowMs);
    freshnessFloor = lastClose === null ? newestBarTs - 1 : lastClose - FAST_ADEQUATE_FRESH_GRACE_MS;
    freshnessReason = `closed (last session close ${lastClose === null ? 'unknown' : ET_STAMP_FORMATTER.format(lastClose)})`;
  } else {
    const sessionStartMs =
      snap.phase === 'PRE_MARKET' ? snap.premarketOpenMs : snap.phase === 'REGULAR' ? snap.regularOpenMs : snap.regularCloseMs;
    // A session that has only just opened cannot have bars yet, so the previous session's
    // close is the honest floor; once it is running, the newest bar must be near-current.
    if (nowMs - sessionStartMs < FAST_ADEQUATE_FRESH_GRACE_MS) {
      const lastClose = lastExtendedSessionCloseMs(sessionStartMs);
      freshnessFloor = lastClose === null ? sessionStartMs - 1 : lastClose - FAST_ADEQUATE_FRESH_GRACE_MS;
      freshnessReason = `${snap.phase} just opened (previous session close floor)`;
    } else {
      freshnessFloor = nowMs - FAST_ADEQUATE_LIVE_MAX_AGE_MS;
      freshnessReason = `${snap.phase} running`;
    }
  }
  if (newestBarTs < freshnessFloor) {
    return {
      ...empty,
      reason: `stale: newest bar ${ET_STAMP_FORMATTER.format(newestBarTs)} is behind the ${freshnessReason} floor ${ET_STAMP_FORMATTER.format(freshnessFloor)}`,
      newestBarTs,
      newestBarAgeMs
    };
  }

  // --- MOST RECENT COMPLETE SESSION, USABLY COVERED IN ALL THREE SESSIONS ------
  const todayKey = `${String(etWall(nowMs, ET_TIME_ZONE).year)}-${String(etWall(nowMs, ET_TIME_ZONE).month).padStart(2, '0')}-${String(etWall(nowMs, ET_TIME_ZONE).day).padStart(2, '0')}`;
  const buckets = new Map<string, { pm: number; regular: number; ah: number }>();
  for (const bar of usable) {
    const wall = etWall(bar.timestamp, ET_TIME_ZONE);
    const key = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    if (key >= todayKey) continue; // today is in progress, not a complete session
    if (wall.weekday === 0 || wall.weekday === 6 || KNOWN_HOLIDAYS.has(key)) continue;
    const minute = wall.hour * 60 + wall.minute;
    if (minute < 4 * 60 || minute >= 20 * 60) continue;
    const bucket = buckets.get(key) ?? { pm: 0, regular: 0, ah: 0 };
    if (minute < 9 * 60 + 30) bucket.pm += 1;
    else if (minute < 16 * 60) bucket.regular += 1;
    else bucket.ah += 1;
    buckets.set(key, bucket);
  }
  const completeKeys = [...buckets.keys()].filter((key) => key < todayKey).sort();
  const completeKey = completeKeys.length > 0 ? completeKeys[completeKeys.length - 1] : null;
  if (completeKey === null) {
    return {
      ...empty,
      reason: `no COMPLETE ET session inside the payload (today=${todayKey}, sessions=${completeKeys.length})`,
      newestBarTs,
      newestBarAgeMs
    };
  }
  const bucket = buckets.get(completeKey)!;
  if (bucket.pm < MIN_PM_BARS || bucket.regular < MIN_RTH_BARS || bucket.ah < MIN_AH_BARS) {
    return {
      ...empty,
      reason:
        `latest complete session ${completeKey} is thin: ` +
        `pm=${bucket.pm}/${MIN_PM_BARS} rth=${bucket.regular}/${MIN_RTH_BARS} ah=${bucket.ah}/${MIN_AH_BARS}`,
      completeSessionDate: completeKey,
      completeSessionPremarketBars: bucket.pm,
      completeSessionRegularBars: bucket.regular,
      completeSessionAfterHoursBars: bucket.ah,
      newestBarTs,
      newestBarAgeMs
    };
  }

  return {
    adequate: true,
    reason: `adequate: complete session ${completeKey} pm/rth/ah=${bucket.pm}/${bucket.regular}/${bucket.ah}, fresh (${freshnessReason})`,
    completeSessionDate: completeKey,
    completeSessionPremarketBars: bucket.pm,
    completeSessionRegularBars: bucket.regular,
    completeSessionAfterHoursBars: bucket.ah,
    newestBarTs,
    newestBarAgeMs
  };
}

/**
 * DEEP enrichment adequacy: is this 21-day delivery worth KEEPING, or should the bounded
 * fallback walk the next eligible provider?
 *
 * Deliberately NOT `evaluateFastPaintAdequacy`. Freshness is a FIRST-PAINT concern — a deep
 * walk legitimately returns the most recent COMPLETE history, which ends at the last session
 * close and is therefore "old" by live-chart standards even when it is exactly what was
 * asked for. Reusing the fast freshness gate here would reject a perfectly good deep delivery
 * and send the scheduler on a pointless hunt through every other provider.
 *
 * Coverage is the right deep metric, and `coverage.complete` is precisely the deep target
 * (ten usable RTH sessions plus half-session premarket AND after-hours density), computed by
 * the SAME `evaluateHistoricalBarCoverage` the canonical winner uses. A provider that cannot
 * reach it is a genuine reason to try one more eligible source; a provider that reaches it
 * ends the walk.
 */
export function isDeepDeliveryAdequate(coverage: HistoricalBarCoverage): boolean {
  return coverage.barCount > 0 && coverage.complete;
}

/** Keep the newest N ET trading dates represented by real 04:00–20:00 bars. */
export function retainRecentTradingDays(
  bars: readonly CandleBar[],
  tradingDays: number = HISTORICAL_1M_TRADING_DAYS
): CandleBar[] {
  const eligible = bars.filter((bar) => {
    if (bar.timeframe !== '1m' || !Number.isFinite(bar.timestamp)) return false;
    const wall = etWall(bar.timestamp, ET_TIME_ZONE);
    if (wall.weekday === 0 || wall.weekday === 6) return false;
    const key = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    const minute = wall.hour * 60 + wall.minute;
    return !KNOWN_HOLIDAYS.has(key) && minute >= 4 * 60 && minute < 20 * 60;
  });
  const days = [...new Set(eligible.map((bar) => etDateKey(bar.timestamp)))].sort();
  const keep = new Set(days.slice(-Math.max(1, Math.floor(tradingDays))));
  return eligible.filter((bar) => keep.has(etDateKey(bar.timestamp))).sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Bounded chronological merge. Historical bars are inserted first; a later live bar
 * replaces the same timestamp. The cap bounds memory while retaining about ten full
 * extended-hours trading sessions.
 */
export function mergeBoundedMinuteBars(
  history: readonly CandleBar[],
  live: readonly CandleBar[],
  limit: number = HISTORICAL_1M_MAX_BARS,
  source?: string
): CandleBar[] {
  const cap = Math.max(1, Math.floor(limit));
  const byTimestamp = new Map<number, CandleBar>();
  for (const bar of history) {
    if (bar.timeframe === '1m' && (!source || !bar.source || bar.source === source)) byTimestamp.set(bar.timestamp, bar);
  }
  for (const bar of live) {
    if (bar.timeframe === '1m' && (!source || !bar.source || bar.source === source)) byTimestamp.set(bar.timestamp, bar);
  }
  const capped = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-cap);
  return retainRecentTradingDays(capped);
}

function etDateKey(timestamp: number): string {
  const wall = etWall(timestamp, ET_TIME_ZONE);
  return `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
}
