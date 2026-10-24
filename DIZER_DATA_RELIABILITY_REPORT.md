# DIZER DATA RELIABILITY REPORT

_Read-only diagnostic. No production code modified, no commits, no OpenD restart._

## Current market/session
- **Local:** 2026-09-30 06:15–06:45 (+08:00) → **ET Tue 2026-09-29 18:15–18:45**.
- **US session:** **AFTER_HOURS** (extended hours 16:00–20:00 ET). RTH closed.
- Authoritative confirmation from OpenD: `GetGlobalState market_us=10 session=AFTER_HOURS`.
- Timing note: OpenD server clock ran ~6 s ahead of local; L2 `svr_recv_time` therefore
  showed a −5.9 s "age". That is clock skew, **not** staleness.

## OpenD status
- Running (`OpenD` PID 22392/31868), listening on 127.0.0.1:11111. **Not restarted.**
- `INIT_CONNECT ret=0`; `qot_logined=true`; `trd_logined=true`; `own_sub_types=[]`, quota 100.
- Existing Moomoo safety fixes verified present in `src-tauri/src/moomoo/client.rs`:
  field-4/S2C unwrap, full-book `replace_order_snapshot` (clear+insert, never stale merge),
  subscription-rejection surfacing, unbiased reader loop, frame/rbuf preservation.

## Capability matrix

Classifications: PROVEN LIVE / PROVEN HISTORICAL / SUPPORTED BUT NOT PROVEN / UNAVAILABLE / STALE / ERROR.
Live rows are judged in the **current session (AFTER_HOURS)**.

| CAPABILITY | MOOMOO | WEBULL | ALPACA | AUTO PREFERRED (rec.) | FALLBACK (rec.) |
|---|---|---|---|---|---|
| L1 | PROVEN LIVE via ORDER_BOOK-derived top-of-book (BASIC_QOT pushes = 0/60 s) | PROVEN LIVE (quote 3/12 s, sess=ATH) | STALE (snapshot 16:00 ET, ~2 h old; 0 live/12 s) | Webull (live) / Moomoo RTH | Alpaca RTH |
| T&S | SUPPORTED BUT NOT PROVEN (0 prints ATH) | PROVEN LIVE (7 ticks/12 s, side+size) | STALE (0 live/12 s) | Webull | Alpaca RTH / Moomoo RTH |
| L2 | PROVEN LIVE (1.77/s, 99–101 levels, sorted) | UNAVAILABLE | UNAVAILABLE | Moomoo | — |
| Live native 1m | SUPPORTED BUT NOT PROVEN (QOT_UPDATE_KL 0/30 s; GetKL caps 16:00) | UNAVAILABLE (not declared) | SUPPORTED BUT NOT PROVEN (0/12 s ATH; RTH expected) | Alpaca RTH / Moomoo RTH | — |
| Trade-derived forming 1m | SUPPORTED BUT NOT PROVEN (needs prints; prints absent ATH) | SUPPORTED BUT NOT PROVEN (prints proven; derivation not runtime-verified) | SUPPORTED BUT NOT PROVEN (IEX prints absent ATH) | Webull ATH | Moomoo RTH |
| Historical 1m | PROVEN HISTORICAL ⚠ deep-window defect D1 | PROVEN HISTORICAL | PROVEN HISTORICAL (IEX) | coverage-first: Moomoo ≈ Webull | Alpaca |
| Daily | PROVEN HISTORICAL (GetKL Day, 09-29 real OHLC) | PROVEN HISTORICAL (400 bars) | PROVEN HISTORICAL (251 bars) | any (not by latency) | any |
| PRE (04:00–09:30) | PROVEN HISTORICAL 329/day | PROVEN HISTORICAL ~330/day | PROVEN HISTORICAL but sparse (08:00+ only) | Moomoo / Webull | Alpaca |
| RTH (09:30–16:00) | PROVEN HISTORICAL 390/day | PROVEN HISTORICAL 390/day | PROVEN HISTORICAL 390/day | any | any |
| ATH (16:00–20:00) | PROVEN HISTORICAL 240/day | PROVEN HISTORICAL ~240/day | PROVEN HISTORICAL but sparse (0–7/day) | Moomoo / Webull | Alpaca |

## MOOMOO (raw wire evidence, SPY, ATH)
- **L1:** subscriptions `[SUB:L1] ret=0`. Naive `BASIC_QOT` pushes **0 in 60 s**; however the
  **ORDER_BOOK-derived** top-of-book is live (production writes `quote_cells` from the book),
  so bid/ask/bidSize/askSize stay current. Snapshot: `bid=765.57(126) ask=765.65(500)`,
  `vol=36,833,488`, ts 18:18:41 ET (fresh). Spread = 0.08.
- **T&S:** `[SUB:T&S] ret=0`, but only **1 TICKER batch before the window, 0 in 60 s**, and
  0 in a further 30 s recheck. **No genuine prints observed in ATH.**
- **L2:** `[SUB:L2] ret=0`; **109 pushes / 60 s = 1.767/s**; 99–101 levels/side; every update
  ordered (`sorted=true`); full-snapshot replacement; observed transient **locked book**
  (bid==ask 765.83) — genuine market state, not corruption. Zero-timestamp initial frames
  fall back to local receive time in production. Deepest raw level showed a `x160 @ 199999`
  sentinel; harmless (beyond the 30-level slice, only `price>0 && volume>0` retained).
- **Live 1m native:** `[SUB:KL] ret=0`; **QOT_UPDATE_KL = 0 in 30 s and 60 s**. GetKL recent:
  `num=400 → last 09-29 16:00 ET`; `num=1000 → last 16:00 ET`. Recent 1m **caps at RTH close**
  during ATH.
- **History:** 7-day `RequestHistoryKL` walk → **5658 bars 09-22 04:01 → 09-29 18:18 ET**;
  latest day PRE=329 / RTH=390 / ATH=139 (04h–18h present). Complete days = 329/390/240.
  GetKL Day num=10 → 10 bars, latest 09-29 O=766.83 H=766.98 L=762.35 C=764.2 V=36,833,488.
  Fast 3-day window → 1828 bars (09-28 + 09-29), no truncation.
- **Deep 21-day window (production paging semantics, limit 10 000):** 13 pages, 10 400
  collected, kept newest 10 000 → **retained only 09-08 10:41 → 09-22 17:20 ET**. Days
  **09-23 → 09-29 are absent** from the deep payload. With limit 30 000 → 18-page cap →
  09-08 → 09-28 20:00 (still misses 09-29). **Defect D1.**
- **Freshness:** L2 ~1.8/s; snapshot 18:18:41 ET; L1/T&S/1m push channels silent in ATH.
- **Failures:** none at transport level; the deep-window coverage inversion and the
  history→GetKL silent fallback (D3) are the notable ones.

## WEBULL (live ATH, env = sandbox)
- `WEBULL_ENV=sandbox` → host `api.sandbox.webull.com`, mqtt `data-api.sandbox.webull.com:1883`.
  Returned data is real-time (SPY 765.6x matches Moomoo live). **Config risk D4.**
- **L1:** snapshot `bid=765.62 ask=765.65 last=765.63 qtime 18:26:02 ET` (fresh, real OHLC,
  vol ~36.84 M). Live stream **quote 3/12 s**.
- **T&S:** **PROVEN LIVE — 7 genuine ticks / 12 s**, `side=B/N`, real size/price.
- **L2:** UNAVAILABLE (not declared; honest no-op).
- **Live 1m:** native unsupported (`streamingBars=false`, honest). Topics seen:
  snapshot 7, quote 3, tick 7 over ~12 s.
- **History:** count-based 500 M1 (newest 09-29 18:26 ET) and 400 D1. Deep paged (10 000)
  → **09-15 11:01 → 09-29 18:20 ET**, complete days ≈ 330/390/240, latest day
  330/390/141. Times parse as **true UTC** (`+0000`), correctly converted to ET — **no relabel**.
- **Freshness:** live quote/tick in ATH.

## ALPACA (IEX free)
- **L1:** REST snapshot in ATH: `bid=743.8 ask=789.86` (extremely wide IEX), `last=764.38`,
  quote time 16:00 ET → **~2 h 18 m stale**; live stream **0/12 s**.
- **T&S:** `[stream] success=1 confirm=1 error=0 quotes=0 trades=0 bars=0` → **no live prints in ATH**.
- **Live 1m:** declared, but **0 bars/12 s** in ATH (IEX free limitation).
- **History:** 1Min 48 h → 788 bars 09-28 08:00 → 09-29 15:59 ET (ascending, complete RTH
  390/day; PRE sparse 2–12/day from 08:00; ATH 0–7/day). 1Day → 251 bars back to 2025-09-30.
- **Freshness:** historical RTH good; live channels silent in ATH; snapshot stale + wide.

## END-TO-END (provider → normalization → manager → UI)
Measured **provider message rates** (SPY, ATH):

| Provider channel | rate | normalization | manager path |
|---|---|---|---|
| Moomoo ORDER_BOOK | 1.77/s (106/60 s) | full-book replace, slice 30/side, `moomoo:depth` → `Level2Depth(source='Moomoo/OpenD')` | `handleDepth` → buffered; emitted to UI only when selected |
| Moomoo BASIC_QOT | 0/s | quote cell | L1 kept alive by ORDER_BOOK |
| Moomoo TICKER | ~0/s | `MarketDataTrade(source='Moomoo/OpenD')` | `handleTrade` → T&S buffer + forming-minute |
| Moomoo KL | 0/s | `moomooBarToCandle(source='Moomoo/OpenD')` | `handleBar` |
| Webull quote | 0.25/s (3/12 s) | `composeQuote(source='Webull')` | `handleQuote` |
| Webull tick | 0.58/s (7/12 s) | `MarketDataTrade(source='Webull')` | `handleTrade` |
| Alpaca all live | 0/s | — | — |

**Manager → UI (code-verified):** every normalized event *for the selected symbol* is
forwarded to listeners **without coalescing**; events for non-selected watched symbols are
**buffered but not emitted** (`handleQuote/handleBar/handleTrade/handleDepth` gate on
`selectedSymbol === sym`). So the only intended count differences are:
1. symbol selection (non-displayed tickers are retained, not emitted);
2. L2 is sliced to 30 levels/side vs the provider's ~100;
3. trade-composed forming bars may replace/merge at the same minute.
These explain the gaps; there is no hidden batching, and **source stamps are preserved**
end-to-end (`Moomoo/OpenD`, `Webull`, `Alpaca`). Provider-identity evidence gating is correct:
`symbolCapabilityAge`/`providerCapabilityAge` only count data from the provider that currently
owns the (symbol, capability), so a fallback cannot contaminate another provider's freshness.

**Not executed:** the desktop app was not running (only Vite node processes; port 1420 closed)
and a parallel agent is editing UI files, so I did not launch `npm run tauri dev`. Live
end-to-end UI counts are therefore code-verified + provider-measured, not runtime-captured.

## HISTORICAL COMPARISON (SPY / AAPL / NVDA; ~04:00–20:00 ET target)
| Provider | 1m rows | Complete days | PRE | RTH | ATH | earliest | latest | gaps |
|---|---|---|---|---|---|---|---|---|
| Moomoo 21d (limit 10k) | 10 000 | ~11 | 329/day | 390/day | 240/day | 09-08 10:41 | **09-22 17:20** | recent 09-23→09-29 missing (D1) |
| Moomoo 7d / 3d | 5658 / 1828 | full | 329 | 390 | 139–240 | 09-22 04:01 | **09-29 18:18** | none |
| Webull deep (10k) | 10 000 | 09-16→09-28 | ~330/day | 390/day | ~240/day | 09-15 11:01 | **09-29 18:20** | none recent |
| Alpaca deep (IEX) | 6338 | 16 days | sparse (08:00+) | 390/day | 0–7/day | 09-08 08:33 | **09-29 15:59** | no 04:00–08:00, sparse ATH |
Coverage/correctness (not message frequency) favours **Moomoo ≈ Webull** for full PRE/RTH/ATH,
**Webull** for the *newest contiguous* window right now, **Alpaca** RTH-only.

## AUTO ROUTING RECOMMENDATION (recommendation only — NOT implemented)
Weigh capability + connection + request success + **freshness** + **historical coverage** +
**errors** + rolling reliability — never latency/frequency alone.
1. **L2 → Moomoo** (only capable); keep full-snapshot replacement.
2. **L1/T&S live in ATH → Webull** (proven), Moomoo second (L2-derived), Alpaca last (IEX stale).
   In RTH, Moomoo/Alpaca become viable again.
3. **Live 1m in RTH → Alpaca / Moomoo**; in ATH no native live 1m is proven on any provider —
   prefer Webull **trade-derived** forming bars and label them as derived.
4. **Historical 1m → coverage-first**: Moomoo ≈ Webull (full ext hours) > Alpaca (RTH only).
   For the *most recent contiguous* days, prefer Webull until **D1** is fixed.
5. Add **session-aware staleness** and **"never-delivered" demotion** (a provider with no
   delivery for a live capability after a grace period should not stay the owner just because
   it was registered first). Registration order today is **Moomoo → Alpaca → Webull**, which
   is the worst case for ATH live L1/T&S/1m.
6. **Do not change AUTO now.**

## DEFECTS FOUND (concrete, reproducible)
- **D1 — HIGH — Moomoo deep 1m backfill returns the OLDEST days, not the newest.**
  `RequestHistoryKL` returns bars ascending from `begin`; the walk stops at the 10 000-row
  cap, so the app's 21-day deep window yields **09-08 → 09-22** and never the recent
  **09-23 → 09-29**. `mergeBoundedMinuteBars` then keeps newest 10 days = mostly stale days,
  producing a **recent hole** (~09-23/09-24) and defeating the "10 contiguous recent days"
  goal. `intradaySeriesAtLeastAsGood` does not catch it (deep coverage score ≫ fast score).
  Evidence: production-semantics walk, limit 10 000 → retained `09-08 10:41 … 09-22 17:20`.
- **D2 — MEDIUM — Moomoo live L1(BASIC_QOT)/T&S/1m are silent in ATH.**
  0 L1, 0 T&S, 0 KL pushes over 60 s + 30 s; `GetKL 1m num=1000` ends at 16:00 ET. The only
  Moomoo live ATH signals are the ORDER_BOOK-derived L1 and L2. Routing/reliability must not
  treat Moomoo as the live L1/T&S/1m source during extended hours.
- **D3 — MEDIUM — Moomoo history failure is silently replaced by inferior recent bars.**
  On `RequestHistoryKL` error the provider falls back to `recent_kl` (GetKL, ≤~400 bars,
  and in ATH capped at 16:00) and pushes an `errors[]` entry **only if the fallback is empty**.
  A failed superior-history request can therefore reach the manager as ordinary bars with no
  ERROR surfaced — violating "never replace superior historical coverage with inferior refresh
  data". Evidence: `client.rs::get_bars_with_window` fallback branches; GetKL caps at 16:00.
- **D4 — LOW (config) — `WEBULL_ENV=sandbox`.** Webull runs against the sandbox host; the
  production-default fix is defeated by the explicit `.env`. Data observed is real-time, but
  this is an entitlement/reliability risk and should be a deliberate decision.
- **D5 — LOW — AUTO treats "never delivered" as serviceable.** `AutoDataRouter.isServiceable`
  returns `true` when `symbolDataAgeMs === null`, and registration order is
  Moomoo → Alpaca → Webull. In ATH the live 1m/T&S owner can stay on a silent Moomoo (and
  then a silent Alpaca) before Webull is tried.
- **D6 — LOW — Alpaca L1 fallbacks.** `previousClose = prevDailyBar?.close ?? dailyBar?.open`
  yields a wrong % change when the previous daily bar is absent; `last = lastTradePrice ?? ask`
  can surface a very wide IEX ask (e.g. 789.86) as "last" when no trade is present.
- **NOT a production defect — `bars_probe` fast-window ERROR.** The standalone
  `src-tauri/src/bin/bars_probe.rs` walk lacks the production terminal-page guard, so its
  final `begin > end` request returns `ret=-1 "Invalid time period."` and discards good pages.
  Production `client.rs::paging_step` correctly suppresses that request (verified; the same
  window/params succeed via the raw path). Recommend fixing the probe separately.

## PROPOSED FIXES (minimal; DO NOT IMPLEMENT)
- **D1 (primary):** keep the **newest** `total_limit` bars. In
  `src-tauri/src/moomoo/client.rs::history_kl_1m`, when the row cap is reached before `end`,
  **don't stop at the cap** — keep paging toward `end` while rolling off the oldest (rolling
  newest-window), and relax the hard `pages >= 18` cap (derive from span). Alternatively, on
  the TS side align the deep request so it cannot truncate: reduce
  `src/market-data/historicalBars.ts::HISTORICAL_1M_CALENDAR_LOOKBACK_DAYS` (~10 trading days,
  ≈14 calendar) so the whole range fits under `HISTORICAL_1M_MAX_BARS`. Files:
  `src-tauri/src/moomoo/client.rs` and/or `src/market-data/historicalBars.ts`. No UI.
- **D3:** surface the `RequestHistoryKL` failure (ERROR/note) even when the GetKL fallback is
  non-empty, and tag fallback bars honestly (e.g. coverage/attempt note) so the manager can
  prefer a provider with real history. File: `src-tauri/src/moomoo/client.rs` (+ optional
  manager note plumbing).
- **D5:** in `AutoDataRouter.isServiceable`, treat a live capability with no delivery within
  its window **after** a subscription grace period as unserviceable; consider session-aware
  candidate ordering. Files: `src/market-data/AutoDataRouter.ts` (routing only, no UI).
- **D4:** set `WEBULL_ENV` deliberately (production vs sandbox). File: `.env` (config only).
- **D6:** prefer `prevDailyBar.close`, and do not substitute the ask for `last`; leave `last`
  undefined/previous when no trade exists. File: `src/market-data/alpaca/AlpacaMarketDataProvider.ts`.
- **Probe:** add the production terminal-page guard to `src-tauri/src/bin/bars_probe.rs`.

## CONFIDENCE
- **Proven by direct wire/API evidence now:** Moomoo L2 (live, ordered, full-snapshot),
  Moomoo full ext-hours history (7d/3d) + Daily, Moomoo ATH silence on L1(BASIC_QOT)/T&S/1m,
  Moomoo deep-window inversion (D1), Webull live L1 + genuine T&S in ATH, Webull full ext-hours
  history (newest 10 days correct), Alpaca RTH history + ATH live silence + stale/wide ATH snapshot,
  capability declarations, 10m derived via `aggregateTo10m`.
- **Verified by code inspection:** full-book replacement, evidence-gated provider identity,
  stale windows (quotes 10 s, streaming 90 s, trades 30 s, depth 30 s, historical 300 s),
  AUTO hysteresis/recovery, registration order, forming-candle derivation.
- **Still unknown / not runtime-verified:** live UI-side manager update counts (app not run),
  trade-derived forming candle in a live app session, RTH behavior (all live evidence here is
  ATH), Moomoo/Webull T&S behaviour during RTH, and whether OpenD's ATH push silence is a
  gateway limitation or an entitlement nuance.

**END OF REPORT — STOP. No production code changed, nothing committed, OpenD untouched.**
