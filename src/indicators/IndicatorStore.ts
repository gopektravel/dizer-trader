import type { CandleBar, Level1Quote, Timeframe } from '../types/marketData';
import { calculateSessionIndicators, type SessionCalculations } from './calculations';
import { etDayKey, sessionFor, type SessionPhase, type SessionSnapshot } from './session';
import {
  DEFAULT_INDICATOR_SETTINGS,
  mergeIndicatorSettings,
  type IndicatorSettings,
  type IndicatorSettingsOverrides,
} from './settings';

/** Minimal non-React read API; MarketDataSubscriptionManager satisfies this structurally. */
export interface IndicatorDataSource {
  getBarSeries(symbol: string, timeframe: Timeframe): CandleBar[];
  getDailyBars(symbol: string): CandleBar[];
  getLatestQuote(symbol: string): Level1Quote | null;
}

export interface IndicatorDataRecency {
  latestBarTimestampMs: number | null;
  quoteTimestampMs: number | null;
  ageMs: number | null;
}

export interface IndicatorState {
  symbol: string;
  computedAtMs: number;
  sessionPhase: SessionPhase;
  session: SessionSnapshot;
  stale: boolean;
  dataRecency: IndicatorDataRecency;
  values: SessionCalculations;
  /** Explicit null reasons let consumers distinguish missing data from a zero value. */
  unavailableReasons: {
    vwap: string | null;
    atr: string | null;
    rvol: string | null;
    hod: string | null;
    lod: string | null;
    premarketHigh: string | null;
    premarketLow: string | null;
  };
}

interface CacheEntry {
  generation: number;
  minute: number;
  fingerprint: string;
  state: IndicatorState;
}

/**
 * Non-React indicator facade over normalized market-data buffers.
 * `getIndicatorState(symbol)` is intentionally available to future consumers without
 * importing React. Owners call `invalidate(symbol)` when source events arrive; reads
 * then lazily recompute that symbol and return a stable cached object until its next
 * invalidation (or next minute, so freshness/session timestamps can naturally advance).
 */
export class IndicatorStore {
  private settings: IndicatorSettings;
  private generation = 0;
  private symbolGeneration = new Map<string, number>();
  private cache = new Map<string, CacheEntry>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly source: IndicatorDataSource,
    settings: IndicatorSettingsOverrides = {}
  ) {
    this.settings = mergeIndicatorSettings(DEFAULT_INDICATOR_SETTINGS, settings);
  }

  getSettings(): IndicatorSettings {
    return this.settings;
  }

  updateSettings(settings: IndicatorSettingsOverrides): void {
    this.settings = mergeIndicatorSettings(this.settings, settings);
    this.generation += 1;
    this.cache.clear();
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Invalidate one symbol after quote/bar changes, or every symbol if omitted. */
  invalidate(symbol?: string): void {
    if (symbol) {
      const normalized = normalizeSymbol(symbol);
      this.symbolGeneration.set(normalized, (this.symbolGeneration.get(normalized) ?? 0) + 1);
      this.cache.delete(normalized);
    } else {
      this.generation += 1;
      this.cache.clear();
    }
    this.emit();
  }

  getIndicatorState(symbol: string, atMs: number = Date.now()): IndicatorState {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) return EMPTY_INDICATOR_STATE;

    const generation = this.generation + (this.symbolGeneration.get(normalized) ?? 0);
    const minute = Math.floor(atMs / 60_000);
    // The manager intentionally emits UI events for the selected symbol only. Read
    // fingerprints from the bounded per-symbol buffers as well, so a programmatic
    // query for another watched symbol never returns a stale cached snapshot.
    const bars1m = this.source.getBarSeries(normalized, '1m');
    const atrBars = this.settings.atr.timeframe === '1m'
      ? bars1m
      : this.source.getBarSeries(normalized, this.settings.atr.timeframe);
    const dailyBars = this.source.getDailyBars(normalized);
    const quote = this.source.getLatestQuote(normalized);
    const fingerprint = [
      barsFingerprint(bars1m),
      atrBars === bars1m ? 'same-1m-series' : barsFingerprint(atrBars),
      barsFingerprint(dailyBars),
      quote ? `${quote.timestamp}/${quote.last}/${quote.volumeToday}/${quote.dayHigh}/${quote.dayLow}` : '-',
    ].join('|');
    const cached = this.cache.get(normalized);
    if (cached && cached.generation === generation && cached.minute === minute && cached.fingerprint === fingerprint) return cached.state;

    const state = this.compute(normalized, atMs, bars1m, atrBars, dailyBars, quote);
    this.cache.set(normalized, { generation, minute, fingerprint, state });
    return state;
  }

  private compute(
    symbol: string,
    atMs: number,
    bars1m: CandleBar[],
    atrBars: CandleBar[],
    dailyBars: CandleBar[],
    quote: Level1Quote | null
  ): IndicatorState {
    const settings = this.settings;
    const session = sessionFor(atMs, settings.session);
    const values = calculateSessionIndicators(
      bars1m,
      atrBars,
      dailyBars,
      session,
      settings,
      etDayKey
    );

    const latestBarTimestampMs = maxNullable(maxTimestamp(bars1m), maxTimestamp(atrBars));
    const quoteTimestampMs = quote?.timestamp ?? null;
    const latestTimestamp = maxNullable(latestBarTimestampMs, quoteTimestampMs);
    const ageMs = latestTimestamp === null ? null : Math.max(0, atMs - latestTimestamp);
    const stale = ageMs === null || ageMs > settings.freshnessMs;

    return {
      symbol,
      computedAtMs: atMs,
      sessionPhase: session.phase,
      session,
      stale,
      dataRecency: { latestBarTimestampMs, quoteTimestampMs, ageMs },
      values,
      unavailableReasons: {
        vwap: values.vwap ? null : 'No positive-volume bars in the configured session window.',
        atr: values.atr ? null : `Requires at least ${settings.atr.period + 1} valid ${settings.atr.timeframe} bars.`,
        rvol: values.rvol ? null : `No completed daily-volume history in the ${settings.rvol.windowDays}-day window.`,
        hod: values.hod ? null : 'No bars in the configured HOD/LOD session window.',
        lod: values.lod ? null : 'No bars in the configured HOD/LOD session window.',
        premarketHigh: values.premarketHigh ? null : 'No current-day premarket bars (04:00–09:30 ET).',
        premarketLow: values.premarketLow ? null : 'No current-day premarket bars (04:00–09:30 ET).',
      },
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function maxTimestamp(bars: readonly CandleBar[]): number | null {
  let max: number | null = null;
  for (const bar of bars) {
    if (Number.isFinite(bar.timestamp) && (max === null || bar.timestamp > max)) max = bar.timestamp;
  }
  return max;
}

function barsFingerprint(bars: readonly CandleBar[]): string {
  // A bounded numeric fingerprint avoids retaining another multi-megabyte serialization
  // beside the 10k-bar provider series, while still detecting revised/extended bars.
  let hash = 2_166_136_261;
  const mixNumber = (value: number) => {
    const scaled = Math.trunc(value * 10_000);
    hash = Math.imul(hash ^ (scaled >>> 0), 16_777_619);
    hash = Math.imul(hash ^ Math.floor(scaled / 4_294_967_296), 16_777_619);
  };
  const mixString = (value: string) => {
    for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 16_777_619);
  };
  for (const bar of bars) {
    mixNumber(bar.timestamp);
    mixNumber(bar.open);
    mixNumber(bar.high);
    mixNumber(bar.low);
    mixNumber(bar.close);
    mixNumber(bar.volume);
    mixNumber(bar.vwap ?? 0);
    mixString(bar.source ?? '');
  }
  return `${bars.length}:${hash >>> 0}`;
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export const EMPTY_INDICATOR_STATE: IndicatorState = {
  symbol: '',
  computedAtMs: 0,
  sessionPhase: 'CLOSED',
  session: sessionFor(0, DEFAULT_INDICATOR_SETTINGS.session),
  stale: true,
  dataRecency: { latestBarTimestampMs: null, quoteTimestampMs: null, ageMs: null },
  values: {
    vwap: null,
    vwapHistory: [],
    atr: null,
    rvol: null,
    hod: null,
    lod: null,
    premarketHigh: null,
    premarketLow: null,
    sessionVolume: 0,
    lastSessionBarTs: null,
  },
  unavailableReasons: {
    vwap: 'No symbol selected.',
    atr: 'No symbol selected.',
    rvol: 'No symbol selected.',
    hod: 'No symbol selected.',
    lod: 'No symbol selected.',
    premarketHigh: 'No symbol selected.',
    premarketLow: 'No symbol selected.',
  },
};
