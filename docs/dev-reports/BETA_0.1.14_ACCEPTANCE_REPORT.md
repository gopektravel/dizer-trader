# Beta 0.1.14 — Offline-First Acceptance Report (paper-only)

**Date:** 2026-10-27 · **Branch:** `feature/human-workspace` · **Built from:** `e517681`
**Mode:** paper-only. No live orders. TradeZero adapter read-only. No strategy rules changed.

## 1. What already existed vs what was implemented

| Area | Existed | Implemented this round |
|---|---|---|
| Deterministic engine tests | 15 setup scenarios, Hammer01/02 + ADD-limit visual runners, engine/eod/sizing suites | Reused as-is; nothing duplicated |
| Real-session replay | Only synthetic FIXT fixture + 390 real SPY bars locked inside a chart fixture (not exported) | `src/replay/offlineSessionReplay.ts`: sequential bar-by-bar replay on the REAL engine (window-pure VWAP/ATR, empty L2/T&S feed, REPLAY label, injected clock, zero provider/persistence contact) + `SPY_REAL_BARS` export + 5 determinism/honesty tests |
| Lifecycle proof | Piecewise across suites; `SetupSignal` has no `kind` (kind lives on events) — previously untested as one flow | `src/paper/__tests__/tradeLifecycle.test.ts`: 11/11 PASS (Volcano entry+stop, Hammer split stops + stepped-window RE-ENTRY, VWAP ADD + one-limit refusal, Floor entry/stopout/retry, Floor ADD 75/25 lineage, 4 rejection classes, +4R/+10R one-shot, VWAP trail, ADD-count reset semantics, EOD with open position, export→restore→keep-trading) |
| SPY-scale perf | Overlay base cache + memoized indicator payload (Beta 0.1.8) | Root-caused the remainder: every quote invalidated the indicator cache → 13 ms full-series recompute per quote-tick. Split values cache (bars-keyed) from per-call freshness + memoized overlay literal. Measured 13.1 → 1.29 ms per quote-tick on identical 10k bars (10x), identical outputs |
| Release | 0.1.13 accepted | Fresh 0.1.14 EXE + NSIS (below) |

## 2. Full lifecycle scenario results (all live-engine, deterministic)

11/11 PASS in `tradeLifecycle.test.ts`; replay determinism 5/5 in `offlineSessionReplay.test.ts`
(390 real SPY bars, window-pure VWAP verified per step, byte-identical reruns).
Notable corrections the engine forced during development (evidence the tests are honest):
`SetupSignal` carries no `kind` (assertions moved to execution events); true Hammer RE-ENTRY
needs stepped window transitions (DONE → re-arm → fresh breakout), not a single re-evaluate.

## 3. Genuine defects found and fixed

1. **Quote-tick full-series recompute** (perf, fixed): `invalidate(symbol)` on every quote
   deleted the indicator cache; `getIndicatorState` recomputed `calculateSessionIndicators`
   over all 10k bars per quote (13.1 ms), hundreds of times/sec in storms, plus downstream
   flatMap + chart-geometry rebuilds. Fixed by values/freshness split + overlay memo;
   freshness/session/values outputs byte-identical (full suite green).
2. **Unmemoized overlay literal** in `TradingWorkspace` rebuilt chart geometry inputs every
   render (fixed with `useMemo` on stable `values`).
3. No strategy, sizing, or rule logic touched. Rust untouched.

## 4. Policy questions requiring your approval (NOT resolved, NOT coded)

**Q1 — +4R/ADD stop-allocation ordering.** Current behavior, demonstrated on the real engine:
50 sh → +VWAP ADD → 100 sh at 75/25 → +4R take → 50 sh rebalanced 50/50 (25/25) →
`doublePosition` ADD → **101 shares reallocated 75 NEW / 26 OLD** (whole-position 75/25
reapplied *after* profit, profit-protective split gone, exposure widened post-profit).
Alternatives: (a) keep current (simplest, matches pre-profit rule — consciously accept
post-profit recompounding); (b) preserve 50/50 across post-profit ADDs (needs a designed
rule for where new shares' stops go — not specified); (c) block ADDs after first profit
(removes an approved action — conflicts with approved behavior, do not silently take).
**Decision needed: (a), (b) with a stop-placement design, or (c)?**

**Q2 — Floor Break clean-flush definition.** `CLEAN_FLUSH_DEFINITION = 'UNDEFINED'`.
Current: break-below + ONE qualifying selling confirmation before 10:00 ET, no structural
filter (a `price_rejection` placeholder never qualifies). Alternatives: (a) keep
confirmation-gated (fewer, evidence-backed trades); (b) define clean-flush structurally
(e.g. break-candle close-below + range expansion vs trailing median + no reclaim within N
minutes — every element is a NEW threshold, i.e. a new rule). **Decision needed: (a) or
a concrete (b) specification?** These two questions blocked nothing else.

## 5. Performance measurements (identical 10k-bar inputs)

| Path | Before | After |
|---|---|---|
| Quote-tick `getIndicatorState` | 13.1 ms full recompute | 1.29 ms (fingerprint + shell; values reused) |
| `aggregateTo10m` per refresh | 8.5 ms | unchanged (already memoized on bars identity; bars change per bar, not per quote) |
| Overlay flatMap + lookup Map | 2.4 ms per rebuild | rebuilds only when bars/settings change (stable `values` ref) |
| Full-series volume overlay | ~7 ms cached base (unchanged) | unchanged |

Engine data path untouched (manager buffers still full history; strategy sees everything).

## 6. Regression results (on `e517681` + lockfile)

- Vitest: **154 files / 2505 passed** (3 skipped) — +19 new (11 lifecycle + 5 replay + 3 cache).
- `tsc --noEmit`: 0 errors. `cargo check`: clean (pre-existing warnings only).
- Native Tauri validation with replay data (debug build, fresh profile, FIXT fixture):
  H-LINE 1 level → PRICE 100.15 exact → FLOOR → ARM → Radar `100.15 WAITING` →
  engine capture `{FIXT, level bcc570bb, FLOOR_BREAK}` with verdict rejections naming the
  level → DISARM → DELETE → profile pristine. PASS.
- Production isolation on shipped `dist/`: 0 fixture/hook/QA references, 0
  `injectDevFixture` calls. Release binary: no eval hook, no fixture flag.

## 7. Final artifacts (0.1.14)

| Artifact | Size | SHA-256 |
|---|---|---|
| `dizer-trader-0.1.14-e517681.exe` | 6,949,888 B | `217AC788…DC5AE12C` (full: `217AC788A1D910E943E8B666F4BBBA70F0C9ABBA5B4561DE0ED14950DC5AE12C`) |
| `Dizer Trader_0.1.14_x64-setup-e517681.exe` | 2,778,799 B | `F71FA746…51C629` (full: `F71FA74631A38AE5DCEB0ED833670290860D733AA8869E204F1413F25A51C629`) |

Archived under `artifacts/beta-0.1.14-e517681-20261027-1257/` (unique names).
Pre-existing 0.1.14 installer (2026-10-13, `FCD391C0…1E087`) preserved in
`artifacts/pre-existing-2026-10-13/`; every older installer + 0.1.12/0.1.13 untouched.
Installer smoke: silent install → FileVersion **0.1.14** → launch `[PAPER]`,
`Responding=True` → silent uninstall removes dir fully. PASS.
User data: key-levels hash `6b9d3f19` (len 2886) byte-identical, last-symbol AAPL,
universe null, paper null, `.env` untouched. Live-trading boundary: `[PAPER]`
everywhere, read-only broker, L2/T&S confirmations double-locked off.

## 8. Acceptance recommendation

**ACCEPT 0.1.14 as the paper-only release** with documented limits: no live fills observed
(market closed; engine correctly idle — zero phantom fills across all runs), no live EOD
observed (rule armed by default + `eodEnforcement` + lifecycle-10 EOD-with-position green),
Q1/Q2 awaiting your call. Next: a live-hours session on this exact binary for fills,
ADDs, profit milestones, and live EOD — no rebuild needed.
