import { describe, expect, it } from 'vitest';
import { PaperExecutionEngine } from '../engine';
import { sanitizePersistedState } from '../persistence';
import { atEtMinute } from './fixtures';
import { ENTRY_ET_MINUTE, TRADE_SYMBOL, hammerEngine, openHammerShort } from './positionHelpers';
import { INTERESTING_VOLUME_CONFIRMATION } from './fixtures';

const SYMBOL = TRADE_SYMBOL;

describe('vwapAddCount persistence restart test', () => {
  it('a consumed Hammer VWAP ADD cannot be reused after restart', () => {
    const engine = hammerEngine({ startingBalanceUSD: 1_000, riskPercent: 1 });
    openHammerShort(engine, { atr: 0.2 });
    engine.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(ENTRY_ET_MINUTE + 1) });
    engine.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(ENTRY_ET_MINUTE + 1),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(engine.getAddCount(SYMBOL)).toBe(1);

    // Persist and restore
    const payload = engine.exportState(atEtMinute(ENTRY_ET_MINUTE + 2));
    const sanitized = sanitizePersistedState(JSON.parse(JSON.stringify(payload)));
    expect(sanitized).not.toBeNull();
    const restored = PaperExecutionEngine.fromPersistedState(sanitized!, { now: () => atEtMinute(700) });
    expect(restored.getAddCount(SYMBOL)).toBe(1);

    // Try to do another VWAP ADD on the restored engine - should be refused
    restored.onPrice({ symbol: SYMBOL, price: 99.9, atMs: atEtMinute(701) });
    restored.onPrice({ symbol: SYMBOL, price: 99.7, atMs: atEtMinute(702) });
    const events = restored.evaluateVwapAdd({
      symbol: SYMBOL,
      price: 99.7,
      vwap: 99.73,
      atr: 0.2,
      atMs: atEtMinute(702),
      atrSource: 'INPUT_OVERRIDE',
      confirmations: [INTERESTING_VOLUME_CONFIRMATION],
    });
    expect(events.some((e) => e.reasonCode === 'VWAP_ADD_LIMIT_EXCEEDED')).toBe(true);
  });
});
