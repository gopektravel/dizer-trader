# Beta 0.1.5 Repair Pass A — Volume pipeline diagnosis (P0)

Status: in progress.

## Findings

- Dedup (1.4): only provider-native tradeId drops repeats (Alpaca/Webull). Moomoo has no trade id → preserves events (never drops on price/size/time). This matches the requirement “never deduplicate merely because price/size/time match”.
- Manager: per-print feed gate, bounded 400-print buffer, in-order fast path, sorts only when out of order; every admitted print preserved. 1m forming aggregation updates volume by +size on same minute; creates new minute on boundary.
- No existing minute-level diag counters (tradesReceived/tradesDiscarded). Need dev-only diagnostic to compare per 1m: historical volume, stream-aggregated, final displayed, counts, coverage/freshness, complete/provisional.

## Additions (dev-only, non-invasive)

1. `MarketDataSubscriptionManager`:
- Add `minuteDiagEnabled` (env or `localStorage` `dizer:md:diag`), off by default.
- Track `minuteTradeIn: Map<sym, Map<minEt, number>>`, `minuteTradeDiscardId: Map<...>` (Alpaca/Webull). For Moomoo we can count received but cannot count id-discards; mark `dedupApplied=false`.
- On trade received from provider path: increment received (by provider id bucket). On provider discard (before emit to manager) we don’t see here; but we can also count at manager admit? Or better, count in providers and expose via a small hook? Alternatively, count at manager boundary when admitted to canonical print+forming: `tradesReceived` increments only on admitCanonical path into forming buffer.
- Add `getMinuteDiag(sym, minEt)` returning dev-only structure.

2. Dev UI toggle + panel (e.g. `DevMinuteDiagPanel.tsx`) — only in dev build or when flag set.

Constraints: no credentials logged, no payload logging, additive only. No changes to strategy rules. 

## Risks

Without recorded real tape vs reference, “incorrect vs reference” cannot be proven. This tool is to help user compare specific minutes. 

## Next

Add minimal diag counters to manager and providers (or manager-only). Implement. Then add panel. Then run tests.