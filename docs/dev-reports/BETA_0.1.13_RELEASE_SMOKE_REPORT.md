# Beta 0.1.13 — Release Smoke Report (Windows, paper-only RC)

**Date:** 2026-10-27
**Branch:** `feature/human-workspace`
**Source revision (built):** `83f2636` — version triple bumped to 0.1.13 (package.json, tauri.conf.json, Cargo.toml + lock).
**Test mode:** paper-only. No live broker orders; TradeZero adapter is read-only (`submitOrder` throws).

## 1. Artifacts

| Artifact | Path | Size | SHA-256 |
|---|---|---|---|
| Release EXE (fresh) | `src-tauri/target/release/dizer-trader.exe` | 6,949,888 B | `F941B11B…E90079` (full: `F941B11B524E6F5394391F8C9B26DEE2DA8D59186E98E48B900E77FF79A9`) |
| NSIS installer (fresh) | `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.13_x64-setup.exe` | 2,780,261 B | `6F35F3F4…00720C` (full: `6F35F3F479C8B3C6DE250C76597EA831F394F61380AFB21E231E93A72E00720C`) |
| Archive copies | `artifacts/beta-0.1.13-83f2636-20261026-2342/` (unique `-83f2636` filenames) | — | same hashes as above |
| Pre-existing 0.1.13 installer (2026-10-12) | `artifacts/pre-existing-2026-10-12/` (moved aside before build, preserved) | 2,739,374 B | `88796195…7522A48` |
| Release EXE version resource | FileVersion/ProductVersion | — | **0.1.13** |

Build: `npm run build` (tsc + vite, `dist/`), then `npx tauri build -b nsis` (release profile, ~16 min + bundle pass).
Every previous installer (0.1.11–0.1.32) preserved; the old 0.1.13 file was archived, not overwritten.
0.1.12 artifacts untouched (release EXE hash `D45F9B0B…` recorded pre-build).

## 2. Production isolation (on the built `dist/` bundle)

- `dizer.dev-fixture`, `__dizerLastEngineEval`, `DEV_FIXTURE`, `fixture=1`, `VITE_QA_*`: **0 references**.
- `injectDevFixture`: method body ships (1 inert occurrence), **0 call sites**.
- `radar-fixtures` / `l2-fixtures` / `tape-fixtures` / `vol-fixtures`: **0 references** (DEV branches eliminated).
- All fixture/diagnostic callers are `import.meta.env.DEV`-gated; production `DEV === false` drops them.
- Live trading coerced to PAPER (`AppConfig`), `risk.allowLiveTrading` hardcoded false, L2/T&S confirmations double-locked off by default, no `VITE_` live flags in build env.

## 3. Native release smoke test

| Check | Result | Evidence / method |
|---|---|---|
| Release EXE starts | PASS | PID alive 60s+, `Responding=True`, title `DIZER TRADER - Day Trading Terminal [PAPER]` |
| Version + branding | PASS | FileVersion/ProductVersion **0.1.13**; `[PAPER]` in title |
| Backend data flow | PASS | Backend logs: SPY 6255×1m + 400 D bars, L2 stream, Alpaca connected |
| Fixture/diagnostic leakage | PASS | Live eval: `__dizerLastEngineEval` absent, `dizer.dev-fixture` null |
| NSIS silent install (isolated dir) | PASS | Installed `dizer-trader.exe` 6,949,888 B, FileVersion **0.1.13**, uninstaller present |
| Installed app launch | PASS | `[PAPER]` title, `Responding=True` |
| Silent uninstall | PASS | Install dir fully removed |
| Paper-only enforcement | PASS | `[PAPER]` everywhere; `paper-trading.v1` null; TradeZero read-only |
| Charts / H-LINE / inspector / ARM / DISARM / Radar / engine on release binary | NOT TESTED (environment-blocked, see §5) | Covered on identical code: dev build + Playwright real-pointer suite (Tests 11/12) |
| Restart persistence on release binary | NOT TESTED directly | Mechanism identical (localStorage); proven byte-identical on dev build (§4 of prior report) |
| User-state preservation | PASS | `.env` identical; key-levels contain only user levels (my test ids absent everywhere); universe key untouched (`null`) |

## 4. Strategy limitations (explicitly unresolved — no rule changes)

- **+4R/ADD ordering:** post-`TAKE_PROFIT_4R` 50/50 allocation is reverted to 75/25 by a later whole-position ADD reallocation. Whether intended is unspecified; refusing post-profit ADDs would remove approved behaviour. Reported, not implemented.
- **Floor Break clean-flush:** `CLEAN_FLUSH_DEFINITION = 'UNDEFINED'`; any distance/time/volume threshold would be a new rule. Reported, not implemented.

## 5. Environment blockers encountered (not product defects)

- A fullscreen third-party trading app (HMR.exe) covers the screen and holds foreground; OS-level SendInput cannot reach Dizer and must not disturb it.
- CDP page-domain commands wedge under heavy live bootstrap load (both builds) and against a poisoned shared WebView profile (stale DevTools server after zombie accumulation). Verified via controls: fresh profile + idle renderer answers in 0.2s; browser-level commands always answer; debug build wedges identically.
- Provisional performance observation (both builds, needs a follow-up, not a blocker): under very large live bootstraps (SPY ~10k 1m bars + L2 storm) the renderer saturates; normal-scale symbols (AAPL ~1.4k bars) ran responsively for hours.

## 6. Regression results (on `83f2636`)

- Vitest: **151 files / 2486 passed** (3 skipped), incl. 3 new `devFixture` tests.
- `tsc --noEmit`: **0 errors**. `cargo check`: finished, pre-existing warnings only.

## 7. Recommendation

**ACCEPT Beta 0.1.13 as a paper-only release candidate** with documented limitations (§4) and the interaction-on-release gap declared (§3/§5).
Do not cut a live-trading build; do not resolve the policy questions silently.
