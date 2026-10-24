import { aggregate2Minute } from './src/paper/hammerWindow';
import { hammerBars, interestingCandleMinutes } from './src/paper/__tests__/fixtures';

const LEVEL_PRICE = 100;
const FIRST_CANDLE = 594;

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

let bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[0]+1)*2);
console.log(aggregate2Minute(bars).filter(c=>c.complete).map(c=>({s:c.startMinute,close:c.close,high:c.high})));
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[1]+1)*2);
console.log(aggregate2Minute(bars).filter(c=>c.complete).map(c=>({s:c.startMinute,close:c.close,high:c.high})));
