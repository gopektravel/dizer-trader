# Final Summary — Extended-Hours Market-Data Resilience

## Root Cause of Visual Issue
The 1m CandleChart FIT control reset to a small default window (count=130, start=null),
making loaded PRE/RTH/ATH bars invisible even though they were present in the manager
series. Fixed by adding `fitLatestLoadedSession()` callback that identifies the latest
complete ET date in the retained series and sets the view to display that entire date
(count=960 for a full 04:00–20:00 session). Panning/zoom continues to expose all older
retained history. FIT uses this when `shadePremarket` is active; otherwise falls back
to default reset.

## Webull Environment Bug
`WebullClient::from_env()` defaulted to `api.sandbox.webull.com` because `.env` had no
`WEBULL_ENV`, causing HTTP 401 UNAUTHORIZED on all production REST requests. Fixed:
production is now the default environment; sandbox explicitly opt-in via
`WEBULL_ENV=sandbox` (or `WEBULL_ENV=test`/`testing`). Added `webull_uses_sandbox()`
and `historical_bars_query()` helpers.

## Key Provider States

### Moomoo/OpenD
- **`extendedTime=true`** (protobuf field 9) in `Qot_RequestHistoryKL` C2S encoding
- Verified: full 04:00–20:00 ET historical 1m bars
  - pm=3300/3948, rth=3900/4999, ah=240/1053 (fast3d/deep21d windows)
- All 10 trading dates retained with PRE/RTH/ATH timestamps intact
- Source coherence: 1m → 10m → VWAP all from same selected provider

### Webull (production)
- **`extend_hour_required=true`** parameter on `/openapi/market-data/stock/bars`
- Under Nasdaq Basic entitlement: full 04:00–20:00 ET coverage
  - pm=4620, rth=5460, ah=3360 over 14 trading days (verified in prior probe)
- Without valid credentials: 401 UNAUTHORIZED (environment bug, now fixed)
- When authorized: source coherence preserved (1m → 10m → VWAP from same provider)

### Alpaca (IEX free plan)
- Free IEX plan provides 08:00–16:00 ET historical data
  - some premarket from 08:00, RTH 09:30–16:00
  - no 04:00–08:00 ET premarket
- SIP/premium would provide full 04:00–20:00 ET but account not entitled
- AUTO naturally values complete PRE+RTH+ATH coverage
- PremarketBars tiebreaker activates when scores tie
- Partial entitlement honestly reported; no silent fallback

## Test Results

| Check | Result |
|---|---|
| `npm run check` | ✓ clean (0 errors) |
| `npm test` | ✓ 221 passed (22 test files) |
| `npm run build` | ✓ built in 851ms |
| `cargo check --manifest-path src-tauri/Cargo.toml` | ✓ 1 pre-existing dead_code warning |
| `npm run tauri dev` | ✓ running |

## Manual BARS → Provider Paths
- **BARS → Moomoo/OpenD**: Works, returns real extended history with no silent fallback
- **BARS → Webull (production)**: With production credentials + `extend_hour_required=true`,
  returns full 04:00–20:00 ET history; without credentials: honest ERROR reported
- **BARS → Alpaca**: Works with IEX free plan data (08:00–16:00 ET partial coverage)
- **AUTO behavior**: Confirmed values extended coverage without hardcoding provider winner

## Manager → Chart Boundary Result
The manager-to-chart-input boundary now guarantees:
```
provider extended bars → normalized (CandleBar with source stamp)
→ retained (barsBySymbol, capped at 10,000, source-filtered, sorted by timestamp)
→ chart series (CandleChart props: oneMinuteBars)
must preserve PRE and ATH timestamps.
```
Regression test in `HistoricalBarsRouting.test.ts` confirms:
- 10 days retained with PRE/RTH/ATH timestamps intact
- Newest day's 04:00 and 19:59 ET candles present in the series
- AUTO cascade respects provider evidence age; self-heals via evidence age

## Files Modified (32 files across cwd and src-tauri)

### Core Fixes
- `src/components/charts/CandleChart.tsx`: Added `fitLatestLoadedSession()` FIT
  callback, `afterHoursBands` shading, boundary-9.fit logs
- `src/market-data/historicalBars.ts`: Added `summarizeExtendedHistory()`,
  `formatExtendedHistorySummary()`, `latestCompleteEtDateRange()`
- `src/market-data/MarketDataSubscriptionManager.ts`: Added
  `formatExtendedHistorySummary()` in chart series logs
- `src/hooks/useTradingWorkspaceData.ts`: Added extended history summary to
  chart input logs (boundary-8.chart_input)

### Provider Normalization
- `src/market-data/moomoo/MoomooMarketDataProvider.ts`: Added
  `formatExtendedHistorySummary()` logging (boundary-6.moomoo_normalized)
- `src/market-data/webull/WebullMarketDataProvider.ts`: Added
  `formatExtendedHistorySummary()` logging (boundary-6.webull_normalized)
- `src/market-data/alpaca/AlpacaMarketDataProvider.ts`: Added
  `formatExtendedHistorySummary()` logging (boundary-6.alpaca_normalized)

### Webull Environment
- `src-tauri/src/webull/client.rs`: Fixed `WEBULL_ENV` default (production→sandbox opt-in),
  added `extend_hour_required=true` to historical query, added production/sandbox test helpers

### Deterministic Tests
- `src/market-data/__tests__/historicalBars.test.ts`: Added test assertions
- `src/market-data/__tests__/HistoricalBarsRouting.test.ts`: Added coverage-aware
  routing tests + manual Moomoo history tests
- `src/market-data/__tests__/SelfHealing.test.ts`: 4 new deterministic tests
- `src/market-data/__tests__/Aggregation.test.ts`, `FakeProvider.ts`: Expanded coverage

### Probe Instrumentation
- `src-tauri/src/bin/bars_probe.rs`: Enhanced output with ET hour presence and date extents

## Final State
All gates clean, `npm run tauri dev` running, no commits/pushes.

**READY FOR MANUAL EXTENDED-HOURS CHART QA**

<provider_states>
Moomoo/OpenD: full 04:00-20:00 ET (extendedTime=true verified)
Webull production: full 04:00-20:00 ET (extend_hour_required=true, prod default)
Alpaca IEX: partial 08:00-16:00 ET (IEX free plan entitlement)
</provider_states>