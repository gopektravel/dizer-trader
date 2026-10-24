/**
 * Paper Party — CLOCK-DRIVEN END-OF-DAY ENFORCEMENT.
 *
 * THE BUG THIS FILE EXISTS TO PIN (Beta 0.1.28 audit, finding C1)
 *
 * The flatten used to run only inside `onPrice`. That meant the close depended on a quote
 * ARRIVING after 16:00 New York: quit the app at 15:58, lose the feed at 15:59, or restart the
 * next morning with yesterday's position still open, and no tick ever came — so a paper
 * position survived overnight while its stops sat in memory belonging to a process that had
 * already exited.
 *
 * THE RULE UNDER TEST, and the two halves of it that must never be traded away:
 *
 *  1. The close is a TIME, not a price. `checkEodDue` is driven by a clock and needs no market
 *     data at all, so it still runs when the feed is disconnected.
 *  2. It only ever fills at a price the market actually produced. If a real observed price
 *     exists it is used; if none does, NOTHING is closed — the position is flagged for EOD
 *     RECOVERY, new entries are refused, and the close is retried on the next real quote.
 *
 * Half 2 is the one that is easy to get wrong by "fixing" half 1: booking a fill the market
 * never offered would corrupt realized P&L and make the journal assert something that did not
 * happen, which is strictly worse than a position that is visibly, honestly still open.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_PAPER_SETTINGS, PaperExecutionEngine } from '../engine';
import type { PersistedPaperState } from '../engine';
import { etWallToMs } from '../../indicators/session';
import { atEtMinute, ET_OPEN_MS } from './fixtures';
import {
  EOD_ET_MINUTE,
  ENTRY_ET_MINUTE,
  TRADE_SYMBOL,
  hammerEngine,
  openHammerShort,
} from './positionHelpers';

/**
 * A payload whose only open position has NEVER been marked: `currentPrice` is 0.
 *
 * This is a real state, not a synthetic one — it is exactly what a restart produces before the
 * first quote of the session arrives, and the sanitizer accepts it (`Math.max(0, …)`). It is
 * also the ONE case where there is no honest price to close at.
 */
function unpricedPayload(): PersistedPaperState {
  const engine = hammerEngine();
  openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });
  const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE));
  return {
    ...payload,
    symbols: payload.symbols.map((symbol) =>
      symbol.symbol === TRADE_SYMBOL ? { ...symbol, currentPrice: 0, lastPrice: 0 } : symbol
    ),
  };
}

describe('clock-driven EOD flatten', () => {
  it('closes an open position with NO tick at all', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });
    expect(engine.getPosition(TRADE_SYMBOL)).not.toBeNull();

    // `onPrice` is never called anywhere in this test: the feed went silent before the bell.
    const events = engine.checkEodDue(atEtMinute(EOD_ET_MINUTE));

    expect(events.map((event) => event.kind)).toContain('EOD_FLATTEN');
    expect(engine.getPosition(TRADE_SYMBOL)).toBeNull();
    expect(engine.getSnapshot().eodRecoveryPending).toEqual([]);
  });

  it('fills at the LAST OBSERVED price, never at a fabricated one', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });

    // A real print before the close — the only price the engine has any right to use.
    engine.onPrice({ symbol: TRADE_SYMBOL, price: 99.5, atMs: atEtMinute(955) });

    const events = engine.checkEodDue(atEtMinute(EOD_ET_MINUTE));
    const eod = events.find((event) => event.kind === 'EOD_FLATTEN');

    expect(eod?.fillPrice).toBe(99.5);
  });

  it('does nothing at all before the configured close minute', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });

    expect(engine.checkEodDue(atEtMinute(EOD_ET_MINUTE - 1))).toEqual([]);
    expect(engine.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(engine.getSnapshot().eodRecoveryPending).toEqual([]);
  });

  it('produces exactly ONE EOD flatten however often the clock asks', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });

    expect(engine.checkEodDue(atEtMinute(EOD_ET_MINUTE)).map((e) => e.kind)).toContain('EOD_FLATTEN');
    expect(engine.checkEodDue(atEtMinute(EOD_ET_MINUTE + 1))).toEqual([]);
    expect(engine.checkEodDue(atEtMinute(EOD_ET_MINUTE + 5))).toEqual([]);

    const flattens = engine
      .getEvents(TRADE_SYMBOL)
      .filter((event) => event.kind === 'EOD_FLATTEN');
    expect(flattens).toHaveLength(1);
  });

  it('honours a null close time by never flattening and never flagging recovery', () => {
    const engine = hammerEngine({
      timeRules: { ...DEFAULT_PAPER_SETTINGS.timeRules, eodFlattenEtMinute: null },
    });
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });

    expect(engine.checkEodDue(atEtMinute(1200))).toEqual([]);
    expect(engine.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(engine.getSnapshot().eodRecoveryPending).toEqual([]);
  });
});

describe('EOD when no valid price exists', () => {
  it('flags EOD RECOVERY instead of inventing a fill', () => {
    const restored = PaperExecutionEngine.fromPersistedState(unpricedPayload(), {
      now: () => atEtMinute(EOD_ET_MINUTE + 5),
    });

    const events = restored.checkEodDue(atEtMinute(EOD_ET_MINUTE + 5));

    // Nothing was closed, and no `EOD_FLATTEN` was journalled — there is no fill to record.
    expect(events.filter((event) => event.kind === 'EOD_FLATTEN')).toEqual([]);
    expect(restored.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(restored.getPosition(TRADE_SYMBOL)?.quantity).toBeGreaterThan(0);
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([TRADE_SYMBOL]);
  });

  it('blocks new entries while recovery is pending, and completes on the next real quote', () => {
    const restored = PaperExecutionEngine.fromPersistedState(unpricedPayload(), {
      now: () => atEtMinute(EOD_ET_MINUTE + 5),
    });
    restored.checkEodDue(atEtMinute(EOD_ET_MINUTE + 5));

    // A fresh entry attempt must be refused, and refused FOR THE STATED REASON — a generic
    // rejection would leave the trader believing the setup was bad rather than that the book
    // is waiting on a close it could not price.
    const refused = openHammerShort(restored, { atMs: atEtMinute(EOD_ET_MINUTE + 6) }).events;
    expect(refused.map((event) => event.kind)).toContain('NO_TRADE');
    expect(refused.some((event) => event.reasonCode === 'EOD_RECOVERY')).toBe(true);
    expect(restored.getPosition(TRADE_SYMBOL)?.quantity).toBeGreaterThan(0);

    // The next real price completes the close — still nothing invented.
    const resolved = restored.onPrice({
      symbol: TRADE_SYMBOL,
      price: 99.1,
      atMs: atEtMinute(EOD_ET_MINUTE + 6),
    });
    expect(resolved.map((event) => event.kind)).toContain('EOD_FLATTEN');
    expect(restored.getPosition(TRADE_SYMBOL)).toBeNull();
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([]);
  });

  it('never blocks an exit: a manual flatten works while recovery is pending', () => {
    const restored = PaperExecutionEngine.fromPersistedState(unpricedPayload(), {
      now: () => atEtMinute(EOD_ET_MINUTE + 5),
    });
    restored.checkEodDue(atEtMinute(EOD_ET_MINUTE + 5));
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([TRADE_SYMBOL]);

    const flat = restored.flattenSymbol(
      TRADE_SYMBOL,
      atEtMinute(EOD_ET_MINUTE + 6),
      'manual exit while EOD recovery is pending'
    );

    expect(flat.length).toBeGreaterThan(0);
    expect(restored.getPosition(TRADE_SYMBOL)).toBeNull();
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([]);
  });

  it('clears a stale recovery flag once the position is gone, so a LATER trade is untouched', () => {
    const restored = PaperExecutionEngine.fromPersistedState(unpricedPayload(), {
      now: () => atEtMinute(EOD_ET_MINUTE + 5),
    });
    restored.checkEodDue(atEtMinute(EOD_ET_MINUTE + 5));
    restored.flattenAll(atEtMinute(EOD_ET_MINUTE + 6), 'manual flatten all');

    // Same ticker, later trade, healthy market: it must not inherit yesterday's flag and be
    // closed the instant it opens.
    const reopened = openHammerShort(restored, { atMs: atEtMinute(ENTRY_ET_MINUTE) }).events;
    // The key claim: the LATER trade is not refused for EOD recovery, because the flag was
    // cleared the moment the position went flat. (Whether the Hammer setup itself qualifies on
    // these bars is a separate question, exercised by the Hammer suites.)
    expect(reopened.filter((event) => event.reasonCode === 'EOD_RECOVERY')).toEqual([]);
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([]);
  });
});

describe('EOD recovery across an overnight restart', () => {
  it('detects a missed close on restore and completes it at the first real price', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });
    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE));

    // Restarted the NEXT morning at 09:35 ET — hours before today's close.
    const nextMorning = Date.UTC(2026, 9, 6, 13, 35, 0);
    const restored = PaperExecutionEngine.fromPersistedState(payload, { now: () => nextMorning });

    // The missed close is known immediately, without waiting for a tick or for the clock to
    // roll around to 16:00 again...
    expect(restored.getSnapshot().eodRecoveryPending).toEqual([TRADE_SYMBOL]);
    // ...and it was NOT "recovered" by booking a fill at yesterday's price.
    expect(restored.getPosition(TRADE_SYMBOL)).not.toBeNull();

    const resolved = restored.onPrice({
      symbol: TRADE_SYMBOL,
      price: 101.2,
      atMs: nextMorning + 60_000,
    });
    expect(resolved.map((event) => event.kind)).toContain('EOD_FLATTEN');
    expect(restored.getPosition(TRADE_SYMBOL)).toBeNull();
  });

  it('does NOT flag a same-session restart, where nothing has been missed', () => {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });
    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE));

    const restored = PaperExecutionEngine.fromPersistedState(payload, {
      now: () => atEtMinute(ENTRY_ET_MINUTE + 30),
    });

    expect(restored.getSnapshot().eodRecoveryPending).toEqual([]);
    expect(restored.getPosition(TRADE_SYMBOL)).not.toBeNull();
    expect(restored.checkEodDue(atEtMinute(ENTRY_ET_MINUTE + 30))).toEqual([]);
  });
});

describe('EOD and the New York clock across DST', () => {
  /**
   * A position restored from a payload is used here rather than one opened from bars, because
   * the bars are stamped on the fixture session and would drag an unrelated session rule into
   * what is meant to be a pure test of WHICH INSTANT counts as 16:00.
   */
  function restoredAt(now: number): PaperExecutionEngine {
    const engine = hammerEngine();
    openHammerShort(engine, { atMs: atEtMinute(ENTRY_ET_MINUTE) });
    return PaperExecutionEngine.fromPersistedState(engine.exportState(atEtMinute(ENTRY_ET_MINUTE)), {
      now: () => now,
    });
  }

  it('treats 16:00 New York as the close in BOTH DST regimes', () => {
    // 2026-01-05 is EST (UTC-5); 2026-07-06 is EDT (UTC-4). The same wall-clock close is two
    // different UTC instants, so a fixed offset gets one of them wrong.
    const winterClose = etWallToMs(2026, 1, 5, 16, 0);
    const summerClose = etWallToMs(2026, 7, 6, 16, 0);
    expect(new Date(winterClose).toISOString()).toBe('2026-01-05T21:00:00.000Z');
    expect(new Date(summerClose).toISOString()).toBe('2026-07-06T20:00:00.000Z');

    expect(restoredAt(winterClose).checkEodDue(winterClose).map((e) => e.kind)).toContain(
      'EOD_FLATTEN'
    );
    expect(restoredAt(summerClose).checkEodDue(summerClose).map((e) => e.kind)).toContain(
      'EOD_FLATTEN'
    );
  });

  it('does NOT flatten a minute early in either regime', () => {
    // This is the assertion that actually catches a fixed-offset bug: 20:59 UTC is 15:59 EST,
    // but an engine pinned to EDT would read it as 16:59 and close a position an hour early.
    const winterBeforeClose = etWallToMs(2026, 1, 5, 15, 59);
    const summerBeforeClose = etWallToMs(2026, 7, 6, 15, 59);

    expect(restoredAt(winterBeforeClose).checkEodDue(winterBeforeClose)).toEqual([]);
    expect(restoredAt(summerBeforeClose).checkEodDue(summerBeforeClose)).toEqual([]);
  });
});

describe('the fixture day itself', () => {
  it('anchors 09:30 ET on 2026-10-05 at the expected UTC instant', () => {
    // Guards the guard: every minute above is derived from this anchor, so if it drifts the
    // whole suite would be asserting against a silently shifted clock.
    expect(new Date(ET_OPEN_MS).toISOString()).toBe('2026-10-05T13:30:00.000Z');
    expect(new Date(atEtMinute(EOD_ET_MINUTE)).toISOString()).toBe('2026-10-05T20:00:00.000Z');
  });
});
