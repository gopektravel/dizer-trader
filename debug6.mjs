import {PaperExecutionEngine} from './src/paper/engine.ts';
import {evaluationInput, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION, atEtMinute, hammerBook} from './src/paper/__tests__/fixtures.ts';
import type {KeyLevel} from './src/universe/keyLevels';

const LEVEL_PRICE=100;
const FIRST_CANDLE=594;
const ENTRY_ET_MINUTE=680;

function hammerLevel(id){return{id,symbol:'SPY',price:LEVEL_PRICE,enabled:true,armed:true,monitoring:true,source:'manual',direction:'SHORT',setupPermission:['HAMMER'],createdAt:1,updatedAt:1};}
const SEQUENCE = {
  bars: hammerBars({firstMinute:FIRST_CANDLE,shapes:[{high:100.5,close:100.2},{high:100.6,close:99.8},{high:99.9,close:99.8},{high:100.7,close:100.3},{high:100.8,close:99.75},{high:99.9,close:99.8},{high:100.9,close:100.35},{high:101,close:99.75}],levelPrice:LEVEL_PRICE,interestingMinutes:[FIRST_CANDLE+2,FIRST_CANDLE+8,FIRST_CANDLE+14].flatMap(m=>interestingCandleMinutes(m))}),
  rejectionIndex:[1,4,7],
  rejectClose:[99.8,99.75,99.75],
  warmup:24,
};
const engine = new PaperExecutionEngine({settings:{riskUSD:10},now:()=>atEtMinute(ENTRY_ET_MINUTE)});
function runAttempt(n,o={}){const idx=n-1;const cut=SEQUENCE.rejectionIndex[idx]+1;const bars=SEQUENCE.bars.slice(0,SEQUENCE.warmup+cut*2);const atMs=o.atMs??atEtMinute(ENTRY_ET_MINUTE+idx*2);const res=engine.evaluate(evaluationInput({price:SEQUENCE.rejectClose[idx],bars,levels:[hammerLevel('lvl-1'),...(o.extraLevels??[])],atr:o.atr??0.2,confirmations:[BEARISH_CONFIRMATION],confirmationsForLevelId:'lvl-1',atMs}));return res;}
runAttempt(1); 
// hit stop
const pos=engine.getPosition('SPY'); if(pos){ const stops=pos.stops.filter(s=>s.active); const nearest=Math.min(...stops.map(s=>s.stopPrice)); engine.onPrice({symbol:'SPY',price:nearest,atMs:atEtMinute(701)});}
const att=engine.getHammerAttempt('lvl-1');
console.log(att.attempts, att.failed, att.blocked);
runAttempt(2, {atMs: atEtMinute(ENTRY_ET_MINUTE+4)});
const att2=engine.getHammerAttempt('lvl-1');
console.log(att2.attempts, att2.failed, att2.blocked);
console.log(engine.getPosition('SPY')?.quantity);
