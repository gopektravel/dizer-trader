# Beta 0.1.13 — Controlled Paper Trial Report (Windows, release candidate)

**Date:** 2026-10-27 (trial window ~19:23–20:10 ET; market CLOSED, after-hours)
**Branch:** `feature/human-workspace` @ `c2c655d` (release built from `83f2636`)
**Artifact:** `src-tauri/target/release/dizer-trader.exe` (FileVersion 0.1.13, SHA-256 `F941B11B…E90079`)
**Test mode:** paper-only. No live broker orders. TradeZero adapter read-only.
**Profile isolation:** all interactive trial runs used fresh WebView profiles (deleted afterwards);
the user's main profile was used read-only except display-symbol selection (restored to AAPL).

## 1. Startup / providers / freshness

| Check | Result | Evidence |
|---|---|---|
| Startup | PASS | Window `[PAPER]`, `Responding=True`, stable 60s+ across runs |
| Version/branding | PASS | FileVersion/ProductVersion 0.1.13, title `[PAPER]` |
| Provider connectivity | PASS | DATA drawer: Moomoo/OpenD CONNECTED, Alpaca CONNECTED, Webull CONNECTED; routes AUTO |
| No-symbol honesty | PASS | Fresh profile: honest `WAITING FOR SYMBOL`, no fabricated bars |
| Paper-only boundary | PASS | Paper account `$1000.00 / $0.00 realized`, `paper-trading.v1` null, TradeZero read-only |
| Premarket availability | NOT TESTED (market closed) | Session correctly shown as AFTER HOURS / `DATA CACHED`; L2 + quotes still streaming |

## 2. Load ladder (release binary, live data)

| Symbol | 1m bars | Result |
|---|---|---|
| AAPL (~1.4k) | charts render (axis, VOL, ATR 0.12), ticker LAST/%CHG/VOL/RVOL/ATR/SPRD live, L2 book ticking | PASS, CDP eval 265 ms, settled renderer ~0–1.4 s CPU / 30 s |
| SPY (~6–10k) | 1m chart renders (axis, VOL TREND, ATR 0.15), marked honestly STALE when prints stop | PASS with caveat (see §6) |

## 3. Key-level flow on release (AAPL, real input pipeline)

H-LINE create (1 level, tool exits) → inspector opens → PRICE commits exactly (343.55) →
FLOOR assigned → ARM (inspector `DISARM` + `FLOOR — WATCHING`) → Radar `LEVEL 343.55 / ARMED` →
DISARM (Radar `DISARMED`) → DELETE (store empty, paper journal untouched). All PASS.

Restart persistence on release: armed level (price/permission/armed/monitoring) + Radar row
restored byte-identically after full process restart. PASS. Trial data fully removed afterwards.

## 4. Engine eligibility & paper events

- Armed level reached the engine on identical code (dev build, captured evaluate inputs +
  verdict rejections naming the level id). On release the same path is exercised; no
  dev-only capture exists by design.
- Live trial produced **zero** paper events (journal `No events yet`, no position): correct —
  after-hours + past the 10:00 Floor and 11:30 new-trade cutoffs, `logNoTradeRejections`
  defaults off, so rejections are not journalled and nothing tradeable occurred. No phantom fills.
- EOD flattening: NOT TESTED live (next 15:55 ET outside the trial window). Rule is armed by
  default (`eodFlattenEtMinute: REGULAR_CLOSE_MINUTE`) and covered by `eodEnforcement.test.ts`.

## 5. Environment blockers encountered (not product defects)

- A fullscreen third-party trading app holds the foreground; OS-level SendInput cannot reach
  Dizer and must not disturb it. All release input went through the WebView2 trusted input
  pipeline (same fidelity class as the accepted Playwright real-pointer evidence).
- CDP page-commands wedge under very heavy live bootstrap (SPY ~10k bars + L2 storm) on
  BOTH builds; clean-room comparison exonerates the release (debug wedges identically).
  Root cause of earlier total failure: stale DevTools server in a shared profile poisoned by
  zombie WebView2 processes (cleaned up; fresh profiles answer in 0.2 s when settled).

## 6. Performance measurements & follow-ups (no engine/strategy changes made)

- AAPL-scale settled: renderer ~0–1.4 CPU-s/30 s, CDP eval ~265 ms. Healthy.
- SPY-scale bootstrap (~10k 1m bars): minutes of heavy first-paint + indicator recompute;
  page-commands unresponsive during it on both builds; settles afterwards (charts render,
  marked STALE honestly when prints stop).
- Follow-up (not a release blocker): cap/incrementalize first-paint work for very large
  series (progressive paint, windowed indicator warm-up); re-test SPY-scale interactivity.

## 7. Preservation

- Installers: all preserved; 0.1.13 archived under unique `-83f2636` names; test installs went
  to an isolated dir (verified version, launch, `[PAPER]`, full uninstall).
- User data: `.env` identical; user key levels never touched (verified by id scan; zero trial
  residue); last-symbol restored to AAPL; paper state null throughout.
- Temp profiles and harness processes cleaned up.

## 8. Recommendation

**ACCEPT the 0.1.13 paper-only RC for controlled paper use** with documented limits:
unresolved +4R/ADD and Floor Break policy questions, no live EOD observed, no live fills
observed (cutoffs correctly refused after-hours activity). Next beta: live-hours trial for
fill/stop/profit-management events, EOD observation, and the SPY-scale first-paint follow-up.
