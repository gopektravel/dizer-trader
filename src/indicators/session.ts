/**
 * Paper Party — Indicator Session Classifier (pure, non-React)
 *
 * US-equities session/phase logic for the indicator layer, expressed in Eastern Time
 * (America/New_York). Everything here is deterministic: given a wall-clock `nowMs` and
 * a session configuration, we return the same phase + absolute boundary timestamps.
 *
 * Phase model (ET, standard US equities conventions):
 *   - PRE_MARKET : 04:00 – 09:30
 *   - REGULAR    : 09:30 – 16:00
 *   - AFTER_HOURS: 16:00 – 20:00
 *   - CLOSED     : 20:00 – 04:00, all weekends, and NYSE holidays
 *
 * Honesty notes:
 *  - `tradingDayKey` is the ET calendar date of `now`. Indicator aggregations for the
 *    CURRENT trading day bucket bars under THESE boundaries, so previous-day bars can
 *    never leak into the current day's HOD/LOD/VWAP/PM H/L (see `bucketBar`).
 *  - The holiday table is a DOCUMENTED approximation through 2026 (a few half-day
 *    sessions like Christmas Eve are not handled); weekdays beyond the table are
 *    assumed open. It is configurable via `SessionOptions.holidays`.
 *  - DST is handled through `Intl` (Node/Chromium full-ICU); conversions between ET
 *    wall-clock times and absolute ms use a convergent fixed-point correction so that
 *    spring-forward/fall-back edges collapse to the correct instant.
 */

export const ET_TIME_ZONE = 'America/New_York';

export type SessionPhase = 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS' | 'CLOSED';

/** Where a bar falls relative to the current trading day's boundaries. */
export type SessionBarBucket = 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS' | 'EXCLUDED';

export const PREMARKET_OPEN = { hour: 4, minute: 0 };
export const REGULAR_OPEN = { hour: 9, minute: 30 };
export const REGULAR_CLOSE = { hour: 16, minute: 0 };
export const AFTER_HOURS_CLOSE = { hour: 20, minute: 0 };

/** A wall-clock time expressed in the session time zone. */
export interface EtWallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0=Sunday .. 6=Saturday (ET). */
  weekday: number;
}

export interface SessionOptions {
  timeZone: string;
  /** ET dates ('YYYY-MM-DD') on which the market is fully closed. */
  holidays: ReadonlySet<string>;
}

export interface SessionSnapshot {
  phase: SessionPhase;
  /** ET calendar date of `now`, e.g. '2026-09-26'. */
  tradingDayKey: string;
  timeZone: string;
  isWeekend: boolean;
  isHoliday: boolean;
  /** Absolute (ms) session boundaries for the current ET trading day. */
  premarketOpenMs: number;
  regularOpenMs: number;
  regularCloseMs: number;
  afterHoursCloseMs: number;
  /** Next regular-session open (CLOSED phase), or null while a session is live. */
  nextRegularOpenMs: number | null;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

const WALL_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function wallFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = WALL_FORMATTERS.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'long',
    });
    WALL_FORMATTERS.set(tz, formatter);
  }
  return formatter;
}

/** ET wall-clock fields (hour 0-23) of an absolute instant. */
export function etWall(ms: number, timeZone: string = ET_TIME_ZONE): EtWallTime {
  const cached = ET_WALL_CACHE.get(ms);
  if (cached !== undefined && cached.tz === timeZone) return cached.wall;
  const wall = computeEtWall(ms, timeZone);
  // Bounded memo. `etWall` is called thousands of times per overlay rebuild (once per bar, in
  // several modules) and `Intl.formatToParts` dominates that cost. The same timestamps recur on
  // every rebuild, so caching the parse collapses the repeated work to one lookup per timestamp.
  if (ET_WALL_CACHE.size >= ET_WALL_CACHE_MAX) ET_WALL_CACHE.clear();
  ET_WALL_CACHE.set(ms, { tz: timeZone, wall });
  return wall;
}

interface EtWallCacheEntry {
  tz: string;
  wall: EtWallTime;
}

/** Bounded cache of ET wall-clock parses. Cleared wholesale when it grows past the cap. */
const ET_WALL_CACHE = new Map<number, EtWallCacheEntry>();
const ET_WALL_CACHE_MAX = 60_000;

function computeEtWall(ms: number, timeZone: string): EtWallTime {
  const parts = wallFormatter(timeZone).formatToParts(new Date(ms));
  // Single pass over the parts instead of one `find` per field: this runs once per bar
  // on every coverage/retention pass (thousands of times per seed), so the repeated linear
  // scans were pure overhead. Field values are read exactly as before.
  let year = NaN;
  let month = NaN;
  let day = NaN;
  let hour = NaN;
  let minute = NaN;
  let weekday = -1;
  for (const part of parts) {
    switch (part.type) {
      case 'year': year = Number.parseInt(part.value, 10); break;
      case 'month': month = Number.parseInt(part.value, 10); break;
      case 'day': day = Number.parseInt(part.value, 10); break;
      case 'hour': hour = Number.parseInt(part.value, 10); break;
      case 'minute': minute = Number.parseInt(part.value, 10); break;
      case 'weekday': weekday = WEEKDAY_INDEX[part.value] ?? -1; break;
    }
  }
  return { year, month, day, hour, minute, weekday };
}

/** 'YYYY-MM-DD' ET calendar-day key of an absolute instant. */
export function etDayKey(ms: number, timeZone: string = ET_TIME_ZONE): string {
  const w = etWall(ms, timeZone);
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

/**
 * Convert an ET wall-clock time into an absolute Unix ms. Converges over a few
 * iterations because the ET offset depends on the (unknown) instant itself (DST).
 */
export function etWallToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string = ET_TIME_ZONE
): number {
  const targetWall = Date.UTC(year, month - 1, day, hour, minute);
  let utcMs = targetWall;
  for (let i = 0; i < 3; i += 1) {
    const w = etWall(utcMs, timeZone);
    const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
    utcMs += targetWall - naive;
    if (naive === targetWall) break;
  }
  return utcMs;
}

function nextTradingDayOpenMs(fromMs: number, opts: SessionOptions): number {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const today = etWall(fromMs, opts.timeZone);
  const todayKey = etDayKey(fromMs, opts.timeZone);
  const todayOpen = etWallToMs(today.year, today.month, today.day, REGULAR_OPEN.hour, REGULAR_OPEN.minute, opts.timeZone);
  if (
    today.weekday > 0 && today.weekday < 6 &&
    !opts.holidays.has(todayKey) && todayOpen > fromMs
  ) return todayOpen;

  let probe = fromMs + DAY_MS;
  for (let i = 0; i < 40; i += 1) {
    const w = etWall(probe, opts.timeZone);
    if (w.weekday > 0 && w.weekday < 6 && !opts.holidays.has(etDayKey(probe, opts.timeZone))) {
      return etWallToMs(w.year, w.month, w.day, REGULAR_OPEN.hour, REGULAR_OPEN.minute, opts.timeZone);
    }
    probe += DAY_MS;
  }
  return fromMs + DAY_MS;
}

/** Classify an absolute instant into the market phase + the day's session boundaries. */
export function sessionFor(nowMs: number, opts: SessionOptions): SessionSnapshot {
  const tz = opts.timeZone;
  const wall = etWall(nowMs, tz);
  const tradingDayKey = etDayKey(nowMs, tz);

  const isWeekend = wall.weekday === 0 || wall.weekday === 6;
  const isHoliday = !isWeekend && opts.holidays.has(tradingDayKey);

  const premarketOpenMs = etWallToMs(wall.year, wall.month, wall.day, PREMARKET_OPEN.hour, PREMARKET_OPEN.minute, tz);
  const regularOpenMs = etWallToMs(wall.year, wall.month, wall.day, REGULAR_OPEN.hour, REGULAR_OPEN.minute, tz);
  const regularCloseMs = etWallToMs(wall.year, wall.month, wall.day, REGULAR_CLOSE.hour, REGULAR_CLOSE.minute, tz);
  const afterHoursCloseMs = etWallToMs(wall.year, wall.month, wall.day, AFTER_HOURS_CLOSE.hour, AFTER_HOURS_CLOSE.minute, tz);

  const minutes = wall.hour * 60 + wall.minute;
  let phase: SessionPhase;
  if (isWeekend || isHoliday) {
    phase = 'CLOSED';
  } else if (minutes < PREMARKET_OPEN.hour * 60) {
    phase = 'CLOSED';
  } else if (minutes < REGULAR_OPEN.hour * 60 + REGULAR_OPEN.minute) {
    phase = 'PRE_MARKET';
  } else if (minutes < REGULAR_CLOSE.hour * 60) {
    phase = 'REGULAR';
  } else if (minutes < AFTER_HOURS_CLOSE.hour * 60) {
    phase = 'AFTER_HOURS';
  } else {
    phase = 'CLOSED';
  }

  return {
    phase,
    tradingDayKey,
    timeZone: tz,
    isWeekend,
    isHoliday,
    premarketOpenMs,
    regularOpenMs,
    regularCloseMs,
    afterHoursCloseMs,
    nextRegularOpenMs: phase === 'CLOSED' ? nextTradingDayOpenMs(nowMs, opts) : null,
  };
}

/**
 * Bucket a single bar timestamp against the current trading day's boundaries.
 * Bars from ANY other ET day (previous session, overnight, weekend, holiday) are
 * EXCLUDED so current-day indicators can never leak prior-day data.
 */
export function bucketBar(barTs: number, snap: SessionSnapshot): SessionBarBucket {
  if (etDayKey(barTs, snap.timeZone) !== snap.tradingDayKey) return 'EXCLUDED';
  if (barTs < snap.premarketOpenMs || barTs >= snap.afterHoursCloseMs) return 'EXCLUDED';
  if (barTs < snap.regularOpenMs) return 'PRE_MARKET';
  if (barTs < snap.regularCloseMs) return 'REGULAR';
  return 'AFTER_HOURS';
}

/**
 * NYSE full-day market holidays (US equities), as a documented approximation through
 * 2026. Weekdays beyond the table are assumed open. Configurable via SessionOptions.
 */
export const NYSE_HOLIDAYS_BY_YEAR: Record<number, readonly string[]> = {
  2025: [
    '2025-01-01', // New Year's Day (Wed)
    '2025-01-09', // National Day of Mourning for President Carter (Thu)
    '2025-01-20', // Martin Luther King Jr. Day (Mon)
    '2025-02-17', // Washington's Birthday (Mon)
    '2025-04-18', // Good Friday (Fri)
    '2025-05-26', // Memorial Day (Mon)
    '2025-06-19', // Juneteenth (Thu)
    '2025-07-04', // Independence Day (Fri)
    '2025-09-01', // Labor Day (Mon)
    '2025-11-27', // Thanksgiving (Thu)
    '2025-12-25', // Christmas (Thu)
  ],
  2026: [
    '2026-01-01', // New Year's Day (Thu)
    '2026-01-19', // Martin Luther King Jr. Day (Mon)
    '2026-02-16', // Washington's Birthday (Mon)
    '2026-04-03', // Good Friday (Fri)
    '2026-05-25', // Memorial Day (Mon)
    '2026-06-19', // Juneteenth (Fri)
    '2026-07-03', // Independence Day observed (Jul 4 is a Saturday)
    '2026-09-07', // Labor Day (Mon)
    '2026-11-26', // Thanksgiving (Thu)
    '2026-12-25', // Christmas (Fri)
  ],
};

/** Flatten the per-year holiday table into a single date-key set. */
export function compileHolidays(byYear: Record<number, readonly string[]> = NYSE_HOLIDAYS_BY_YEAR): ReadonlySet<string> {
  const set = new Set<string>();
  for (const dates of Object.values(byYear)) {
    for (const date of dates) set.add(date);
  }
  return set;
}
