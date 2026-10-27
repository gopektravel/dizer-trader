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
 * Beta 0.1.13 — VALUES CACHE (quote-tick fast path).
 *
 * `calculateSessionIndicators` is a pure function of (bars, session, settings) — the
 * quote only feeds freshness (`ageMs`/`stale`), never a value. But `invalidate(symbol)`
 * fires on EVERY quote, which used to delete the whole entry and recompute the full
 * series (~13 ms at 10k bars, hundreds of times per second in a quote storm).
 *
 * The values cache is keyed WITHOUT the quote and WITHOUT the per-invalidate
 * symbol generation, so quote-only ticks reuse the identical `values` object while
 * freshness is still recomputed per call. A bar revision changes the bar fingerprint
 * and recomputes; a settings change bumps `generation` and clears. Accuracy is
 * untouched: same inputs, same `calculateSessionIndicators`, same outputs.
 */
interface ValuesCacheEntry {
  generation: number;
  minute: number;
  barsFp: string;
  atrFp: string;
  dailyFp: string;
  session: SessionSnapshot;
  values: SessionCalculations;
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
  private valuesCache = new Map<string, ValuesCacheEntry>();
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
    this.valuesCache.clear();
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
      // The values cache is deliberately NOT cleared: it is keyed on bar content, so a
      // quote-only tick reuses it and a bar revision misses it, both correctly.
    } else {
      this.generation += 1;
      this.cache.clear();
      this.valuesCache.clear();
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
    const barsFp = barsFingerprint(bars1m);
    const atrFp = atrBars === bars1m ? 'same-1m-series' : barsFingerprint(atrBars);
    const dailyFp = barsFingerprint(dailyBars);
    const fingerprint = [
      barsFp,
      atrFp,
      dailyFp,
      quote ? `${quote.timestamp}/${quote.last}/${quote.volumeToday}/${quote.dayHigh}/${quote.dayLow}` : '-',
    ].join('|');
    const cached = this.cache.get(normalized);
    if (cached && cached.generation === generation && cached.minute === minute && cached.fingerprint === fingerprint) return cached.state;

    // Quote-only ticks reuse the identical values object (see ValuesCacheEntry).
    const vcached = this.valuesCache.get(normalized);
    let session: SessionSnapshot;
    let values: SessionCalculations;
    if (
      vcached !== undefined &&
      vcached.generation === this.generation &&
      vcached.minute === minute &&
      vcached.barsFp === barsFp &&
      vcached.atrFp === atrFp &&
      vcached.dailyFp === dailyFp
    ) {
      session = vcached.session;
      values = vcached.values;
    } else {
      session = sessionFor(atMs, this.settings.session);
      values = calculateSessionIndicators(
        bars1m,
        atrBars,
        dailyBars,
        session,
        this.settings,
        etDayKey
      );
      this.valuesCache.set(normalized, {
        generation: this.generation,
        minute,
        barsFp,
        atrFp,
        dailyFp,
        session,
        values,
      });
    }

    const state = this.assemble(normalized, atMs, session, values, quote, bars1m, atrBars);
    this.cache.set(normalized, { generation, minute, fingerprint, state });
    return state;
  }

  /** Freshness shell around cached values: cheap, per-call, quote-driven. */
  private assemble(
    symbol: string,
    atMs: number,
    session: SessionSnapshot,
    values: SessionCalculations,
    quote: Level1Quote | null,
    bars1m: CandleBar[],
    atrBars: CandleBar[]
  ): IndicatorState {
    const latestBarTimestampMs = maxNullable(maxTimestamp(bars1m), maxTimestamp(atrBars));
    const quoteTimestampMs = quote?.timestamp ?? null;
    const latestTimestamp = maxNullable(latestBarTimestampMs, quoteTimestampMs);
    const ageMs = latestTimestamp === null ? null : Math.max(0, atMs - latestTimestamp);
    const stale = ageMs === null || ageMs > this.settings.freshnessMs;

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
        atr: values.atr ? null : `Requires at least ${this.settings.atr.period + 1} valid ${this.settings.atr.timeframe} bars.`,
        rvol: values.rvol ? null : `No completed daily-volume history in the ${this.settings.rvol.windowDays}-day window.`,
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
