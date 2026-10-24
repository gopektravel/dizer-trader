import { describe, expect, it } from 'vitest';
import {
  bucketBar,
  compileHolidays,
  etWallToMs,
  NYSE_HOLIDAYS_BY_YEAR,
  sessionFor,
  type SessionOptions,
} from '../session';

const opts: SessionOptions = { timeZone: 'America/New_York', holidays: compileHolidays() };
const et = (day: number, hour: number, minute: number, month = 9, year = 2026) =>
  etWallToMs(year, month, day, hour, minute, opts.timeZone);

describe('US-equities session classifier', () => {
  it('classifies exact premarket, regular, and after-hours boundaries in ET', () => {
    expect(sessionFor(et(25, 3, 59), opts).phase).toBe('CLOSED');
    expect(sessionFor(et(25, 4, 0), opts).phase).toBe('PRE_MARKET');
    expect(sessionFor(et(25, 9, 29), opts).phase).toBe('PRE_MARKET');
    expect(sessionFor(et(25, 9, 30), opts).phase).toBe('REGULAR');
    expect(sessionFor(et(25, 15, 59), opts).phase).toBe('REGULAR');
    expect(sessionFor(et(25, 16, 0), opts).phase).toBe('AFTER_HOURS');
    expect(sessionFor(et(25, 19, 59), opts).phase).toBe('AFTER_HOURS');
    expect(sessionFor(et(25, 20, 0), opts).phase).toBe('CLOSED');
  });

  it('handles weekends, configured holidays, and finds the next valid regular open', () => {
    const sunday = sessionFor(et(27, 10, 0), opts);
    expect(sunday.phase).toBe('CLOSED');
    expect(sunday.isWeekend).toBe(true);
    expect(sunday.nextRegularOpenMs).toBe(et(28, 9, 30));

    const holiday = sessionFor(et(3, 10, 0, 7), opts);
    expect(holiday.phase).toBe('CLOSED');
    expect(holiday.isHoliday).toBe(true);
    expect(holiday.nextRegularOpenMs).toBe(et(6, 9, 30, 7));
  });

  it('returns today’s next regular open during the overnight closure', () => {
    expect(sessionFor(et(25, 2, 0), opts).nextRegularOpenMs).toBe(et(25, 9, 30));
  });

  it('uses Eastern daylight time after the spring-forward transition', () => {
    const mondayOpen = etWallToMs(2026, 3, 9, 9, 30, opts.timeZone);
    expect(new Date(mondayOpen).toISOString()).toBe('2026-03-09T13:30:00.000Z');
    expect(sessionFor(mondayOpen, opts).phase).toBe('REGULAR');
  });

  it('buckets only the current ET date and uses half-open session boundaries', () => {
    const snap = sessionFor(et(25, 10, 0), opts);
    expect(bucketBar(et(24, 15, 0), snap)).toBe('EXCLUDED');
    expect(bucketBar(et(25, 3, 59), snap)).toBe('EXCLUDED');
    expect(bucketBar(et(25, 4, 0), snap)).toBe('PRE_MARKET');
    expect(bucketBar(et(25, 9, 30), snap)).toBe('REGULAR');
    expect(bucketBar(et(25, 16, 0), snap)).toBe('AFTER_HOURS');
    expect(bucketBar(et(25, 20, 0), snap)).toBe('EXCLUDED');
  });

  it('documents configured holiday coverage through 2026', () => {
    expect(NYSE_HOLIDAYS_BY_YEAR[2025]).toContain('2025-01-09');
    expect(NYSE_HOLIDAYS_BY_YEAR[2026]).toContain('2026-07-03');
  });
});
