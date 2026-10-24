import { PaperExecutionEngine } from './src/paper/engine';
import { evaluationInput, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION, atEtMinute } from './src/paper/__tests__/fixtures';
import type { KeyLevel } from './src/universe/keyLevels';

const LEVEL_PRICE = 100;
const FIRST_CANDLE = 594;
const ENTRY_ET_MINUTE = 680;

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
  rejectClose: [99.8, 99.75, 99.75] as const,
  warmup: 24,
};

const engine = new PaperExecutionEngine({ settings: { riskUSD: 10 }, now: () => atEtMinute(ENTRY_ET_MINUTE) });
function runAttempt(n: 1|2|3, options:any={}) {
  const idx = n-1;
  const cut = SEQUENCE.rejectionIndex[idx]+1;
  const bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + cut*2);
  const atMs = options.atMs ?? atEtMinute(ENTRY_ET_MINUTE + idx*2);
  const res = engine.evaluate(evaluationInput({price:SEQUENCE.rejectClose[idx], bars, levels:[hammerLevel('lvl-1')], atr:options.atr??0.2, confirmations:[BEARISH_CONFIRMATION], confirmationsForLevelId:'lvl-1', atMs}));
  return res;
}
// step by step like the tracker test
let bars;
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[0]+1)*2);
engine.evaluate(evaluationInput({price:SEQUENCE.rejectClose[0], bars, levels:[hammerLevel('lvl-1')], atr:0.2, confirmations:[BEARISH_CONFIRMATION], confirmationsForLevelId:'lvl-1', atMs: bars[bars.length-1].timestamp}));
// hit stop
const pos = engine.getPosition('SPY')!;
const stops = pos.stops.filter(s=>s.active);
engine.onPrice({symbol:'SPY', price: Math.min(...stops.map(s=>s.stopPrice)), atMs: atEtMinute(701)});
// add more bars up to end of candle3 and eval
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (3+1)*2);
engine.evaluate(evaluationInput({price: bars[bars.length-1].close, bars, levels:[hammerLevel('lvl-1')], atr:0.2, confirmations:[BEARISH_CONFIRMATION], confirmationsForLevelId:'lvl-1', atMs: bars[bars.length-1].timestamp}));
// full attempt 2
bars = SEQUENCE.bars.slice(0, SEQUENCE.warmup + (SEQUENCE.rejectionIndex[1]+1)*2);
const res = engine.evaluate(evaluationInput({price:SEQUENCE.rejectClose[1], bars, levels:[hammerLevel('lvl-1')], atr:0.2, confirmations:[BEARISH_CONFIRMATION], confirmationsForLevelId:'lvl-1', atMs: bars[bars.length-1].timestamp}));
console.log(res.signal?.setup, engine.getPosition('SPY')?.quantity);
console.log(engine.getHammerAttempt('lvl-1'));
