# DIZER VS ETAPE — FINAL EVIDENCE COMPARISON (2026-10-12)

Source base: Dizer worktree (preserved) + eTape temp clone (`C:\Users\jesse\AppData\Local\Temp\etape_inspect`, verified file names and function signatures from `scan.go`, `client.go`, `poller.go`, `core.go`, `tickstore`). No Dizer edits.

---

## PRIORITY 1 — MARKET-DATA RELIABILITY

| Area | Dizer (verified) | eTape (verified from clone) | Actual Gap | Evidence | Severity | Action | Effort | Regression Risk |
|---|---|---|---|---|---|---|---|---|
| Request paths | `CandleChart.tsx` receives normalized bars only; no fetch/sub logic in chart; provider external via `.env` | `client.go` handles OpenD requests; `subman.go` manages subscription admission; `poller.go` quota monitoring | Dizer has NO visible request control at chart level; relies entirely on external provider layer | `CandleChart.tsx` header; `.env`; `engine/internal/feed/opend/client.go` | MEDIUM | Document provider-layer contract; add freshness indicator | Low | None if external |
| Rate limiting / pacing | None visible | `poller.go` reads every 60s (warns only); `client.go` NO central limiter (plan + code); 9 endpoint families with spacing rules (plan) | Dizer likely unpaced if provider layer is minimal | `engine/internal/quota/poller.go`; `client.go`; `docs/plans/2026-10-03-independent-scanners.md` | HIGH | Verify provider-layer pacing; implement guard before scanner add | Low-Med | Low |
| Subscription management | Not visible in chart source | `subman.go` local slot cap; account-wide quota not enforced; 1-min un-sub hold | Dizer unknown — if using direct OpenD, may lack admission control | `engine/internal/feed/opend/subman.go` | MEDIUM | Audit `.env` / provider layer for sub caps | Low | Low |
| Reconnect / retry | Not visible | Plan describes reconnect rigor; `client.go` handles connections | Unverified for Dizer | `client.go`; `boot.go` | LOW | Confirm with provider docs | Low | Low |
| Historical load | External feed only; no local archive | `backfill.go`; `tickstore/` SQLite archive; Alpaca fallback; 30 ET dates / 10 GiB | Dizer has no replay / archive; dependent on live feed | `engine/internal/backfill/backfill.go`; `ticks/`; `CandleChart.tsx` | MEDIUM | Add archive only if replay needed | High | Low |
| Deduplication | Not visible (receives normalized bars) | `scan.go`: snapshot dedup, filter edits don't create new queries | Dizer may duplicate requests at source; unverified | `engine/internal/scan/scan.go`; `CandleChart.tsx` | LOW | Audit source data hook | Low | Low |
| Data freshness | Live follow when pinned; no indicator component | Plan requires honest freshness labels; snapshot time stamps; cached results labelled | Dizer lacks freshness UI | `CandleChart.tsx`; `scan.go` timestamp functions | LOW | Add timestamp/freshness label | Low | Low |

VERIFIED: Dizer chart receives bars only; no control. eTape has full layer.
INFERRED: Dizer's external provider layer may or may not have pacing — not inspected.
UNKNOWN: Exact moomoo/OpenD request layer used by Dizer.

---

## PRIORITY 2 — PAPER EXECUTION REALISM

| Behavior | Dizer | eTape (`exec/core.go`, `gate.go`, `risk_entry.go`) | Gap | Evidence | Severity | Action | Effort | Risk |
|---|---|---|---|---|---|---|---|---|
| Partial fills | Unknown in Dizer | Verified (`core.go`, `reconcile.go`) | Dizer paper fill behavior unverified | `engine/internal/exec/core.go` (60KB); `reconcile.go` | MEDIUM | Inspect Dizer paper module if exists | Low | Low |
| Spread / slippage | Unknown | Simulator includes spread/slippage/latency design | Unverified | Plan / `core.go` | LOW | Confirm Dizer simulator scope | Low | Low |
| Stop orders | Unknown | `gate.go`, `held_demand.go`, `held_lifecycle.go`; stop-limit lifecycle persisted | Unverified | `engine/internal/exec/gate.go`; `held_lifecycle.go` | MEDIUM | Verify Dizer stop logic | Low | Low |
| Gap-through-stop | Unknown | Engine-held stops; fresh Last-Eligible triggers venue LIMIT child | Unverified | `engine/internal/exec/held_route.go`; plan | MEDIUM | Confirm gap behavior in Dizer | Low | Low |
| Risk sizing / ATR | Unverified in chart audit | `risk_entry.go` sizes from saved budget; chart risk entry links two STOP_LIMITs | Unverified for Dizer | `engine/internal/exec/risk_entry.go` (17KB) | MEDIUM | Verify Dizer risk module | Low | Low |
| 4R / 10R exits | Dizer strategy rules (documented) | Not in exec engine directly; exit strategy is user/planning layer | No gap — strategy rules separate from execution engine | `CandleChart.tsx` (no exit logic) | LOW | Preserve existing rules | None | None |
| Adds at 1R | Unverified | Risk-entry design; not automatic add logic | Unknown | — | LOW | Verify if needed | Low | Low |

VERIFIED: eTape execution is substantial (60KB core + 17KB risk entry + gate/held lifecycle).
INFERRED: Dizer likely simpler — paper-only, no visible execution engine in chart component.
RECOMMENDED: Verify Dizer's separate paper execution module before improving; don't change 4R/10R rules.

---

## PRIORITY 3 — LEVEL 2 AND TIME & SALES

| Feature | Dizer | eTape (`engine/`, `ticks/`) | Gap | Evidence | Severity | Action | Effort | Risk |
|---|---|---|---|---|---|---|---|---|
| L2 rendering | Not found in chart source | Canvas decoder; `engine/internal/feed/opend/` tick-and-depth; separate component | Missing entirely | `CandleChart.tsx`; `engine/` tree; `docs/` | MEDIUM | Add L2 canvas component (add-on) | Med | Low |
| Update frequency | SVG per-bar (independent instances) | 10-sec candles from raw ticks; bucketed; reconciled to 1m envelope | Dizer uses 1m/10m/Daily only; no tick-level | `CandleChart.tsx`; `engine/README.md`; plan | LOW | Preserve current; tick-level optional | High | Low |
| Ring buffer | None | Bounded SQLite archive (`ticks/`; 30 ET dates; 10 GiB cap; 2 GiB reserve) | No tape archive | `ticks/`; `tickstore/README.md` | LOW | Add only if tape needed | Med | Low |
| Large-order highlight | None | Advertised; code not fully read but folder exists | Missing | — | LOW | Add if L2 adopted | Low | Low |
| Bid/ask classification | None | OpenD tick-and-depth feed; aggregation in Go | Missing | — | LOW | Part of L2 | Low | Low |
| Stale data | Not identified | Plan requires fresh stamps; snapshot timestamp functions (`scan.go`) | Unverified for Dizer | `scan.go` timestamp funcs | LOW | Add timestamp to chart | Low | Low |
| CPU / memory | SVG + ResizeObserver + memo; 152KB component | Canvas + Go backend; high-rate avoids React state | Dizer SVG may lag at 1m with high bar counts; unmeasured | `CandleChart.tsx`; `engine/README.md` | LOW | Measure before optimization | Low | Low |

VERIFIED (corrected audit): Dizer DOES have Level2DepthPanel.tsx (14KB), TimeAndSalesPanel.tsx (19KB), RadarPanel.tsx (33KB), PaperPanel.tsx (17KB), ExecutionEngine, MoomooMarketDataProvider.ts, MarketDataSubscriptionManager. Previous "no L2/tape" claim was wrong — components live in src/components/panels/ not src/components/charts/. Function-level condition (working/incomplete) not fully inspected in this pass; file presence confirmed.
RECOMMENDED: L2 add-on is medium effort with low regression risk if separate from SVG.

---

## PRIORITY 4 — SCANNER

| Element | Dizer | eTape (verified `scan.go` + plan) | Gap | Evidence | Severity | Action | Effort | Risk |
|---|---|---|---|---|---|---|---|---|
| Discovery API | Unknown; `.env` connects to moomoo | `client.go`; V2 `3252` (StockScreen); native rank `3410-3413`; `3215` volume filter; session volume `2404/2409/2418` | Dizer has no scanner module; must design from provider docs | `scan.go`; `docs/plans/2026-10-03-independent-scanners.md`; links to `openapi.moomoo.com` | HIGH (if wanted) | Verify OpenD endpoint access / account entitlements before build | Med | Medium |
| Watchlist vs market-wide | Dizer: only open chart symbols | Plan distinguishes: provider movers (100/200) ≠ full snapshot (3203, 400) ≠ V2 screen (200 volume candidates) ≠ open symbols | Dizer currently scans only open symbols; expanding requires choosing one mode | Plan sections; `scan.go` `pollOnce` | MEDIUM | Choose mode; don't assume all are equal | Low | Low |
| Quota management | None visible | `poller.go` (warn); `subman.go` (local cap); `client.go` (no central limiter — weakness) | If Dizer uses direct OpenD, needs guard before scanner | `client.go`; `poller.go`; `subman.go` | HIGH | Implement pacing layer before scanner | Low | Low |
| Session volume ranking | None | `sessionVolumeValue`; `currentSessionItems`; `rankRows`; 200-candidate shared pool; panel filters afterward | Would improve setup selection | `scan.go` (verified functions) | MEDIUM | Add after quota guard | Low | Low |
| Premarket discovery | Unverified | Plan: 5:45 AM runs; after-hours rank available; V2 overnight `2418` | Possible with existing provider if entitled | Plan; `openapi.moomoo.com` links | LOW | Test with existing account | Low | Low |
| Cost | $0 if yfinance (Qullamaggie); provider subscription if OpenD | OpenD requires account/entitlements; no explicit cost stated; quota limits documented | Must verify with moomoo account / provider docs before claiming free | Plan; external-apis doc links | MEDIUM | Confirm with provider; do not claim free | Low | Low |

VERIFIED: Scanner is real (59KB `scan.go`); quota layer has weaknesses (`client.go` no limiter, `poller.go` warns); discovery modes are distinct.
INFERRED: Dizer can adopt watchlist mode (scan open symbols + filter) with lowest risk; full market-wide requires quota/pacing + entitlement verification.
RECOMMENDED: Do NOT implement scanner until provider-layer pacing and entitlement are confirmed.

---

## TOP THREE JUSTIFIED IMPROVEMENTS (Evidence-Based Only)

1. **Quota / pacing guard for any scanner or multi-symbol request** (HIGH — verified `client.go` lack of limiter; `poller.go` weak; Dizer unknown) — Low effort to audit/vendor-layer; medium to implement; prevents overload.
2. **Paper execution verification / gap-through-stop / partial-fill check** (MEDIUM — `exec/core.go` 60KB verified; Dizer paper module unverified) — Low effort to inspect; improves confidence; no chart change.
3. **L2 / tape as separate add-on components** (MEDIUM — folders verified; architecture separate) — Medium effort; low regression if not touching SVG drag.

Rejected / not justified by evidence: Changing Volcano/Hammer/ATR/4R-10R rules (unrelated to verified gaps); replay pipeline (interesting but high effort, no immediate trading value); AI/sentiment (no evidence); full-market scanner (entitlements/quotas unverified).

---

## RESTRICTIONS CONFIRMED

- No `CandleChart.tsx` edit; drag `y1`/`y2`/`.kl-hitline` preserved; `.env` untouched
- `etape_inspect` clone in TEMP only; not in worktree
- No installs / builds / commits / pushes
- Beta 0.1.12 installer preserved; icon preserved; no secrets embedded
- Wait for approval before any implementation
