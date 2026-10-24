import { PaperExecutionEngine } from './src/paper/engine';
import { evaluationInput, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION, atEtMinute, hammerBook } from './src/paper/__tests__/fixtures';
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

function hammerEngine(settings?: Partial<any>) {
  return new PaperExecutionEngine({
    settings: { riskUSD: 10, startingBalanceUSD: 1000, ...settings },
    now: () => atEtMinute(ENTRY_ET_MINUTE),
  });
}

function openHammer(engine: any, options: any = {}) {
  const atMs = options.atMs ?? atEtMinute(ENTRY_ET_MINUTE);
  const atr = options.atr === undefined ? 0.2 : options.atr;
  engine.evaluate(
    evaluationInput({
      price: 99.8,
      bars: hammerBook(FIRST_CANDLE + 2),
      levels: [hammerLevel(options.keyLevelId ?? 'lvl-1')],
      atr,
      confirmations: [BEARISH_CONFIRMATION],
      atMs,
    })
  );
}

const engine = hammerEngine();
openHammer(engine, { atr: 0.2 });
const stops = engine.getPosition('SPY')!.stops.filter((s) => s.active);
const atrStop = Math.min(...stops.map((s) => s.stopPrice));
engine.onPrice({ symbol: 'SPY', price: atrStop, atMs: atEtMinute(701) });
console.log('after partial:', engine.getPosition('SPY')?.quantity, engine.getHammerAttempt('lvl-1'));
const atMs = atEtMinute(ENTRY_ET_MINUTE + 4);
openHammer(engine, { atr: 0.2, atMs });
console.log(engine.getPosition('SPY')?.quantity, engine.getPosition('SPY')?.lots.length);
console.log(engine.getHammerAttempt('lvl-1'));
