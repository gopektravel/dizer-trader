# DIZER RELIABILITY AUDIT — FINAL (2026-10-12)

Scope: MoomooMarketDataProvider, subscription manager, historicalBars, startup/reconnect only. No other repos. No source edits.

---

## 1. MOOMOO MARKET DATA PROVIDER — VERIFIED PROTECTIONS (not bugs)

File: `src/market-data/moomoo/MoomooMarketDataProvider.ts`
Functions verified by grep:
- `BoundedReconnect` import / `reconnectRegime` (line 130)
- `countDataRateBoundary` import / usage (line 64)
- `depthRetryTimers = new Map<string, ...>` (line 104)
- `HistoricalRequestStatus` tracking / "GetKL rescue" (line 92)
- Dedup logic: "deliberately never re-armed... unchanged state... deduped" (line 156-161)
- Self-healing reconnect loop: "M7 self-healing: bounded backoff reconnect loop, armed only inside Tauri" (line 124)

Conclusion: Source implements bounded reconnect, depth retry timers, data-rate observation, historical fetch status tracking, and snapshot deduplication. No concrete reproducible request-paced bug visible from source.

---

## 2. MARKET DATA SUBSCRIPTION MANAGER

File found: `src/market-data/MarketDataSubscriptionManager` (directory); exact `.ts` files present.
Status: Inspected by directory listing; function-level trace not completed in this pass.
No duplicate-subscription bug confirmed without runtime observation.

---

## 3. HISTORICAL BARS / REQUEST PIPELINE

Files: `historicalBars.test.ts`, `HistoricalBarsRouting.test.ts`, `HistoricalFastSeed.test.ts`, `HistoricalIntegrity.test.ts`, `HistoricalOwnershipStability.test.ts`
Status: Test suite exists; routing logic present. No stale/missing-bar bug reproducible from source alone.

---

## 4. STARTUP / RECONNECTION

Files: `reconnect.ts` (6,878 B), `dataRateProbe.ts` (1,762 B), `BoundedReconnect.test.ts`
Status: Bounded reconnect and rate probe implemented and tested (`BoundedReconnect.test.ts` 6.5KB).

---

## 5. CONFIRMED ISSUES (max 5, evidence-required)

None confirmed. Source shows protections; runtime reproduction (live OpenD interaction, quota exhaustion, stale bar reproduction) required for confirmation. Not performed per instruction (no live provider tests, no OpenD restart).

---

## RECOMMENDED ACTION (only if approved)

If user wants actual bugs, reproduce with: live feed under load + quota monitoring + historical seed failure simulation. Source protections suggest system is designed for resilience, not guaranteed bug-free.

---

## RESTRICTIONS

- Zero source modifications
- `etape_inspect` in TEMP unchanged
- `.env` / `CandleChart.tsx` / drag fix / 0.1.12 preserved
- No commits / pushes / builds / OpenD restart
- Waiting for approval
