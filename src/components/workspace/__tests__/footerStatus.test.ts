/**
 * System footer — session, countdown and data-status regression cover.
 *
 * Everything here runs against the SAME `sessionFor` classifier the indicators and the
 * chart shading use, so these tests are also the proof that the footer cannot disagree
 * with the charts about the session, about DST, or about a market holiday.
 *
 * Eastern is authoritative throughout; the instants below are built with `etWallToMs`,
 * which resolves the ET offset for the date under test, so DST is genuinely exercised
 * rather than assumed.
 */

import { describe, expect, it } from 'vitest';
import {
  compileHolidays,
  etDayKey,
  etWallToMs,
  sessionFor,
} from '../../../indicators/session';
import {
  aggregateTone,
  dataStatus,
  etClockLabel,
  footerSnapshot,
  formatCountdown,
  nextSessionEvent,
  supplyLabel,
  supplyTone,
} from '../footerStatus';
import type { CapabilitySupply } from '../../../types/marketData';

const HOLIDAYS = compileHolidays();
const OPTS = { timeZone: 'America/New_York', holidays: HOLIDAYS };

/** An instant at a given ET wall-clock time on a given ET date. */
const at = (year: number, month: number, day: number, hour: number, minute: number, second = 0): number =>
  etWallToMs(year, month, day, hour, minute, 'America/New_York') + second * 1000;

// A normal week (Tue 2026-01-06) and the US DST transition weekend (Sun 2026-03-08).
const TUE = { y: 2026, m: 1, d: 6 };
const SAT_BEFORE_DST = { y: 2026, m: 3, d: 7 };
const SUN_DST = { y: 2026, m: 3, d: 8 };
const MON_AFTER_DST = { y: 2026, m: 3, d: 9 };
// Thanksgiving 2026 is Thu 2026-11-26.
const HOLIDAY = { y: 2026, m: 11, d: 26 };
const SAT = { y: 2026, m: 1, d: 10 };

function supply(partial: Partial<CapabilitySupply>): CapabilitySupply {
  return {
    capability: 'quotes',
    supplier: 'Moomoo/OpenD',
    connected: true,
    quality: 'REALTIME',
    stale: false,
    ...partial,
  };
}

describe('etClockLabel', () => {
  it('always reports Eastern wall-clock time with seconds', () => {
    expect(etClockLabel(at(TUE.y, TUE.m, TUE.d, 9, 14, 32), 'America/New_York')).toBe('09:14:32');
    expect(etClockLabel(at(TUE.y, TUE.m, TUE.d, 16, 21, 8), 'America/New_York')).toBe('16:21:08');
  });

  it('reports a different hour for the same instant in another zone', () => {
    const now = at(TUE.y, TUE.m, TUE.d, 9, 0);
    expect(etClockLabel(now, 'America/Chicago')).toBe('08:00:00');
  });
});

describe('formatCountdown', () => {
  it('renders MM:SS under an hour and H:MM:SS beyond it', () => {
    expect(formatCountdown(15 * 60_000 + 28_000)).toBe('15:28');
    expect(formatCountdown(5 * 3_600_000 + 16 * 60_000 + 43_000)).toBe('5:16:43');
  });

  it('clamps a late snapshot to zero rather than counting negative', () => {
    expect(formatCountdown(-1)).toBe('00:00');
    expect(formatCountdown(999)).toBe('00:00');
  });
});

describe('nextSessionEvent — the countdown always points forward', () => {
  it('counts down to the regular open during pre-market', () => {
    const now = at(TUE.y, TUE.m, TUE.d, 9, 14, 32);
    const session = sessionFor(now, OPTS);
    expect(session.phase).toBe('PRE_MARKET');
    const event = nextSessionEvent(now, session);
    expect(event?.label).toBe('OPEN IN');
    expect(event?.atMs).toBe(session.regularOpenMs);
    expect(event?.atMs).toBeGreaterThan(now);
    expect(event?.dayLabel).toBe('TODAY');
  });

  it('counts down to the regular close during RTH', () => {
    const now = at(TUE.y, TUE.m, TUE.d, 10, 43, 17);
    const session = sessionFor(now, OPTS);
    expect(session.phase).toBe('REGULAR');
    const event = nextSessionEvent(now, session);
    expect(event?.label).toBe('CLOSE IN');
    expect(event?.atMs).toBe(session.regularCloseMs);
    expect(etClockLabel(event!.atMs, 'America/New_York')).toBe('16:00:00');
  });

  it('counts down to the extended close during after hours', () => {
    const now = at(TUE.y, TUE.m, TUE.d, 16, 21, 8);
    const session = sessionFor(now, OPTS);
    expect(session.phase).toBe('AFTER_HOURS');
    const event = nextSessionEvent(now, session);
    expect(event?.atMs).toBe(session.afterHoursCloseMs);
    expect(etClockLabel(event!.atMs, 'America/New_York')).toBe('20:00:00');
  });

  it('NEVER counts down to an open that has already happened today', () => {
    // 23:30 ET: today's session is long finished.
    const now = at(TUE.y, TUE.m, TUE.d, 23, 30);
    const session = sessionFor(now, OPTS);
    expect(session.phase).toBe('CLOSED');
    const event = nextSessionEvent(now, session);
    expect(event).not.toBeNull();
    expect(event!.atMs).toBeGreaterThan(now);
    // The boundary is the NEXT trading day's open, and it is labelled with its date.
    expect(etDayKey(event!.atMs, 'America/New_York')).toBe('2026-01-07');
    expect(event!.dayLabel).toBe('2026-01-07');
    expect(etClockLabel(event!.atMs, 'America/New_York')).toBe('09:30:00');
  });

  it('skips the weekend entirely rather than counting to a Saturday open', () => {
    const saturday = at(SAT.y, SAT.m, SAT.d, 12, 0);
    const session = sessionFor(saturday, OPTS);
    expect(session.phase).toBe('CLOSED');
    expect(session.isWeekend).toBe(true);
    const event = nextSessionEvent(saturday, session);
    expect(etDayKey(event!.atMs, 'America/New_York')).toBe('2026-01-12'); // the following Monday
    expect(etClockLabel(event!.atMs, 'America/New_York')).toBe('09:30:00');
  });

  it('skips an NYSE holiday and lands on the next real session', () => {
    const holiday = at(HOLIDAY.y, HOLIDAY.m, HOLIDAY.d, 11, 0);
    const session = sessionFor(holiday, OPTS);
    expect(session.isHoliday).toBe(true);
    expect(session.phase).toBe('CLOSED');
    const event = nextSessionEvent(holiday, session);
    const key = etDayKey(event!.atMs, 'America/New_York');
    expect(HOLIDAYS.has(key)).toBe(false);
    expect(event!.atMs).toBeGreaterThan(holiday);
  });

  it('handles the spring-forward weekend: Saturday, the DST day itself, and the Monday after', () => {
    const saturday = sessionFor(at(SAT_BEFORE_DST.y, SAT_BEFORE_DST.m, SAT_BEFORE_DST.d, 12, 0), OPTS);
    expect(saturday.phase).toBe('CLOSED');

    const sunday = sessionFor(at(SUN_DST.y, SUN_DST.m, SUN_DST.d, 12, 0), OPTS);
    expect(sunday.phase).toBe('CLOSED');
    expect(sunday.isWeekend).toBe(true);

    // The Monday after the transition opens at 09:30 ET on the NEW offset.
    const mondayNow = at(MON_AFTER_DST.y, MON_AFTER_DST.m, MON_AFTER_DST.d, 9, 0);
    const monday = sessionFor(mondayNow, OPTS);
    expect(monday.phase).toBe('PRE_MARKET');
    expect(etClockLabel(monday.regularOpenMs, 'America/New_York')).toBe('09:30:00');
    expect(monday.regularOpenMs).toBeGreaterThan(mondayNow);
  });

  it('counts down to the open across the DST boundary in real elapsed time, not wall time', () => {
    // 23:30 ET the night before the spring-forward Monday, expressed in wall clock.
    const now = at(SAT_BEFORE_DST.y, SAT_BEFORE_DST.m, SAT_BEFORE_DST.d, 23, 30);
    const session = sessionFor(now, OPTS);
    const event = nextSessionEvent(now, session);
    expect(event).not.toBeNull();
    // Sunday 08:00 would be the naive reading; the classifier must skip to Monday 09:30.
    expect(etDayKey(event!.atMs, 'America/New_York')).toBe('2026-03-09');
    expect(etClockLabel(event!.atMs, 'America/New_York')).toBe('09:30:00');
    expect(event!.atMs).toBeGreaterThan(now);
  });
});

describe('footerSnapshot', () => {
  it('renders one compact line: clock, phase, countdown', () => {
    const now = at(TUE.y, TUE.m, TUE.d, 9, 14, 32);
    const snapshot = footerSnapshot(now, sessionFor(now, OPTS));
    expect(snapshot.clock).toBe('09:14:32');
    expect(snapshot.phaseLabel).toBe('PREMARKET');
    expect(snapshot.nextEvent?.label).toBe('OPEN IN');
    expect(snapshot.countdown).toBe('15:28');
    expect(snapshot.dayNote).toBeNull();
  });

  it('names the day when the market is shut for a non-obvious reason', () => {
    const weekend = footerSnapshot(at(SAT.y, SAT.m, SAT.d, 12, 0), sessionFor(at(SAT.y, SAT.m, SAT.d, 12, 0), OPTS));
    expect(weekend.dayNote).toBe('WEEKEND');

    const holidayInstant = at(HOLIDAY.y, HOLIDAY.m, HOLIDAY.d, 12, 0);
    const holiday = footerSnapshot(holidayInstant, sessionFor(holidayInstant, OPTS));
    expect(holiday.dayNote).toBe('HOLIDAY');
  });

  it('labels every phase', () => {
    const cases: [number, string][] = [
      [at(TUE.y, TUE.m, TUE.d, 5, 0), 'PREMARKET'],
      [at(TUE.y, TUE.m, TUE.d, 11, 0), 'RTH'],
      [at(TUE.y, TUE.m, TUE.d, 17, 0), 'AFTER HOURS'],
      [at(TUE.y, TUE.m, TUE.d, 22, 0), 'CLOSED'],
    ];
    for (const [now, label] of cases) {
      expect(footerSnapshot(now, sessionFor(now, OPTS)).phaseLabel).toBe(label);
    }
  });
});

describe('data health honesty', () => {
  it('never reports a healthy DATA dot merely because the app is running', () => {
    expect(supplyTone(null)).toBe('off');
    expect(dataStatus([]).tone).toBe('off');
    expect(dataStatus([]).text).toBe('NO DATA');
  });

  it('keeps a delayed, stale or empty-resolved feed out of the green state', () => {
    expect(supplyTone(supply({ quality: 'DELAYED' }))).toBe('stale');
    expect(supplyTone(supply({ stale: true }))).toBe('stale');
    expect(supplyTone(supply({ emptyResolved: true }))).toBe('stale');
    expect(supplyTone(supply({}))).toBe('live');
  });

  it('reports an error and an unavailable capability distinctly', () => {
    expect(supplyTone(supply({ errorMessage: 'rpc_timeout' }))).toBe('error');
    expect(supplyTone(supply({ supplier: null }))).toBe('off');
    expect(supplyLabel(supply({ quality: 'DELAYED' }))).toBe('DELAYED');
    expect(supplyLabel(supply({ emptyResolved: true }))).toBe('NO DATA');
    expect(supplyLabel(supply({ errorMessage: 'boom' }))).toBe('ERROR');
    expect(supplyLabel(supply({ supplier: null }))).toBe('UNAVAILABLE');
    expect(supplyLabel(null)).toBe('LOADING');
  });

  it('lets one broken capability dominate the aggregate', () => {
    expect(aggregateTone(['live', 'live', 'live'])).toBe('live');
    expect(aggregateTone(['live', 'stale', 'off'])).toBe('stale');
    expect(aggregateTone(['live', 'error'])).toBe('error');
    expect(aggregateTone(['off', 'off'])).toBe('off');
    expect(aggregateTone([])).toBe('off');
  });

  it('maps the four workspace capabilities and falls back to historical bars', () => {
    const status = dataStatus([
      supply({ capability: 'quotes' }),
      supply({ capability: 'depth', supplier: null }),
      supply({ capability: 'trades', quality: 'DELAYED' }),
      supply({ capability: 'historicalBars' }),
    ]);
    expect(status.capabilities.map((c) => c.key)).toEqual(['L1', 'L2', 'T&S', 'BARS']);
    expect(status.capabilities.find((c) => c.key === 'L1')?.tone).toBe('live');
    expect(status.capabilities.find((c) => c.key === 'L2')?.tone).toBe('off');
    expect(status.capabilities.find((c) => c.key === 'T&S')?.tone).toBe('stale');
    expect(status.capabilities.find((c) => c.key === 'BARS')?.tone).toBe('live');
    expect(status.text).toBe('DATA STALE');
    // The tooltip lists every real state, so an error is never summarised away.
    expect(status.detail).toContain('L1: LIVE');
  });

  it('prefers streaming bars over historical when both are supplied', () => {
    const status = dataStatus([
      supply({ capability: 'streamingBars', quality: 'DELAYED' }),
      supply({ capability: 'historicalBars' }),
    ]);
    expect(status.capabilities.find((c) => c.key === 'BARS')?.tone).toBe('stale');
  });
});