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

function runAttempt(n: 1 | 2 | 3, options: any = {}) {
  const idx = n - 1;
  const cut = SEQUENCE.rejectionIndex[idx] + 1;
  const totalBars = SEQUENCE.warmup + cut * 2;
  const bars = SEQUENCE.bars.slice(0, totalBars);
  const atMs = options.atMs ?? atEtMinute(ENTRY_ET_MINUTE + idx * 2);
  const res = engine.evaluate(
    evaluationInput({
      price: SEQUENCE.rejectClose[idx],
      bars,
      levels: [hammerLevel('lvl-1'), ...(options.extraLevels ?? [])],
      atr: options.atr ?? 0.2,
      confirmations: [BEARISH_CONFIRMATION],
      confirmationsForLevelId: 'lvl-1',
      atMs,
    })
  );
  console.log('ATT', n, res.signal?.setup, 'pos=', engine.getPosition('SPY')?.quantity, 'rejs=', res.rejections.length);
  return res;
}

runAttempt(1);
// hit stop
const pos = engine.getPosition('SPY');
if (pos && pos.stops.some(s=>s.active)) {
  const s = pos.stops.filter(x=>x.active).map(x=>x.stopPrice);
  engine.onPrice({symbol:'SPY', price: Math.min(...s), atMs: atEtMinute(701)});
}
console.log('after stop pos=', engine.getPosition('SPY')?.quantity, 'attempt=', engine.getHammerAttempt('lvl-1'));
runAttempt(2, {atMs: atEtMinute(ENTRY_ET_MINUTE+4)});
console.log('final pos=', engine.getPosition('SPY')?.quantity, 'attempt=', engine.getHammerAttempt('lvl-1'));
