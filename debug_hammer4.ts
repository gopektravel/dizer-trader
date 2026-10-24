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
const idx = 0;
const cut = SEQUENCE.rejectionIndex[idx] + 1;
let bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + cut * 2);
tracker.update({ symbol: 'SPY', bars, levels: [hammerLevel('lvl-1')], atMs: bars[bars.length-1].timestamp });

// hit stops - window shouldn't fire again; but after partial stop, level remains armed; window is DONE
const v1 = tracker.update({symbol:'SPY',bars,levels:[hammerLevel('lvl-1')],atMs:bars[bars.length-1].timestamp}).get('lvl-1');
console.log(v1?.expiredWithoutRejection);

const idx2 = 1;
const cut2 = SEQUENCE.rejectionIndex[idx2] + 1;
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + cut2 * 2);
const v2 = tracker.update({symbol:'SPY',bars,levels:[hammerLevel('lvl-1')],atMs:bars[bars.length-1].timestamp}).get('lvl-1');
console.log(v2);
