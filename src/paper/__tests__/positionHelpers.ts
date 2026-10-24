/**
 * Paper Party — SHARED POSITION HELPER for the risk/regression suites.
 *
 * `engine.test.ts` already proved a Hammer can open a real short through the PUBLIC API, and
 * it kept its own local copy of that helper because its tests are about counters. The EOD and
 * Two-Strike suites need the same "get an honest position on the book" step but are about
 * completely different rules, so the opener lives here rather than being pasted a third time.
 *
 * Nothing here reaches into the engine. A position opened by hand-set state would let every
 * test below assert only against its own fixture, which is exactly the failure mode the
 * engine suite refuses.
 */
import { PaperExecutionEngine } from '../engine';
import type { EvaluationResult, PaperSettings } from '../engine';
import type { ExecutionEvent } from '../types';
import type { KeyLevel } from '../../universe/keyLevels';
import {
  atEtMinute,
  BEARISH_CONFIRMATION,
  evaluationInput,
  hammerBars,
  interestingCandleMinutes,
} from './fixtures';

export const LEVEL_PRICE = 100;
export const FIRST_CANDLE = 594;
/** 11:20 ET — inside every setup's entry window and before the 11:30 new-trade cutoff. */
export const ENTRY_ET_MINUTE = 680;
export const TRADE_SYMBOL = 'SPY';
/** 16:00 ET — the default regular close the EOD rule enforces. */
export const EOD_ET_MINUTE = 960;

/** The armed, SHORT-only Hammer level the shared opener trades. */
export function hammerLevel(id = 'lvl-1', symbol: string = TRADE_SYMBOL): KeyLevel {
  return {
    id,
    symbol,
    price: LEVEL_PRICE,
    enabled: true,
    armed: true,
    monitoring: true,
    source: 'manual',
    direction: 'SHORT',
    setupPermission: ['HAMMER'],
    createdAt: 1,
    updatedAt: 1,
  };
}

/**
 * A fresh engine whose clock can be pinned by the caller.
 *
 * `now` defaults to the shared entry minute so a test that does not care about time behaves
 * exactly like `engine.test.ts`; the EOD suite passes its own instant instead.
 */
export function hammerEngine(
  settings: Partial<PaperSettings> = {},
  now: () => number = () => atEtMinute(ENTRY_ET_MINUTE)
): PaperExecutionEngine {
  return new PaperExecutionEngine({ settings: { riskUSD: 10, ...settings }, now });
}

/** One qualifying Hammer attempt: candle 1 breaks above the level, candle 2 rejects on volume. */
function hammerAttemptBars(high: number, close: number) {
  return hammerBars({
    firstMinute: FIRST_CANDLE,
    // Candle 1 must beat every earlier attempt's high on the same ticker: `previousHod` is
    // re-captured from real bars each time a window opens, and a rejection that fails to set a
    // new daily high is refused for a reason unrelated to anything these suites test.
    shapes: [
      { high: high + 0.05, close: high - 0.3 },
      { high, close },
    ],
    levelPrice: LEVEL_PRICE,
    interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
  });
}

/**
 * Opens one qualifying Hammer SHORT through the public API and returns what `evaluate` said.
 *
 * `high` is raised on each successive trade against the SAME ticker, because the second and
 * third attempts have to clear the day-high the first one set. The level id is the way to open
 * an independent second trade without fighting the two-failed-attempts-per-LEVEL counter.
 */
export function openHammerShortAt(
  engine: PaperExecutionEngine,
  options: {
    keyLevelId?: string;
    symbol?: string;
    atMs?: number;
    atr?: number | null;
    /** Candle-1 high. Must beat every earlier attempt's high on the same ticker. */
    high?: number;
    /** Rejection candle's close — the price the fill is marked at. */
    close?: number;
  } = {}
): EvaluationResult {
  const high = options.high ?? 100.5;
  const close = options.close ?? 99.8;
  return engine.evaluate(
    evaluationInput({
      symbol: options.symbol,
      price: close,
      bars: hammerAttemptBars(high, close),
      levels: [hammerLevel(options.keyLevelId ?? 'lvl-1', options.symbol)],
      atr: options.atr === undefined ? 0.2 : options.atr,
      confirmations: [BEARISH_CONFIRMATION],
      atMs: options.atMs ?? atEtMinute(ENTRY_ET_MINUTE),
    })
  );
}

/** Opens the default first trade. Kept so a caller that needs one trade stays one line. */
export function openHammerShort(
  engine: PaperExecutionEngine,
  options: { atr?: number | null; atMs?: number; keyLevelId?: string; symbol?: string } = {}
): EvaluationResult {
  return openHammerShortAt(engine, options);
}

/**
 * Walks price to the position's OWN nearest active stop, so one real leg is filled.
 *
 * For the SHORT this helper opens the ATR stop sits ABOVE the fill, so "nearest" is the
 * lowest active stop. This produces a PARTIAL stop on a Hammer, because half the position
 * lives on a second leg further away.
 */
export function hitNearestStop(
  engine: PaperExecutionEngine,
  atMs: number,
  symbol: string = TRADE_SYMBOL
): readonly ExecutionEvent[] {
  const position = engine.getPosition(symbol);
  if (!position) return [];
  const active = position.stops.filter((stop) => stop.active);
  if (active.length === 0) return [];
  const nearest = Math.min(...active.map((stop) => stop.stopPrice));
  return engine.onPrice({ symbol, price: nearest, atMs });
}

/**
 * Walks price PAST the farthest active stop so every leg fills and the trade is taken to
 * FLAT in one print.
 *
 * This is the only way to produce a `FULL_STOP`, and therefore the only way to produce a
 * STRIKE under the Two-Strike Rule: a partial stop leaves the trade open, and an open trade
 * has not been "stopped out" in the sense the rule counts.
 */
export function hitAllStops(
  engine: PaperExecutionEngine,
  atMs: number,
  symbol: string = TRADE_SYMBOL
): readonly ExecutionEvent[] {
  const position = engine.getPosition(symbol);
  if (!position) return [];
  const active = position.stops.filter((stop) => stop.active);
  if (active.length === 0) return [];
  const farthest = Math.max(...active.map((stop) => stop.stopPrice));
  return engine.onPrice({ symbol, price: farthest, atMs });
}
