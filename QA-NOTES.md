# Paper Party — Market Data QA Notes

As-of date: 2026-09-26 (US market CLOSED — Saturday/weekend). Everything below that
says `STRUCTURALLY VERIFIED` is proven via raw gateway probes + code-trace + unit tests;
NOTHING is live-verified until a real US open-market/extended-hours session exercises it.
We do NOT fake, simulate, or infer a successful live test.

## Webull — independent capability audit (2026-09-26)

Probe: `cargo run --bin webull_probe -- AAPL NVDA MSFT RIVN` against the REAL sandbox
openapi using `WEBULL_APP_KEY`/`WEBULL_APP_SECRET` from the project-root `.env`
(dotenv; feed=sandbox, api.sandbox.webull.com / data-api.sandbox.webull.com:1883).

### Per-capability status (market CLOSED — streaming NOT live-verifiable until open)

- [x] **L1 / snapshot: VERIFIED (live values, closed market).** REST `/stock/snapshot`
      returned real bid/ask/last + OHLC/prevClose/volume/change for every symbol
      (e.g. NVDA bid=224.86 ask=225 last=225.07; RIVN bid=15.44 ask=15.45). Freshness:
      `quote_time` recent. Frontend now seeds the L1 tape + day stats via
      `WebullMarketDataProvider.getDaySnapshot` → `webull_get_snapshot` (mirrors the
      Moomoo closed-market L1 fix); day stats come straight from the provider (honest 0
      when absent).
- [x] **Bars M1 (1m): VERIFIED (REST).** 500 real 1m bars returned for all probed
      symbols. NOTE: response is NEWEST-FIRST; ordering is normalized ascending by the
      manager (`mergeCandleSeries`) / `nTo10m` aggregation — verified in code.
- [x] **Bars D (daily): VERIFIED after FIX.** The backend sent `timespan=D1`, which the
      API REJECTS (`UNSUPPORTED_TIMESPAN`, 417, supported: M1..M240, D, W, M, Y).
      Fixed to `timespan=D` in `client.rs get_daily_bars`; re-probe now returns 400 real
      daily bars per symbol (2026-09-25 back ~1.5y). This was a REAL bug found by the
      probe — the DAILY pane would have loaded nothing before the fix.
- [x] **Bars 10m: DERIVED (structurally verified).** The 10m pane is produced client-side
      from the seeded 1m series (`nTo10m`, session-agnostic) — same path used for Moomoo,
      so it inherits the 1m fix status. Not a Webull-specific call.
- [ ] **Streaming (live quotes/trades): STRUCTURALLY VERIFIED only.** MQTT CONNACK
      accepted (return code 0), `http_subscribe` (SNAPSHOT/QUOTE/TICK) OK against the
      real broker — but over ~12s only an `echo` topic arrived (weekend, closed). Live
      streaming CANNOT be verified until a real session. Do NOT call it live-verified.
- [ ] **Depth/L2: NOT AVAILABLE — by design.** Webull consumer openapi carries no order
      book; provider declares `depth:false`, `subscribeDepth` is an honest no-op, and
      the registry never routes depth to it. No synthesis anywhere.
- [ ] **Extended-hours/monthly granularity: NOT VERIFIED.** No live extended-hours
      streaming observed; not asserted.

### Data-integrity fixes in this pass

1. `client.rs` — streaming "snapshot" topic carried cumulative day `volume` into
   `last_size`; a full refresh could masquerade day volume as a print size. Snapshot
   handling now passes 0 and `apply_snapshot` only overwrites `last_size` for a genuine
   per-print size (tick path unchanged). Rust unit tests added.
2. `client.rs` — daily timespan `D1` → `D` (see above).
3. Frontend — `WebullMarketDataProvider` gained `getDaySnapshot` (REST L1 seed) and L1
   day stats from the real snapshot; day bars stay authoritative from REST D history
   (never fabricated into a candle that could duplicate today's D bar).

### Acceptance checklist (FORCE each capability to Webull in the DATA SOURCES panel)

- [ ] Live L1 updates on Webull during a real session (pinned quotes cap → Webull)
- [ ] D > 0, 1m > 0, 10m derived > 0 for arbitrary symbols (D/1m REST proven closed)
- [ ] T&S: REAL Webull prints only during a real session (trades cap pinned → Webull)
- [ ] Rapid symbol switching: newest wins, no stale/mixed data, no duplicate subs
- [ ] Selecting a symbol never marks it MONITORED (display-only activation)
- [ ] Freshness/staleness truthful (30s windows; provider timestamp counts)

### Webull vs Moomoo streaming note

- Bars: Moomoo streams live 1m bars; Webull does NOT stream bars (REST M1/D only) →
  `streamingBars:false` is the honest declaration and the 1m/10m panes are seeded from
  REST while Webull is the historicalBars provider.
- Trades: both stream real prints; Webull's tick `side` is surfaced as the genuine
  condition field (no direction invented).

## Alpaca — independent capability audit (2026-09-26)

Probe: `cargo run --bin alpaca_probe -- [SYMBOL...]` against the REAL Alpaca account
(`ALPACA_API_KEY`/`ALPACA_SECRET_KEY` from the project-root `.env`; `ALPACA_FEED=iex`,
free IEX plan; base https://data.alpaca.markets / wss://stream.data.alpaca.markets/v2/iex).
The probe drives the EXACT production code paths (`alpaca::client::AlpacaClient`,
`alpaca::models`, `alpaca::stream` message builders). App-path evidence also captured in
`tauri_dev.log` (`[connect-result] Alpaca connected=true error=none`; `alpaca_get_bars`
counts matching the probe 1:1, e.g. NVDA 786, AAPL 781, AMD 754).

### Per-capability status (market CLOSED — streaming NOT live-verifiable until open)

- [x] **L1 / snapshot: VERIFIED (live values, closed market).** REST `v2/stocks/{sym}/snapshot`
      (feed=iex) returned REAL bid/ask/sizes/last-trade/daily/prevDaily for 8 arbitrary
      symbols (NVDA bid=225.05 ask=230.53 last=225.05; RIVN bid=15.45; ACHR trade
      size=1700). Bid/ask sizes normalized round-lots→shares by the backend. Last-trade
      size now genuinely from the REST latest trade (`latestTradeSize`), never the ask size
      (data-integrity fix, see below).
- [x] **Bars 1m (1m REST): VERIFIED.** Through the exact `alpaca_get_bars` path
      (timeframe=1Min, start=now-48h, end=now, limit=1000, sort=asc, adjustment=raw,
      feed=iex): 601–786 REAL 1m bars per symbol, ascending (verified `ascending_sort=true`),
      INCLUDING extended-hours minutes (last bars 19:59/20:33/20:59 UTC = 15:59/16:33/16:59
      ET on 2026-09-25). Matches in-app requests exactly.
- [x] **Bars D (daily REST): VERIFIED.** Same request as `alpaca_get_bars` (1Day, 365d,
      limit 365): 250 REAL daily bars per symbol (2025-09-29 → 2026-09-25), timestamped at
      00:00 ET (04:00/05:00 UTC) and covering the full extended session — Alpaca daily bars
      are not truncated to regular hours.
- [x] **Bars 10m: DERIVED (structurally verified).** The 10m pane is produced by the shared
      `aggregateTo10m` from the routed provider's real 1m series (`useTradingWorkspaceData`)
      — same shared path as Moomoo/Webull. No Alpaca-specific call needed.
- [ ] **Streaming (live quotes/trades/bars): STRUCTURALLY VERIFIED only.** WS auth
      `success` accepted; subscribe for 4 symbols → server `subscription` confirmation of
      12 installs (4 × trades/quotes/bars); unsubscribe → confirmation with 0 remaining;
      0 errors; no `q`/`t`/`b` payloads in the ~12s window (weekend, closed). Live
      streaming CANNOT be verified until a real session. Do NOT call it live-verified.
- [ ] **T&S / live trades: STRUCTURALLY VERIFIED only** (server accepts trades subs;
      no real prints arrive while closed). REAL prints during a session are pending.
- [x] **L2: NOT AVAILABLE — by design.** IEX feed carries no order book; provider declares
      `depth:false` and `subscribeDepth` is an honest no-op; registry never routes depth.
- [ ] **Extended-hours: PARTIAL.** REST history and snapshots provably carry REAL
      extended-hours data (post-close quotes to 20:59 UTC, trades to 20:33 UTC, 1m bars to
      20:59 UTC on 2026-09-25). Live extended-hours STREAMING not verifiable while closed.
- [x] **Entitlement/feed: CONFIRMED.** IEX feed fully entitled for REST bars + snapshot +
      websocket auth/subscribe (no 403/422 on REST; WS auth accepted). 250/250 daily and
      full 1m windows returned — the free plan restriction note in the provider comment
      ("~15 min cap") is OUTDATED (real window is far larger; docs drift, not behavior).

### Genuine issues found and fixed this pass

1. `alpaca/models.rs` — `session_phase` had NO weekend guard: a Saturday/Sunday 09:30 ET
   was labeled `PRE_MARKET`/`REGULAR`. Now returns `CLOSED` on weekends (Rust unit test
   added; probe now prints `session_phase="CLOSED"` on a Saturday).
2. `alpaca/models.rs` + `commands.rs` + frontend — snapshot-seeded L1 set `lastTradeSize`
   from the QUOTE ask size when no print had arrived (synthesized value). Backend
   `AppSnapshot` now exposes the real `latestTradeSize` from `latestTrade.size`; the
   provider uses it (0 honestly when absent). Frontend provider tests added.

### Notes

- **Single concurrent WS socket per key on this IEX account:** while the running app held
  its Alpaca stream, a second probe connection was rejected with `error code=406
  connection limit exceeded` (then force-reset). With the app stopped, the identical probe
  succeeded end-to-end (auth accepted → subscription confirmed → unsubscribe confirmed).
  That is an account-level constraint, not a provider bug. Running the app's own stream
  remains the verified connected path while the app is up.
- Freshness/staleness: `STALE_AFTER_MS = 15s`; snapshot quotes carry their real
  timestamps (last close ~2026-09-25 20:00 UTC), so closed-market L1 shows stale
  honestly via the normal staleness path.
- Daily bars anchor at 00:00 ET; the DAILY pane will render Alpaca's full-session daily
  bars at their real timestamps (no re-bucketing).

### Acceptance checklist (FORCE each capability to Alpaca in the DATA SOURCES panel)

- [ ] Live L1 updates on Alpaca during a real session (pinned quotes cap → Alpaca)
- [ ] D > 0, 1m > 0, 10m derived > 0 for arbitrary symbols (D/1m REST proven)
- [ ] 10m is DERIVED from REAL Alpaca 1m (never an independent fabricated series)
- [ ] T&S: REAL Alpaca prints only during a real session (trades cap pinned → Alpaca)
- [ ] Rapid symbol switching: newest wins, no stale/mixed data, no duplicate subs
- [ ] Selecting a symbol never marks it MONITORED (display-only activation)
- [ ] Session badge honest (weekend/when-closed = CLOSED; correct PRE_MARKET etc. in-session)
- [ ] Freshness/staleness truthful

## PRESERVED Alpaca status (accepted 2026-09-26)

Provider implementation phase ACCEPTED by user (independent audit above). Statuses
preserved verbatim; live-session items remain pending on a real session:

- [x] L1 / snapshot: VERIFIED (real values, closed market)
- [x] Historical 1m: VERIFIED (601–786 real bars/sym, extended-hours inclusive)
- [x] Historical Daily: VERIFIED (250 real bars/sym, 365d)
- [x] 10m derived from real Alpaca 1m (shared `aggregateTo10m`): VERIFIED / STRUCTURALLY VERIFIED
- [ ] Live streaming (quotes/trades/bars): STRUCTURALLY VERIFIED — LIVE QA PENDING (real session)
- [ ] T&S / live trades: STRUCTURALLY VERIFIED — LIVE QA PENDING (real session)
- [x] L2: UNAVAILABLE BY DESIGN (`depth:false`, honest no-op)
- [ ] Extended-hours streaming: PARTIAL (REST provably carries real data) — LIVE QA PENDING
- [x] Entitlement/feed: CONFIRMED (IEX free plan; full REST + WS auth/subscribe)
- [ ] Keep Alpaca live-session verification in the next-live-session checklist (above)

## PRESERVED Webull status (accepted 2026-09-26)

- [x] L1 snapshot: VERIFIED
- [x] Historical 1m: VERIFIED
- [x] Historical Daily: VERIFIED
- [x] 10m derived from real Webull 1m: VERIFIED / STRUCTURALLY VERIFIED
- [ ] Live streaming quotes: STRUCTURALLY VERIFIED — LIVE QA PENDING (real session)
- [ ] T&S / live trades: STRUCTURALLY VERIFIED — LIVE QA PENDING (real session)
- [x] L2: UNAVAILABLE BY DESIGN
- [ ] Extended-hours streaming: NOT LIVE VERIFIED
- [ ] Keep Webull live-session verification in the next-live-session checklist (above)

## PRESERVED Moomoo status (accepted 2026-09-26)

- [x] Bars: VERIFIED
- [x] L1: VERIFIED
- [x] L2: STRUCTURALLY VERIFIED — live verification pending
- [x] T&S: STRUCTURALLY VERIFIED — live verification pending
- [x] Extended-hours streaming: NOT LIVE VERIFIED
- [x] Next-live-session QA checklist retained (below)

## MUST verify during the next REAL US premarket/after-hours session

- [ ] Live L1 updates (bid/ask/last/sizes advancing)
- [ ] Live 1m bars advancing (real extended-hours bars — never synthetic)
- [ ] 10m chart updating from those real 1m bars
- [ ] Real ORDER_BOOK depth populated and updating
- [ ] Freshness / staleness behavior (30s windows; stale→revive transitions)
- [ ] Multiple random tickers concurrently
- [ ] Switching symbols without stale/mixed data (buffers stay per-symbol)

## T&S (Moomoo) implementation record

Traced end-to-end (see code + tests):

- OpenD `QOT_UPDATE_TICKER` (3011) → `client.rs` emits ONE `moomoo:trade` per real
  print in the batch (previously the whole batch collapsed to a single print — fixed),
  preserving per-print `timestamp_ms`, `size`, `condition` (ticker_type), and raw
  `direction` (`Ticker.dir`) verbatim.
- `MoomooMarketDataProvider.onMoomooTrade` normalizes to `MarketDataTrade` with
  `source: 'Moomoo/OpenD'`; direction/condition/exchange preserved; absent metadata is
  `undefined` (never synthesized).
- `MarketDataSubscriptionManager.handleTrade` buffers per-symbol (cap 400, ascending,
  in-order), touches trades freshness, emits ONLY for the displayed symbol.
- `TimeAndSalesPanel` renders the bounded buffer newest-first; metadata shown via row
  tooltip (Condition / Dir).

Tests: manager buffer cap/order/cleanup/switch/isolation/metadata (`MarketDataSubscriptionManager.test.ts`),
provider normalization/no-synthesis/batch-order/L1-coupling (`MoomooMarketDataProvider.test.ts`),
Rust batch-emission unit tests (`client.rs` `ticker_tests` — COMPILE-clean via `cargo check --tests`;
the Windows test-exe launcher quirk (0xc0000139) blocks running the `.exe` harness in this env,
so Rust unit tests are compile-validated only; logic independently covered by frontend tests).

## Historical / recent prints

OpenD's realtime quote protocol provides NO pull-history for trades through the
current gateway binding (no ticker-history RPC is wired). Historical prints are
therefore NOT used for verification; live streaming is the only honest source of
prints. Revisit if a history-tick server binding is added later.

## Evidence captured at close (2026-09-26)

- `GET_GLOBAL_STATE`: `market_us=11` → session `AFTER_HOURS_END` (market CLOSED).
- All QOT request ret=0; snapshots carry real L1 quotes (e.g. NVDA bid 224.95 / ask 225).
- ORDER_BOOK pushes arrive EMPTY (0 levels) — the gate is truthful closure, not a
  broken channel.
- No TICKER prints arrive while closed — so T&S shows the honest `WAITING FOR PRINTS`
  state, exactly as designed.

## AUTO Routing — structurally verified (2026-09-26)

Implemented the M6 Intelligent AUTO data router. Market CLOSED (weekend) → all routing
surfaces verified structurally + deterministic tests; LIVE failover must be re-verified
during the next real session (see deferred items at the bottom).

What AUTO now does (per capability, per symbol):

- **Stateful per-capability owner** (`AutoDataRouter`): one current provider per
  capability with hysteresis — a healthy owner STAYS the owner even if a rival scores
  higher; a 10s recovery dwell prevents bounce-back after a reconnect.
- **Failover only when the owner is genuinely UNSERVICEABLE**: disconnected, request
  error, stale feed (open session), or recently-empty historical backfill. The failed
  target is remembered as "home" and recovered to after a sustained healthy dwell.
- **Provably no churn between two broken feeds**: the failover target must itself be
  serviceable; an equally-broken rival is never selected (fixed a real bug where both
  providers demoted each other forever → infinite re-seed storm).
- **Provider-scoped request errors**: a DAILY backfill failure on ONE provider no longer
  labels EVERY candidate broken (fixed a real bug in `autoEvidence` that poisoned
  healthy rivals with a sibling's error). Errors are kept per
  `(provider, symbol, capability)` and cleared only when THAT provider delivers.
- **Session-aware staleness**: when every connected provider reports a CLOSED session
  (weekend/holiday), live staleness stops counting — absence of ticks is expected.
- **Manual overrides always win**: a pin holds even when the pinned provider goes offline
  (honest ERROR/UNAVAILABLE, never silent AUTO fallback). Setting a bars override
  (e.g. `setBarsOverride('MOOMOO')`) routes historical + streaming together.
- **Generation-guarded reseeds**: a superseded late 1m REST response can never overwrite
  the newly-routed supplier's series; coalesced reseeds are awaitable (public surface).

Verification:

- `npm run check` clean; `npm test` 100/100 across 10 files.
- New deterministic suites: `AutoDataRouter.test.ts` (16 tests — hysteresis, request/stale/
  empty failovers, disjoint-feed no-churn, CLOSED-session suspension, dwell + flap +
  disconnect recovery) and `AutoRoutingIntegration.test.ts` (6 tests — disconnect failover,
  post-dwell recovery, L2 never routed to a non-declaring provider, offline pin honesty,
  daily-request demotion with reseed, late-response generation guard).
- `cargo check` + `cargo check --tests` clean in `src-tauri`.

Deferred (market closed — must verify live during the next REAL session):

- Live failover while streaming: owner socket drop mid-session → AUTO moves the
  capability and the Data Sources UI repaints the new supplier.
- Request-error demotion with a real burst failure through OpenD/expanded gateways.
- Recovery dwell returning to the reconnected home while markets are OPEN.
- Freshness/staleness windows counting down in the live UI (Data Sources panel).