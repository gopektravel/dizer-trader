# Beta 0.1.13 — Live-Hours Paper Acceptance Report (after-hours session)

**Date:** 2026-10-26 20:33–21:10 ET (market CLOSED; opens in ~13h) — all lifecycle stages that require an open session are honestly marked NOT TESTED, not simulated.
**Branch:** `feature/human-workspace` @ `156943f` (release built from `83f2636`, no rebuild, no strategy changes)
**Artifact:** `src-tauri/target/release/dizer-trader.exe` (FileVersion 0.1.13, SHA-256 `F941B11B…E90079`)
**Mode:** paper-only. No live orders. TradeZero adapter read-only.
**Profiles:** main user profile used read-only + one restart cycle; all interactive trial work ran on a fresh WebView2 profile (deleted afterwards).

## 1. Before market open

| Check | Result | Evidence (timestamps ET) |
|---|---|---|
| Startup | PASS | Release PID alive 30s+, `Responding=True`, title `DIZER TRADER — Day Trading Terminal [PAPER]`, CDP eval ~207 ms |
| Version/branding | PASS | FileVersion/ProductVersion 0.1.13, `[PAPER]` in title |
| Providers | PASS | DATA drawer ~20:34: Moomoo/OpenD CONNECTED, Alpaca CONNECTED, Webull CONNECTED; routes AUTO (L1→Webull, T&S→Webull, L2→Moomoo/OpenD) |
| Freshness (after-hours) | PASS with note | AAPL L2 book live (`updated 0s ago`, 343.41/343.49, spread 0.080, mid 343.45); 1m/10m/daily bars cached with axes; T&S honestly `MARKET CLOSED — no live prints expected`; Radar footer `CLOSED — OPENS IN 12:55:04 — DATA CACHED 20:34:55 ET`. Note: ticker-bar LAST showed `—` while L2 mid was available (cosmetic L1 staleness, not a data loss) |
| Premarket availability | NOT TESTED | No premarket session during window; honest CLOSED state shown |
| PAPER-only boundary | PASS | `[PAPER]` everywhere; `paper-trading.v1` null; paper account `$1000.00 / $0.00 realized`; no `__dizerLastEngineEval`, no `dizer.dev-fixture` on release |
| Paper state backup | PASS | LevelDB copied to `artifacts/live-hours-acceptance-20261026/` before trial; user key-levels hash `6b9d3f19` (len 2886) recorded |
| Baseline CPU/RAM/responsiveness | PASS | Settled main profile: top renderer 0.7 s CPU / 15 s, 174 MB WS; CDP eval 207 ms |

## 2. During eligible trading hours

Market was closed for the entire window (20:33 ET Monday evening). No eligible session occurred. Nothing was forced.

| Check | Result | Evidence |
|---|---|---|
| Create/arm valid key levels (release, real input pipeline, fresh profile, AAPL) | PASS (live observation, after-hours) | 20:38 ET: H-LINE created exactly 1 level @343.70 → inspector opened → PRICE committed exactly 343.55 → FLOOR assigned → ARM → store `armed:true monitoring:true perm:[FLOOR_BREAK]`; Radar `LEVEL 343.55 / WAITING` → price drifted 343.43→343.49 and Radar followed live to `-0.02% NEAR LEVEL` (chart↔Radar sync proven) |
| Confirmation evidence | NOT TESTED | No eligible setup window (after-hours, past 10:00/11:30 cutoffs); correctly did not weaken rules to produce one |
| Engine signals / rejection reasons | NOT TESTED (live) | Journal `No events yet`, no position; `logNoTradeRejections` defaults off so idle non-trades are not journaled — correct silence, not missing evidence. Engine eligibility itself proven on identical code via dev-build eval capture (prior report); release has no dev capture by design |
| Paper entries, sizing, protective stops | NOT TESTED | No fill could occur after-hours; none forced |
| ADDs / partial exits / profit milestones | NOT TESTED | Nothing to manage with no position |
| Radar/chart sync | PASS | WAITING → NEAR LEVEL transition tracked live |

## 3. End of day

| Check | Result | Evidence |
|---|---|---|
| Scheduled EOD flatten in app | NOT TESTED | Next 15:55 ET far outside window; market closed |
| EOD rule arming (read-only) | PASS | `eodFlattenEtMinute: REGULAR_CLOSE_MINUTE` default; `isEodFlattenDue` present; covered by `eodEnforcement.test.ts`. No code touched |
| Flat state / persistence / restart | PASS | Fresh-profile trial fully cleaned (levels `{}`, universe `[]`); main profile restarted: key-levels hash `6b9d3f19` len 2886 identical, last-symbol AAPL, universe null, paper null — user positions/settings survive restarts |

## 4. Performance (release binary, live data)

| Load | Result | Measurements |
|---|---|---|
| AAPL normal-scale (~1.4k bars) | PASS | Charts render (axes, VOL trend, ATR 0.09–0.26); ticker LAST 343.44, VOL 42.74M, RVOL 0.60, SPRD 0.140 once subscribed; CDP eval 207–265 ms; settled renderer ~0–1.2 s CPU / 30 s |
| SPY large-scale (~6–10k 1m) | PASS with follow-up | 1m chart rendered (axes, VOL trend, ATR 0.09); CDP eval 450 ms; bootstrap worker burn 14.1 s / 30 s during first paint, main renderer 1.2 s / 30 s; settled afterwards. Better than the prior SPY saturation episode |
| L2 / T&S updates | PASS | L2 book ticking (`updated 0s ago`); T&S honestly idle when closed |

**Bottleneck (no engine/strategy change):** remaining cost is bootstrap first-paint + L2-storm fan-in on very large series; per-tick indicator work is already cached (`volume1mOverlay` completed-bar cache, memoized indicator payload from Beta 0.1.8). Follow-up is paint-side only: progressive first paint / windowed warm-up for 10k-bar series. Not a release blocker at normal scale.

## 5. Preservation

- Installers: all preserved; 0.1.13 archived under unique `-83f2636` names; no rebuild.
- User data: `.env` untouched; user key levels verified by id scan — only user levels present, zero trial residue; leveldb backup retained under `artifacts/live-hours-acceptance-20261026/`.
- Temp profiles and harness processes cleaned up.

## 6. Recommendation

**HOLD for full live-hours acceptance** (fills, ADDs, profit milestones, live EOD all NOT TESTED — market was closed), **ACCEPT the after-hours portion**: startup, providers, freshness honesty, PAPER boundary, key-level/Radar lifecycle on release, restart persistence, and performance are all PASS with measurements. Next step: a live session 09:30–16:00 ET running this exact binary; do not rebuild, do not resolve +4R/ADD or Floor Break policy without explicit approval.
