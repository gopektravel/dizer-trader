import { HammerWindowTracker } from './src/paper/hammerWindow';
import { hammerBars, interestingCandleMinutes } from './src/paper/__tests__/fixtures';
import type { KeyLevel } from './src/universe/keyLevels';

const LEVEL_PRICE = 100;
const FIRST_CANDLE = 594;

function hammerLevel(id: string): KeyLevel {
  return {
    id, symbol: 'SPY', price: LEVEL_PRICE, enabled: true, armed: true, monitoring: true,
    source: 'manual', direction: 'SHORT', setupPermission: ['HAMMER'], createdAt: 1, updatedAt: 1,
  };
}

const SEQUENCE = {
  bars: hammerBars({
    firstMinute: FIRST_CANDLE,
    shapes: [
      { high: 100.5, close: 100.2 },
      { high: 100.6, close: 99.8 },
      { high: 99.9, close: 99.8 },
      { high: 100.7, close: 100.3 },
      { high: 100.8, close: 99.75 },
      { high: 99.9, close: 99.8 },
      { high: 100.9, close: 100.35 },
      { high: 101, close: 99.75 },
    ],
    levelPrice: LEVEL_PRICE,
    interestingMinutes: [FIRST_CANDLE + 2, FIRST_CANDLE + 8, FIRST_CANDLE + 14].flatMap((m) =>
      interestingCandleMinutes(m)
    ),
  }),
  rejectionIndex: [1, 4, 7] as const,
  warmup: 24,
};

const tracker = new HammerWindowTracker();
// Simulate: level becomes DONE after window ends, fired or not - then price returns to level
// First, feed up to attempt 1
let bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[0]+1)*2);
tracker.update({symbol:'SPY', bars, levels:[hammerLevel('lvl-1')], atMs: bars[bars.length-1].timestamp});
// mark fired
tracker.markFired('lvl-1');
// feed same bars again? no, cursor moved. Better to feed incrementally conceptually
// Or just feed the full set including return
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (3+1)*2); // up to candle 3 ends
let res = tracker.update({symbol:'SPY', bars, levels:[hammerLevel('lvl-1')], atMs: bars[bars.length-1].timestamp});
console.log('after candle3:', res.get('lvl-1')?.open, res.get('lvl-1')?.fired, res.get('lvl-1')?.rejection?.index);
// feed including return candle (candle 2 in attempt2 sequence is at pos 4? let us see)
// attempt2 adds candles 2,3,4,5? rejection is at index 4, cut is 5; so adds candle 2,3,4,5 = 4 candles = 8 bars
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[1]+1)*2);
res = tracker.update({symbol:'SPY', bars, levels:[hammerLevel('lvl-1')], atMs: bars[bars.length-1].timestamp});
console.log(res.get('lvl-1'));
