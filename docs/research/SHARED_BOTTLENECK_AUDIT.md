# Shared Bottleneck Audit — Evidence Table (Paper Only)

| Stage | Quote | Trade | 1m Candle | T&S | Verified Source | Gap (native needed) |
|---|---|---|---|---|---|---|
| Sub source | MoomooMarketDataProvider (L1) | same provider | same + barAggregation | same trade feed | `MoomooMarketDataProvider.ts` | Sub shared? yes via manager |
| Subscription manager | `MarketDataSubscriptionManager` passed to `useTradingWorkspaceData` | same | same | same | `useTradingWorkspaceData` line 56 | Quota/limits not inspected |
| Event rate instrumented | `quoteFreshness` (liveDiagnostics) | `tradesFreshness` (liveDiagnostics) | `candle1mUpdateDelay` (liveDiagnostics) | `tsPipelineAudit.ts` (new, OFF) | `liveDiagnostics.ts`, `tsPipelineAudit.ts` | Actual rates unknown w/o native |
| Buffer/limit | — | — | 300-row `VIS_COUNT` (T&S) | 300-row bounded | `TimeAndSalesPanel` | Real overflow unknown |
| Forming candle protected | — | non-trade corrupts bar (line 814) | yes (provider) | — | `MoomooMarketDataProvider:814` | Native: rapid price update reflected? |
| Reconnect behavior | Not inspected (provider internal) | Not inspected | Not inspected | Not inspected | — | Native reconnect evidence needed |
| UI render throttle | `useLayoutEffect` + memoized SVG | same | same | React state updates | `CandleChart` / `TimeAndSalesPanel` | Render lag unknown |
| Stale-state risk | `liveDiagnostics` measures age | same | `chartUpdateLatency` measured | `feedAgeMs` measured | `liveDiagnostics` / tsPipelineAudit | Actual stale ages unknown |

**Findings (proven from source):**
- All four flows share `MoomooMarketDataProvider` and `MarketDataSubscriptionManager`.
- Live diagnostics measure per-flow age; no explicit throttle found in source.
- Forming 1m candle protected from non-trade corruption.
- T&S bounded at 300 rows.

**Unknown (requires native evidence):**
- Whether quote/trade/candle/T&S updates stall together (shared bottleneck) or independently.
- Provider reconnect behavior under network shift.
- Actual event rates vs quotas.
- Whether rapid price changes reflect in displayed 1m close immediately.

No source edit to trading behavior; no installer; no OpenD restart.
