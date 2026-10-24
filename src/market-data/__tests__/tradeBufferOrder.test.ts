/// <reference types="node" />
/**
 * REGRESSION COVER — the print buffer keeps every admitted print, in order.
 *
 * The buffer is bounded (400/symbol) and ordered by timestamp. The fast path avoids a full
 * sort when prints arrive in order; an out-of-order print must still be placed correctly and
 * never dropped.
 */

import { describe, expect, it } from 'vitest';
import { MarketDataProviderRegistry } from '../MarketDataProviderRegistry';
import { MarketDataSubscriptionManager } from '../MarketDataSubscriptionManager';
import { FakeProvider } from './FakeProvider';

const ts = 1_700_000_000_000;
const print = (timestamp: number) => ({ symbol: 'AAPL', source: 'F', price: 100, size: 10, timestamp });

describe('print buffer ordering', () => {
  it('keeps every print and sorts an out-of-order arrival', async () => {
    const registry = new MarketDataProviderRegistry();
    const fake = new FakeProvider('F', [], null);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');

    fake.emitTrade(print(ts + 3000)); // in order (fast path)
    fake.emitTrade(print(ts + 1000)); // out of order
    fake.emitTrade(print(ts + 2000));
    fake.emitTrade(print(ts + 4000)); // in order again

    const prints = manager.getTradePrints('AAPL');
    expect(prints.map((p) => p.timestamp)).toEqual([ts + 1000, ts + 2000, ts + 3000, ts + 4000]);
  });

  it('never drops a print for sharing price/size/time (only the cap bounds the buffer)', async () => {
    const registry = new MarketDataProviderRegistry();
    const fake = new FakeProvider('F', [], null);
    registry.register(fake);
    const manager = new MarketDataSubscriptionManager(registry);
    await manager.watchSymbol('AAPL');

    // Three genuinely distinct prints that happen to share every field except order.
    fake.emitTrade(print(ts));
    fake.emitTrade(print(ts));
    fake.emitTrade(print(ts));
    expect(manager.getTradePrints('AAPL')).toHaveLength(3);
  });
});
