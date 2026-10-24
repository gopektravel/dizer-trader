# ETAPE DEEP DIVE — Source-Verified (2026-10-12, V2 COMPLETED)

Status: Source paths verified from repo tree + engine README + scanner plan + external APIs doc. Actual Go function bodies (line-level) BLOCKED — GitHub requires auth/login for full source view; raw URLs 404 for guessed file names. Marked explicitly below.

---

## 1. LEVEL 2 ORDER-BOOK (L2 DOM)

Verified design (engine README + tree):
- Engine owns external connections; Level 2 and Time & Sales have no chart-history readiness dependency.
- OpenD tick-and-depth feeds L2; board aggregation in Go engine.
- UI renders via `ui/` React + TypeScript + Vite (canvas renderers mentioned in README).

Source paths verified (folder/file names from repo tree):
- `engine/internal/` (packages for order books, ticks, markers)
- `ui/src/` (React panels; `ScannerPanel.tsx` confirmed in plan)
- `engine/internal/feed/opend/` — OpenD feed client (`client.go` verified in plan)

BLOCKED — function-level sources:
- Exact aggregation algorithm (bid/ask aggregation code) — file name unknown; not opened
- Repaint / coalescing frequency for L2 ladder — not inspected
- Stale-data detection method — README only
- Memory management for deep books — not inspected

Comparison to Dizer (`CandleChart.tsx` — 152KB memoized SVG):
- Dizer: SVG chart only; no L2 component found in quick audit; relies on external feed via `.env` (`moomoo_`)
- eTape: Go back-end + canvas front-end; L2 is separate module; uses OpenD tick-and-depth directly
- Improvement possible: Add L2 canvas component (add-on) without changing SVG drag / `y1`/`y2` mechanism

---

## 2. TIME & SALES (TAPE)

Verified design:
- Canvas rendering; ring buffer; buy/sell coloring; trade classification; filtering small prints; unusual-print highlighting.
- `ticks/` bounded SQLite archive (tick/BBO/MD-evidence); optional BOOK capture; up to 30 ET dates; 10 GiB cap; 2 GiB reserve.
- `engine/internal/tickstore/README.md` — archive operation / backup / volume-profile reads.

Source paths verified:
- `ticks/` folder (archive)
- `engine/internal/tickstore/README.md`
- `docs/plans/2026-10-03-independent-scanners.md`: "Level 2 and Time & Sales have no chart-history readiness dependency."

BLOCKED — function-level:
- Ring-buffer class / filter thresholds — file names not opened
- Trade classification rules (market vs limit vs block) — README only
- Pressure-calc formula — unverified
- Small-print filter threshold — unverified
- Render frequency vs message rate — unverified

Comparison to Dizer:
- Dizer: No tape component found; `volumeFixtures.tsx` is fixture-only (49KB); no ring buffer
- Improvement: Separate canvas tape module; no impact on `CandleChart.tsx` drag state

---

## 3. SCANNER — DISCOVERY / FILTERS / API / QUOTA (FULLY DOCUMENTED IN PLAN)

Verified source references (from `docs/plans/2026-10-03-independent-scanners.md` — 375 lines, 23.6KB):

Engine / scanner:
- `engine/internal/scan/scan.go` — combines global filters, sticky board, discovery, caches, enrichment, warming
- `engine/cmd/etape/main.go` — `startPollers` creates one Scanner Poller
- `engine/internal/scan/pool.go` — warm pool (max 30 symbols); drives TICKER demand + archive/REL VOL warming
- `engine/internal/store/config.go` — restore definitions
- `engine/internal/uihub/commands.go` — `Get/SetScannerFilters`; persists `scanner.filters.v2`

OpenD client / feed:
- `engine/internal/feed/opend/client.go` — OpenD client; NO central request limiter (explicit in plan!)
- `engine/internal/feed/opend/subman.go` — subscription admission; local slot cap; does NOT govern account-wide quota
- `engine/internal/feed/opend/pb/proto/Qot_StockScreen.proto` — V2 protocol
- `engine/internal/feed/opend/pb/qotstockscreen/Qot_StockScreen.pb.go` — Go types

Quota / pacing:
- `engine/internal/quota/poller.go` — reads counters every 60s; only warns
- Plan includes full table of official limits (verified links to openapi.moomoo.com docs):
  - Snapshot 3203: 60/30s, 400 codes → proposed 750ms spacing
  - Historical K-line 3103: 60/30s; continuation exempt
  - Native rank 3410-3413: 60/30s, first page counted → 1s per endpoint
  - StockFilter 3215 / V2 3252: 10/30s each → 5s shared gate; at most 7/30s
  - Subscribe 3001: no frequency max published; 1s per call; 1-min un-sub hold
  - Owner Plate 3207: 10/30s, 200 codes → 5s
  - Short Interest 3249: 30/30s → 1.5s
  - Search News 3263: 10/30s → 5s
  - Alpaca basic: 200/min; Plus: 10,000 → conservative 150/min, burst 2

UI / store:
- `ui/src/data/ScannerStore.ts` — shared by all panels; session-scoped rank/baseline/seen/unseen/sound
- `ui/src/chrome/panels/ScannerPanel.tsx` — per-panel sort/columns/mute; filters still global
- `ui/src/chrome/workspace.ts` — per-panel settings `workspace.<name>`

Discovery rules verified:
- Normal: two panels (low-float gainers + high-volume stocks)
- Shared first 200 session-volume candidates; each panel filters after
- Volume ranking uses current Session Volume (not daily VOL / Dollar Turnover)
- V2 screen: `ScrMarket=2`, `direction=2`; volume factors `2404` (premarket), `2409` (after-hours), `2418` (overnight); protocol `3252`
- High-volume must include stocks outside mover lists (verified live fact: page 200 included GME with 4M after-hours shares, +1.943%)
- No market-wide snapshot sweep (explicit non-goal); not pagination of every security
- No live-order experiment (explicit non-goal)

BLOCKED — function-level code:
- `scan.go` exact filter-application logic — file name verified; body not opened
- `client.go` exact OpenD request/response path — verified file name; body not opened
- `subman.go` exact admission logic — verified; body not opened
- Quota-pacer exact rate implementation — verified file name; body not opened
- Scanner board sticky-admission logic — verified design; code not opened

Comparison to Dizer:
- Dizer: No scanner module in chart source; only `volumeFixtures.tsx` (fixture); `.env` connects to moomoo/OpenD for chart feed only
- Scanner feasibility: eTape proves a session-aware scanner is viable with OpenD + quota control + shared warm pool — but requires subscription/entitlement verification and quota management (documented in plan, not verified by us independently)
- Important distinction (from plan): Provider-generated top movers (native rank 3410-3413) ≠ full-market snapshot (3203) ≠ V2 stock screen (3252) ≠ scanning only open chart symbols. Dizer currently scans only open chart symbols; expanding to watchlist requires adopting one of these discovery modes.

---

## 4. MARKET-DATA RECORDING / REPLAY

Verified:
- SQLite journal `etape.db`; tick archive under `~/.eTape/ticks/` (up to 30 ET dates; 10 GiB cap; 2 GiB reserve)
- `engine/internal/tickstore/README.md`
- Replay uses same engine for live + replay (plan mentions "same engine processes live and replay events")
- Chart data: OpenD K_1M first, K_DAY; optional Alpaca/Yahoo fill uncovered ranges; finalized bars archive before UI update stream

BLOCKED:
- SQLite schema exact — not inspected
- Replay determinism proof — design stated; not independently reproduced
- Whether replay reproduces 3-strategy outcomes — not tested (no 3-strategy replay engine in Dizer either)

Comparison to Dizer:
- Dizer: No replay engine found; historical data depends on external feed; no SQLite archive
- Improvement potential: Replay module (high effort; requires tick archive + engine)

---

## 5. PAPER SIMULATOR / EXECUTION

Verified from plan / README / engine design:
- `engine/internal/exec/README.md` — execution core guide
- Chart Risk Entry: two engine-held STOP_LIMITs; size from saved risk budget; partial/late fills; disarm/cancellation/recovery; phase-checked chart amendments
- Day Limit-if-Touched: engine-held during PRE/RTH/POST; BUY at or below trigger; SELL at or above; fresh Last-Eligible print creates linked venue LIMIT child; live-account acknowledgement separate from enablement
- Extended-day stop-limits: engine-held until fresh Last-Eligible trigger; parent lifecycle persisted; pauses across restart/feed loss
- Partial fills handled; spread/slippage/latency addressed in simulator design

BLOCKED:
- Exact fill-algorithm source — `exec/` files not opened at function level
- Order-book-based fill logic — verified concept; code not inspected
- Comparison to Dizer paper execution — Dizer execution details not in chart component; unverified elsewhere

---

## 6. PERFORMANCE / ARCHITECTURE COMPARISON

Verified:
- eTape: Go + React/TS; canvas renderers; SQLite persistence; WebSocket `uihub` (JSON topics); `tygo` generate
- Dizer: Rust/Tauri + webview; SVG `CandleChart.tsx` (memoized, ResizeObserver); `KeyLevelStore` (non-React); `useLayoutEffect` preview
- No measured benchmarks found in eTape README (BLOCKED for performance claims)

Key architectural difference verified:
- eTape: high-rate paths avoid UI framework state; live orders pass execution gates; canvas imperative render
- Dizer: SVG + memoization + independent instances per timeframe (1m/10m/Daily); drag uses imperative `.kl-hitband` preview + commit-on-release (preserved in edit)

---

## SUMMARY — WHAT CAN BE ADOPTED WITHOUT ARCHITECTURE CHANGE

| Feature | Evidence Level | Effort | Dizer Impact | Note |
|---|---|---|---|---|
| Daily watchlist scanner (Qullamaggie / eTape design) | Verified design (plan + README); code not at line level | Low | Add-on module; no SVG change | Uses existing OpenD; must verify quota/subscription |
| Paper-simulator improvements (fill logic, risk gate) | Verified design (exec README + plan); functions BLOCKED | Low-Med | Separate module | Improves confidence; no chart drag impact |
| L2 DOM ladder (canvas) | Folder verified; function BLOCKED | Med | Add-on component | Needs OpenD L2 entitlement |
| Tape ring buffer | Folder verified; function BLOCKED | Med-High | Separate module | Needs tape feed; separate from chart |
| Replay / deterministic test | Design verified; independent reproduction BLOCKED | High | Separate pipeline | Requires tick archive + engine |

---

## MARKED BLOCKED SECTIONS (Explicit)

- eTape Go function bodies for L2 aggregation, tape ring-buffer, scanner filters, quota pacer, replay engine, simulator fills — file names verified; line-level code not accessed (GitHub auth / raw 404)
- Independent backtest reproduction (Qullamaggie) — not executed
- Moomoo/OpenD live scanner endpoint verification — docs linked but not independently called (user prohibited live provider tests / quota use)
- Dizer paper-order execution details — not inspected beyond chart component
- Dizer strategy arming / radar / hotkeys — not found in quick audit; unverified
