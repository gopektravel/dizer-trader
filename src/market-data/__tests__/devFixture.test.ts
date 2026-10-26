/**
 * DEV FIXTURE — behavioural regression cover (no DOM, no providers).
 *
 * What this proves about the REAL integration path:
 *  - the fixture builds closed, ATR-sufficient 1m bars + a tracking quote for exactly ONE
 *    symbol (`FIXT`), with a distinct source tag;
 *  - `injectDevFixture` makes `getBarSeries` / `getLatestQuote` return them WITHOUT touching
 *    any other symbol's buffers (live feeds keep flowing — or failing — exactly as before);
 *  - the paper engine evaluates an armed FIXT level against those bars and names the level
 *    in its rejections (ARM reached the engine with the right identity), while a DISARMED
 *    level produces no signal for it (DISARM removes availability).
 *
 * The native Tauri run (SendInput) then proves the same path through the real UI; this suite
 * proves the contract that run depends on.
 */

import { describe, expect, it } from 'vitest';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import {
  DEV_FIXTURE_SOURCE,
  DEV_FIXTURE_SYMBOL,
  buildDevFixtureBars,
  buildDevFixtureQuote,
} from '../devFixture';
import { PaperExecutionEngine } from '../../paper/engine';
import { atEtMinute } from '../../paper/__tests__/fixtures';
import type { KeyLevel } from '../../universe/keyLevels';

const ENTRY_ET_MINUTE = 570 + 20; // 09:50 ET — inside the Floor Break window (cutoff at 10:00)

function armedFloorLevel(price: number): KeyLevel {
  return {
    id: 'fixture-lvl-1',
    symbol: DEV_FIXTURE_SYMBOL,
    price,
    enabled: true,
    source: 'manual',
    armed: true,
    monitoring: true,
    direction: 'BOTH',
    setupPermission: ['FLOOR_BREAK'],
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('dev fixture bars', () => {
  it('builds closed, ATR-sufficient 1m bars for exactly one symbol', () => {
    const nowMs = atEtMinute(ENTRY_ET_MINUTE) + 5 * 60_000;
    const bars = buildDevFixtureBars(nowMs);
    expect(bars.length).toBeGreaterThanOrEqual(15);
    expect(new Set(bars.map((b) => b.symbol))).toEqual(new Set([DEV_FIXTURE_SYMBOL]));
    expect(new Set(bars.map((b) => b.timeframe))).toEqual(new Set(['1m']));
    // Sorted, all closed (timestamp + 60s <= now).
    for (let i = 1; i < bars.length; i += 1) expect(bars[i].timestamp).toBeGreaterThan(bars[i - 1].timestamp);
    for (const b of bars) expect(b.timestamp + 60_000).toBeLessThanOrEqual(nowMs);
    // Non-degenerate ranges + distinct source so logs attribute them.
    for (const b of bars) expect(b.high).toBeGreaterThan(b.low);
    expect(new Set(bars.map((b) => b.source))).toEqual(new Set([DEV_FIXTURE_SOURCE]));
  });
});

describe('injectDevFixture isolation', () => {
  it('serves FIXT without touching any other symbol', () => {
    const manager = new MarketDataSubscriptionManager(new MarketDataProviderRegistry());
    const nowMs = Date.now();
    const bars = buildDevFixtureBars(nowMs);
    const last = bars[bars.length - 1];
    manager.injectDevFixture(DEV_FIXTURE_SYMBOL, bars, buildDevFixtureQuote(last.close, nowMs));
    expect(manager.getBarSeries(DEV_FIXTURE_SYMBOL, '1m')).toHaveLength(bars.length);
    expect(manager.getLatestQuote(DEV_FIXTURE_SYMBOL)?.last).toBe(last.close);
    // Untouched: never-injected symbols read empty, and no provider was registered.
    expect(manager.getBarSeries('AAPL', '1m')).toHaveLength(0);
    expect(manager.getLatestQuote('AAPL')).toBeNull();
  });
});

describe('ARM reaches the paper engine on fixture bars', () => {
  it('an armed FIXT level is named in the engine result; disarmed it is not', () => {
    const nowMs = Date.now();
    const bars = buildDevFixtureBars(nowMs);
    const last = bars[bars.length - 1];
    const engine = new PaperExecutionEngine({ settings: { riskUSD: 10 } });
    const level = armedFloorLevel(last.close + 0.5);

    const armed = engine.evaluate({
      symbol: DEV_FIXTURE_SYMBOL,
      price: last.close,
      atr: null,
      vwap: null,
      bars,
      armedLevels: [level],
      atMs: nowMs,
    });
    // Either a signal naming the level, or rejections naming it: both prove the level
    // reached the engine with its identity. (A fill needs a qualifying selling
    // confirmation, which the bare fixture deliberately does not fabricate.)
    const namesLevel =
      armed.signal?.keyLevelId === level.id ||
      armed.rejections.some((r) => r.keyLevelId === level.id);
    expect(namesLevel).toBe(true);

    const disarmed = engine.evaluate({
      symbol: DEV_FIXTURE_SYMBOL,
      price: last.close,
      atr: null,
      vwap: null,
      bars,
      armedLevels: [],
      atMs: nowMs + 1,
    });
    expect(disarmed.signal).toBeNull();
    expect(disarmed.rejections).toHaveLength(0);
  });
});
