import type { Timeframe } from '../types/marketData';
import { compileHolidays, ET_TIME_ZONE } from './session';

export type AtrSmoothing = 'wilder' | 'simple';
export type VwapSessionWindow = 'regular' | 'extended';

export interface IndicatorSettings {
  /** Extended resets at 04:00 ET and includes same-day premarket, regular, and after-hours bars. */
  vwap: { sessionWindow: VwapSessionWindow };
  /** Temporary standard ATR choice; strategy-specific values can be supplied later. */
  atr: { period: number; timeframe: Timeframe; smoothing: AtrSmoothing };
  /** Temporary RVOL definition: regular-session volume / mean completed daily volume. */
  rvol: { windowDays: number };
  /** Default HOD/LOD use regular-session bars; opt in to extended extremes if desired. */
  hodLod: { includeExtended: boolean };
  /** Data older than this is marked stale. */
  freshnessMs: number;
  /** Session configuration is explicit and replaceable for tests/future calendars. */
  session: { timeZone: string; holidays: ReadonlySet<string> };
}

export type IndicatorSettingsOverrides = {
  vwap?: Partial<IndicatorSettings['vwap']>;
  atr?: Partial<IndicatorSettings['atr']>;
  rvol?: Partial<IndicatorSettings['rvol']>;
  hodLod?: Partial<IndicatorSettings['hodLod']>;
  freshnessMs?: number;
  session?: Partial<IndicatorSettings['session']>;
};

/**
 * Clearly temporary, conventional defaults—not a strategy recommendation:
 * 04:00 ET extended-session VWAP, 14-period Wilder ATR on 1m bars, RVOL against a 10-day
 * completed-daily-volume mean, regular-session HOD/LOD, and 5m freshness.
 */
export const DEFAULT_INDICATOR_SETTINGS: IndicatorSettings = {
  vwap: { sessionWindow: 'extended' },
  atr: { period: 14, timeframe: '1m', smoothing: 'wilder' },
  rvol: { windowDays: 10 },
  hodLod: { includeExtended: false },
  freshnessMs: 5 * 60_000,
  session: { timeZone: ET_TIME_ZONE, holidays: compileHolidays() },
};

export function mergeIndicatorSettings(
  base: IndicatorSettings,
  overrides: IndicatorSettingsOverrides = {}
): IndicatorSettings {
  return {
    ...base,
    ...overrides,
    vwap: { ...base.vwap, ...overrides.vwap },
    atr: { ...base.atr, ...overrides.atr },
    rvol: { ...base.rvol, ...overrides.rvol },
    hodLod: { ...base.hodLod, ...overrides.hodLod },
    session: { ...base.session, ...overrides.session },
  };
}
