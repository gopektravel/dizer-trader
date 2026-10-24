import { PaperExecutionEngine } from './src/paper/engine';
import { evaluationInput, atEtMinute, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION, hammerEngine } from './src/paper/__tests__/fixtures';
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
function hammerBook(interestingOn: number) {
  return hammerBars({firstMinute:FIRST_CANDLE,shapes:[{high:100.5,close:100.2},{high:100.45,close:99.8}],levelPrice:LEVEL_PRICE,interestingMinutes:interestingCandleMinutes(interestingOn)});
}
function openHammer(engine: any, options: any = {}) {
  const atMs = options.atMs ?? atEtMinute(ENTRY_ET_MINUTE);
  const atr = options.atr === undefined ? 0.2 : options.atr;
  engine.evaluate(evaluationInput({price:99.8, bars:hammerBook(FIRST_CANDLE+2), levels:[hammerLevel(options.keyLevelId??'lvl-1')], atr, confirmations:[BEARISH_CONFIRMATION], atMs}));
}
const engine = new PaperExecutionEngine({settings:{riskUSD:10},now:()=>atEtMinute(ENTRY_ET_MINUTE)});
openHammer(engine,{atr:0.2});
const stops = engine.getPosition('SPY')!.stops.filter((s:any)=>s.active);
const atrStop = Math.min(...stops.map((s:any)=>s.stopPrice));
engine.onPrice({symbol:'SPY',price:atrStop,atMs:atEtMinute(701)});
const atMs = atEtMinute(ENTRY_ET_MINUTE+4);
openHammer(engine,{atr:0.2,atMs});
console.log(engine.getPosition('SPY')?.quantity, engine.getPosition('SPY')?.lots?.length);
console.log(engine.getHammerAttempt('lvl-1'));
