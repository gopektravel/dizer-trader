import { PaperExecutionEngine } from './src/paper/engine';
import { evaluationInput, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION, atEtMinute } from './src/paper/__tests__/fixtures';
import type { KeyLevel } from './src/universe/keyLevels';
const LEVEL_PRICE=100,FIRST_CANDLE=594,ENTRY_ET_MINUTE=680;
function hammerLevel(id:string):KeyLevel{return{id,symbol:'SPY',price:LEVEL_PRICE,enabled:true,armed:true,monitoring:true,source:'manual',direction:'SHORT',setupPermission:['HAMMER'],createdAt:1,updatedAt:1}};
const SEQUENCE={bars:hammerBars({firstMinute:FIRST_CANDLE,shapes:[{high:100.5,close:100.2},{high:100.6,close:99.8},{high:99.9,close:99.8},{high:100.7,close:100.3},{high:100.8,close:99.75},{high:99.9,close:99.8},{high:100.9,close:100.35},{high:101,close:99.75}],levelPrice:LEVEL_PRICE,interestingMinutes:[FIRST_CANDLE+2,FIRST_CANDLE+8,FIRST_CANDLE+14].flatMap(m=>interestingCandleMinutes(m))}),rejectionIndex:[1,4,7]as const,rejectClose:[99.8,99.75,99.75]as const};
function hammerEngine(){return new PaperExecutionEngine({settings:{riskUSD:10,startingBalanceUSD:1000},now:()=>atEtMinute(ENTRY_ET_MINUTE)})}
function runAttempt(engine:any,n:1|2|3,options:any={}){const idx=n-1;const cut=(SEQUENCE.rejectionIndex as any)[idx]+1;const totalBars=24+cut*2;const bars=SEQUENCE.bars.slice(0,totalBars);const atMs=options.atMs??atEtMinute(ENTRY_ET_MINUTE+idx*2);return engine.evaluate(evaluationInput({price:(SEQUENCE.rejectClose as any)[idx],bars,levels:[hammerLevel('lvl-1'),...(options.extraLevels??[])],atr:options.atr??0.2,confirmations:[BEARISH_CONFIRMATION],confirmationsForLevelId:'lvl-1',atMs}));}
const e=hammerEngine();
runAttempt(e,1,{atr:0.2});
const stops=e.getPosition('SPY')!.stops.filter((x:any)=>x.active);
e.onPrice({symbol:'SPY',price:Math.min(...stops.map((x:any)=>x.stopPrice)),atMs:atEtMinute(701)});
runAttempt(e,2,{atr:0.2,atMs:atEtMinute(ENTRY_ET_MINUTE+4)});
console.log(e.getHammerAttempt('lvl-1'));
