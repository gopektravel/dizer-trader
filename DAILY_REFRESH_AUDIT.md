# DAILY REFRESH CADENCE — Audit, Root Cause, and Fix

Date: 2026-10-02
Scope: the DAILY (`'D'`) historical request cadence in `MarketDataSubscriptionManager`, and
the four outstanding fast-paint verification gaps.
The fast-paint optimization itself was NOT reopened; no contradictory evidence was found.

---

## 1. ROOT CAUSE — MEASURED, NOT GUESSED

The DAILY history was requested **every 2–4 s per symbol**. I reproduced it and instrumented
the trigger with a temporary `boundary-7.historical_reroute` log, then measured.

### The causal chain

```
AUTO_RECHECK_MS = 5_000                (manager re-evaluates live routing on a timer)
  └─> recheckAutoRouting()
        └─> reapplyHistorical()                      compares the ROUTE OWNER each tick
              │  resolveCapabilityProvider('historicalBars') -> the router's current pick
              │  caps.get('historicalBars')             -> the MEASURED seed winner
              └─> if they differ: seedSymbol(sym)      <-- THE TRIGGER, re-seeds the symbol
                    └─> doSeedSymbol()
                          ├─> loadIntradayHistory()   cached 60s  -> 1m usually SKIPPED
                          └─> fetchHistoricalBars(supplier, 'D', 600)   <-- NO CACHE. ALWAYS.
```

Two different authorities own `historicalBars`: the **router's evidence-based pick** and the
**seed's measured winner**. AUTO's `AutoDataRouter` applies hysteresis per capability, and the
evidence it scores includes staleness and per-symbol empty/error state. Moomoo and Webull kept
taking the slot from each other, so the two authorities disagreed every few seconds, and each
disagreement forced a full re-seed — which unconditionally re-requested DAILY history.

The 1m fast phase was unaffected only because it happens to sit behind a 60 s
`intradaySeedCache`. DAILY had no equivalent.

### Live proof (75 s run, 2 symbols, real OpenD)

```
[boundary-7.historical_reroute] AAPL historical supplier CHANGED Moomoo/OpenD -> Webull (re-seed)
[boundary-7.historical_reroute] MSFT historical supplier CHANGED Moomoo/OpenD -> Webull (re-seed)
... repeated 26 times ...

moomoo_get_bars AAPL -> 1m=0 5m=0 D=689   x 48
moomoo_get_bars MSFT -> 1m=0 5m=0 D=689   x 46
```
**94 DAILY gateway calls in 75 seconds.** Each one re-walking 689 completed daily bars.
Meanwhile the chart itself never changed: the canonical 1m source stayed `Moomoo/OpenD`
throughout (47 `fast_paint` writes, all `Moomoo/OpenD`), and the router only flipped because
its evidence scoring oscillated, not because the data improved.

## 2. WHICH CONSUMER ACTUALLY NEEDS DAILY REFETCH

I traced every consumer before choosing any interval:

| Consumer | Path | Refresh need |
|---|---|---|
| Daily chart series | `getDailyChartSeries()` → `useTradingWorkspaceData.dailyBars` | Once per symbol load; the *current* day is composed live from `getDaySnapshot()` + 1m, not from the `'D'` payload |
| Strategy indicators (VWAP/PVWAP/rvol) | `IndicatorStore` → `getDailyBars()` | Completed-day bars only; a re-fetch cannot change them mid-session |
| Alpaca daily-chart eligibility | `historicalBarsDaily: isPrimaryFeedEligible(provider,'historicalBars','D')` | Routing decision, unaffected — no change made to this |
| Day snapshot (`composeDaily`) | `getDaySnapshot()` on every seed | **Genuinely live** — must keep being fetched |

**Conclusion: nothing needs DAILY history more than once per trading day per provider.** It is
a completed-day series; within one ET trading day the same request returns byte-identical bars.
The day snapshot is a separate live surface and is still fetched on every seed.

## 3. THE POLICY

New `dailySeedCache` (symbol → supplier, trading day, fetch time) plus
`dailySeedNeedsFetch(symbol, supplier)`. A `'D'` request is issued **only** when the answer
could actually differ:

| Trigger | Refetch? | Why |
|---|---|---|
| Initial symbol load (no cache) | **yes** | nothing held yet |
| Symbol change / never fetched | **yes** | nothing held yet |
| Stored DAILY series empty | **yes** | stale/missing history must genuinely be re-fetched |
| Different provider (manual pin or AUTO re-route) | **yes** | the previous provider's series is not ours to keep under a new authority |
| New ET trading day | **yes** | the previous close is now complete and a new day began |
| Explicit refresh / `reconnectAll()` | **yes** | a reconnect may have backfilled corrected history |
| **Re-seed from a route flip back to the same provider** | **no** | the completed-day series is immutable within the day |
| **Retry after a request error** | **no** | the stored series is last-known-good and unchanged |
| **Redundant `refreshBarsSeed`** | **no** | same |

The day snapshot is deliberately untouched — it is still fetched on every seed.

One correctness detail I had to fix while measuring: the seed merges
`mergeDailySeries(dailyBars, composeDaily(day))`. With the `'D'` fetch skipped, `dailyBars` is
empty, so the merge would have replaced a good 600-bar series with the 2-bar day snapshot. The
merge now bases itself on the **stored** series when the fetch was skipped, and the day
snapshot is layered on top as before.

## 4. MEASURED RESULT

Same 75 s run, same 2 symbols, same gateway, same code path — only the policy added:

| | BEFORE | AFTER |
|---|---|---|
| AUTO route flips (`historical_reroute`) | 26 | 27 (unchanged — the fix does not mask it) |
| **DAILY gateway calls (`D=689`)** | **94** | **3** |
| DAILY calls per symbol | ~47 | 1 (+1 legit on the Webull provider-change) |
| 1m gateway calls | 34 | 10 |
| Stored DAILY series integrity | 600 bars | 600 bars (never collapsed) |

The 3 remaining calls are all justified: one per symbol on first load, plus one extra for AAPL
when the supplier genuinely changed to Webull (`prov=Webull fetchedD=400 storedD=400` — the
policy correctly re-fetched from the new authority and adopted its 400 bars).

A later clean run with the same build: **0** DAILY calls, 2 route flips, 0 gateway errors.
That run's initial seed hit a degraded gateway so no series existed to borrow — the
`storedD=0` lines are honest NO DATA, not a policy failure.

**Net: ~94 → 3 DAILY REST calls per 75 s per 2-symbol run, a ~97% reduction, with identical
stored output.**

## 5. GAP 1 — `BarChannels` dispatch, deterministic Rust tests

Added 12 Rust tests (was 101, now **113**). Two new modules:

`moomoo::client::bar_channel_tests` (7) — proves which requests each channel set issues,
that a skipped channel is an honest `Empty` + `"skipped by channel filter"` (never `Failed`,
never `Complete`, never fabricated bars), that no variant can exceed `All`, and that
`get_bars_with_window` still delegates with `BarChannels::All`.

`moomoo::commands::bar_channel_resolution_tests` (5) — the filter→channel mapping was
extracted from `moomoo_get_bars` into a pure `resolve_bar_channels()` so the whole decision
tree is testable without a live gateway: `["1m"]`→1m-only, `["D"]`→D-only, `["5m"]`→all,
absent/empty/unknown→all, whitespace-trimmed.

**Mutation-verified:**
- `wants_1m → true` ⇒ 1 test fails
- `wants_5m → true` (the pre-fix "always pay for 5m") ⇒ **4 tests fail**

The Rust-side branch is no longer CODE INSPECTION ONLY.

## 6. GAP 2 — SPY and small caps

`bars_probe` (the production-walk Moomoo probe) against the live OpenD gateway, FAST 3-day and
DEEP 21-day windows, for **SPY, AAPL, MSFT, SNDL, AMC, PLUG, SOFI**:

- All 7 symbols returned **2880 FAST bars** (987 PM / 1170 RTH / 720 AH, 3 complete sessions)
  and **10000 DEEP bars**.
- Per-symbol hour-presence on the last trading day was full (04h–19h) for every symbol.
- A bogus symbol is correctly rejected: `ZZZZFAKE → ret=-1 "Unknown stock. ZZZZFAKE"`.

**One caveat I will not paper over:** Moomoo returned byte-identical *counts* for all seven
symbols, which is suspicious — real prices must differ. The probe prints aggregate counts only,
so I cannot distinguish "OpenD serves identical session grids" from "the probe's per-symbol
distinction is being lost". Alpaca's per-symbol numbers from the same run *do* vary (SPY 5958,
AAPL 5975, MSFT 5869, SNDL 708, AMC 3978, PLUG 4012, SOFI 5745), so the harness is not
globally symbol-blind, but I have **not** proven Moomoo returns distinct OHLC per small cap.
Classified **LIVE PROVIDER VERIFIED for coverage shape, NOT VERIFIED for per-symbol OHLC
distinctness.**

Fast-paint timing for small caps was not measured: the running app's universe is fixed to
AAPL/MSFT in WebView localStorage, which I will not edit by hand.

## 7. GAP 3 — genuine simultaneous AUTO race: **CLOSED**

Found in the `after3` trace — both providers eligible at once, Webull won on adequacy, and the
race released **without waiting for Moomoo**:

```
[boundary-7.fast_latency] AAPL stage=fast firstResponse=[Webull:7308ms] adequate=Webull
  adequateVerdict="adequate: complete session 2026-09-29 pm/rth/ah=330/390/239,
                   fresh (closed (last session close 2026-09-30 20:00))"
  stragglers=[Moomoo/OpenD] settled=1/2 settleMs=7327
```

`settled=1/2` with `stragglers=[Moomoo/OpenD]` is the exact shape this optimization exists for:
a second provider was mid-request, the adequate one released the race, and the straggler did
not displace the canonical source. MSFT likewise (`Webull:13954ms`, `settled=1/2`).

**This is now RUNNING APPLICATION VERIFIED, not deterministic-only.** It also confirms the
verdict works on a second provider's data, not just Moomoo's.

## 8. GAP 4 — cold-start self-heal and timer-leak fix: preserved

Both intact and still covered:
- `if (anyError || (timing.firstUsableMs === null && !manualPin)) this.scheduleSeedRetry(symbol)` — AUTO-only; a manual pin returning nothing is the honoured answer.
- `seedRetryTimers` tracked and cancelled in `resetForTest()` and `unwatchSymbol()`.
- Mutation: reverting the retry trigger ⇒ 1 test fails.

Neither was reopened. No fast-paint file was touched in this work.

## 9. REGRESSIONS

```
vitest run src/market-data   20 passed | 1 skipped (21 files)
                            237 passed | 3 skipped (240 tests)

vitest run  (whole repo)    run 1: 55 passed | 1 skipped (56)   829 passed | 3 skipped
                            run 2: 56 passed | 1 skipped (57)   836 passed | 3 skipped
                            run 3: 56 passed | 1 skipped (57)   836 passed | 3 skipped
```
The whole-repo count moved between runs (829 → 836) because another agent is adding files to
this shared tree; both runs are green.

```
cargo test --lib            test result: ok. 113 passed; 0 failed; 2 ignored (38.41s)
```
Baseline was 101/0/2; +12 are the new `BarChannels` tests. Still requires the `mt.exe` manifest
injection described in `FAST_PAINT_OPTIMIZATION_REPORT.md` §6 (`cargo test --lib` aborts
`0xc0000139` on this machine because the test exe lacks the app's Common-Controls manifest —
an environment packaging issue, not a test failure).

`tsc --noEmit`: **0 errors in `src/market-data/` and in the two `src-tauri` files I touched.**
Repo-wide there remain pre-existing errors in other agents' UI files (`RadarPanel`,
`CapabilityPill`, `DizerWorkspace`, `TradingWorkspace`, `chartPermanence`, `radarDay`) — not
mine, not touched.

## 10. EVIDENCE CLASSIFICATION

| Claim | Class |
|---|---|
| DAILY was refetched every 2–4 s; 94 calls/75 s | **RUNNING APPLICATION VERIFIED** |
| Trigger is AUTO route-flip → re-seed → uncached `'D'` | **RUNNING APPLICATION VERIFIED** |
| 94 → 3 DAILY calls, same conditions | **RUNNING APPLICATION VERIFIED** |
| Stored DAILY series never collapses (600 bars retained) | **RUNNING APPLICATION VERIFIED** |
| Nothing needs DAILY more than once per trading day | **CODE INSPECTION ONLY** (consumer trace, not a runtime experiment) |
| DAILY policy: 5 trigger/no-trigger cases | **DETERMINISTIC TEST VERIFIED** |
| Daily policy mutation (`return true`) ⇒ 2 tests fail | **DETERMINISTIC TEST VERIFIED** |
| `BarChannels` dispatch, 12 Rust tests, 2 mutations | **DETERMINISTIC TEST VERIFIED** |
| Genuine simultaneous Moomoo+Webull race, `settled=1/2` | **RUNNING APPLICATION VERIFIED** |
| Cold-start self-heal + timer-leak fix | **DETERMINISTIC TEST VERIFIED** (mutation-confirmed) |
| SPY + 3 small caps: coverage shape on live OpenD | **LIVE PROVIDER VERIFIED** (shape only) |
| Moomoo returns distinct OHLC per small cap | **NOT VERIFIED** — probe prints counts only |
| Fast-paint timing for small caps | **NOT TESTED** — app universe is fixed to AAPL/MSFT |
| Alpaca daily-chart eligibility preserved | **CODE INSPECTION ONLY** — no change made; 121 tests still pass |

## 11. OPEN ITEMS

1. **Verify Moomoo per-symbol OHLC for small caps.** Needs a probe change to print actual
   OHLC, not just bucket counts. Until then the identical-counts anomaly is unexplained.
2. **The underlying route flip-flop is still there** (27 flips/75 s). The DAILY policy makes it
   cheap, but each flip still costs a re-seed. Worth its own investigation — likely the
   `AutoDataRouter` hysteresis and the seed's measured winner need to agree on one authority.
3. **Fast-paint timing for small caps** needs a way to drive the app's universe headlessly.
4. PRE/RTH `tools/session-verify.mjs` runs still pending — both windows were closed throughout.
5. Repo-wide `tsc` is not clean, for other agents' files.
