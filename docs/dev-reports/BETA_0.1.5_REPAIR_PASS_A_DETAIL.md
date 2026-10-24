# Beta 0.1.5 Repair Pass A — Volume pipeline diagnosis (detailed)

## Findings
- Dedup: Alpaca/Webull use provider-native tradeId (bounded recent set); Moomoo has no id → preserved. No "price/size/time" dedup. Manager buffer 400 capped; every admitted print preserved.
- 1m forming: `applyTradeToFormingMinute` updates `last.volume += size` on same minute (before cap effects in rendering), creates new minute on boundary. `actualVolume` prefers bar.volume when >0, else print-sum (cumulativeMinuteVolume over retained prints). 
- Historical vs stream merge: bootstrap/backfill independent; no overwrite of completed historical bars by forming except normal merge rules.
- No minute-level diagnostics exist to compare historical vs stream-aggregated vs final displayed with trade counts.

## Diagnostic tool (dev-only, additive)
Add dev-only minute diagnostics to manager:
- `minuteDiagEnabled()` reads `localStorage.getItem('dizer:md:diag') === 'true'` (or env in dev). Default false.
- Per symbol: `minuteTradeIn` map minEt -> received count; `minuteIdDiscard` map minEt -> discarded (by id) count.
- Increment received only when a print is admitted into canonical path (after `admitCanonical` and before/at forming update). Increment id-discard only when a provider would have dropped? But providers drop internally; manager doesn’t see drops. Better: track at provider boundary and expose counters, or alternatively count “attempted vs emitted” by wiring a small counter object passed to providers? Simpler: add `onTradeDiscardedId?(sym)` hook not needed. Alternatively, record received at manager admit (canonical) and also have providers expose discard counts via provider instance (dev-only). But changing provider interfaces is invasive.

Easier manager-only: count `tradesReceivedCanonical` (admitted to forming/print buffer) per minute; cannot see provider id discards from manager side. But user question is “are we dropping real trades?” — providers already answer: Alpaca/Webull drop only repeated ids (tested). Moomoo drops none. So provider-level dedup is correctness-preserving. 
Still useful to show per-minute: final displayed volume (from bar series + forming), whether complete/provisional, coverage/freshness.

Add dev-only API:
```ts
interface MinuteDiag { minuteStartEt:number; complete:boolean; provisional:boolean; displayedVolume:number; historicalVolume?:number; streamVolume?:number; tradesReceivedCanonical:number; dedupByIdApplied:boolean; }
getMinuteDiag(sym:string,minEt:number): MinuteDiag|null
setMinuteDiagEnabled(v:boolean):void
```
Populate using existing state (bars, forming, print buffer). No payload logging.

## Safety
Additive, dev-only, default off, no credentials, no strategy changes. No fabrication.

## Tests
tsc clean; no existing tests affected. Add no tests yet (diagnostic only). After fixes, add regression tests.

Next: implement minimal manager-only diag (no provider interface changes). Then Pass B VMOM V2.