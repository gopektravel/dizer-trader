# STAGE 6–8 — Integration, regression and Beta 0.1.4 release candidate

Status: **complete** — automated gates green and the Windows NSIS installer built.

No commit, no push, no reset/revert/stash/clean, no automatic install were performed.

## 1. WORKTREE AUDIT
- Branch `feature/human-workspace`, HEAD `ea42b9b` — **no staged changes, no commits made**.
- 252 changed paths (75 modified, 177 untracked) — the expected shared, heavily-uncommitted
  worktree. Concurrent edits were inspected and preserved.
- No build-sensitive edits in the 30 minutes before the version bump (the last write was the
  Stage-5 work at 02:59; the gates were run at ~03:0x–03:2x).
- Version bumped **0.1.3 → 0.1.4** in `package.json`, `package-lock.json` (×2), `src-tauri/tauri.conf.json`,
  `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`dizer-trader`).
- Build config: `bundle.targets = "nsis"`, `frontendDist = ../dist`, `beforeBuildCommand = npm run build`.
- Icon **untouched**; SHA256 still the canonical value.

## 2. FEATURE REGRESSION
| Area | Item | Evidence |
|---|---|---|
| Workspace | Three charts permanently visible | `defaultLayout.ts`, dockview tests |
| Workspace | Empty-workspace ticker typing / Ctrl+K | `SymbolEntryController.tsx` (`ctrlKey`/`metaKey`), `symbolEntryKeys` tests |
| Workspace | Symbol switching | `DizerWorkspace` / manager tests |
| Workspace | Dockview persistence | `layoutPersistence` tests |
| Key levels | Shift+click creation / drag | `keyLevelGesture` tests |
| Key levels | One active editor | `chartOwnsLevelEditor` / levelEditorOwnership tests |
| Key levels | ARM / DISARM | `CandleChart.tsx` (ARM/DISARM), `setupPermissions`, `hammerWindow` tests |
| Key levels | Multi-strategy permissions | `setupPermissions` tests |
| Key levels | Radar membership | `radarDay`, `RadarProximityGallery` tests |
| Market data | Genuine charts / daily / intraday | Stage-1 daily fix; market-data suite |
| Market data | Level 2 / Time & Sales | `L2AndTape`, `printSignificance` tests |
| Market data | Freshness / no fabricated data | `DataSourcePanel`, `MarketDataRouting` tests |
| Indicators | VWAP / raw volume / Better Volume | `volumeRawScale`, `volume1mOverlay` tests |
| Indicators | VMOM / optional RVOL / forming bar | `vmom`, `vmomOverlay` tests |
| Paper | Positions/entries/P&L/risk/stops/4R-10R/flatten | `src/paper/__tests__`, `src/strategy/__tests__` |
| Paper | No live broker execution | `TradeZeroBrokerAdapter` is read-only (throws on `submitOrder`); `paperIntegration.test.ts` asserts paper source never calls `invoke`/`submitOrder`/`placeOrder` |
| Window | F11 / toolbar fullscreen / Escape / resize | `platform/fullscreen.ts` + `fullscreen.test.ts`; ACL permission added |

Native-only behaviour (real WebView2 fullscreen, live provider feeds) is listed under §7 and is
**NOT** claimed as verified from the automated suite.

## 3. AUTOMATED VALIDATION
| Gate | Result |
|---|---|
| `npx tsc --noEmit` | **exit 0** |
| Focused feature suites (charts/panels/workspace/layout/platform/universe/paper) | **1384 passed** |
| Focused market-data suite | **327 passed / 3 skipped** |
| Full Vitest — **parallel** (default) | **1867 passed / 3 skipped (1870)**, exit 0 |
| Full Vitest — **serial** (`--fileParallelism=false`) | **1867 passed / 3 skipped (1870)**, exit 0 |
| `cargo check` | **exit 0** (warnings only: unused vars in `bars_benchmark`/`bars_scheduler_conformance` bins) |
| Production frontend build (`npm run build`) | **exit 0** (`dist/index.html`, 179.5 kB CSS, 988.5 kB main JS; large-chunk advisory only) |

The previously observed parallel timing flakes did **not** reproduce this run; both parallel and
serial results are recorded above. No failure was hidden or retried away.

## 4. PERFORMANCE
**NOT MEASURED.** No before/after baseline and no profiler are available in this environment.
No speed improvement is claimed. (Stage 5 replaced the per-print full-buffer sort with an
in-order fast path — a correctness-neutral, clearly-safe change, not a measured speedup.)

## 5. VERSION AND ICON
- Version consistently **0.1.4** (all five files).
- Icon SHA256 `94264075D738586A13E39EF4F10E1FA357DEB84EDF1613339C75057F174C975F` preserved.
- Runtime credentials preserved at `%APPDATA%\Dizer Trader\.env` (untouched).
- No `.env` in `dist/`; the bundle declares no `resources`, so no secret is bundled.

## 6. INSTALLER
Built successfully with `npx tauri build` (release profile compiled in ~12m39s; NSIS via makensis).

- **Artifact:** `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.4_x64-setup.exe`
- **Size / timestamp:** 2.6 MB, 2026-10-09 03:30:23 (fresh).
- **Version:** app binary `dizer-trader.exe` reports `ProductVersion = 0.1.4`, `FileVersion = 0.1.4`.
- **Icon:** canonical SHA256 preserved (`94264075…C975F`); bundle references `icons/icon.ico`.
- **Frontend assets:** the app binary embeds the current build — the main chunk `index-BhLOc2x2.js`
  (988.53 kB) is referenced in the exe. (The NSIS payload is LZMA-compressed, so names are not
  verbatim there — expected.)
- **Secrets:** none of the six real credential values from `.env` appear in the installer **or**
  the app binary (byte-scan, values never printed). `dist/` contains no `.env`; the bundle
  declares no `resources`.
- **Not installed automatically.**


## 7. NATIVE ACCEPTANCE CHECKLIST (for the user)
Automated verification is §3; the following must be done by a human on the built app.

1. Launch **Dizer Trader** (paper mode).
2. Type `NVDA` into the empty workspace ticker entry.
3. Verify the **daily** chart shows real daily history (no lone fake candle).
4. Verify the **10-minute** chart.
5. Verify the **1-minute** chart.
6. Verify **volume bars** on the 1-minute chart.
7. Verify the **VMOM** line (and the dashed forming-bar endpoint).
8. Verify **Better Volume** highlighting (toggle on/off).
9. Inspect **T&S ordinary prints** (ALL mode).
10. Inspect **T&S significant prints** (SIG mode; LOW/NORMAL/HIGH).
11. Inspect **L2 depth** (only if the provider actually delivers it).
12. **Shift+click** to create a key level; ARM it.
13. Verify **Radar membership** reflects the armed level.
14. Verify exactly **one** level editor is active at a time.
15. **Reset** the chart (FIT TIME / FIT PRICE / RESET VIEW).
16. **Resize** panels and confirm the layout sticks.
17. Press **F11** (or the toolbar button) to enter fullscreen.
18. Press **Escape** to exit fullscreen.
19. Verify the **paper position** display, P&L, stops, and flatten controls.
20. Watch for **errors/freezes** (devtools console) during the above.

## 8. FINAL REPORT
- **RELEASE:** Beta 0.1.4 RC (source + Windows NSIS installer).
- **IMPLEMENTED FEATURES:** fullscreen capability fix + toolbar toggle; independent daily
  history + lone-candle guard; single workspace-level key-level editor; professional T&S
  significance engine (ALL/SIG, LOW/NORMAL/HIGH, burst kinds, persistence); volume analytics
  (VMOM module, Better Volume toggle, RVOL insufficient-data honesty); intelligent chart reset
  (FIT TIME/PRICE/RESET VIEW); VWAP excluded from the price scale; compact L2/T&S; rebalanced
  lower row; provider trade-id de-duplication.
- **ROOT CAUSES FIXED:** missing `core:window:allow-set-fullscreen` ACL permission (silent
  fullscreen failure); daily fetch gated on the 1m winner + premarket derived candle replacing
  same-day bars; duplicated level-editor instances; T&S colour conflated with classification;
  VMOM/RVOL without honest insufficient-data states; reset/fit fighting the price scale;
  replayed provider trades double-counted on reconnect.
- **FILES CHANGED:** see the per-stage reports in `docs/dev-reports/` and the version files.
- **TYPESCRIPT:** clean (exit 0).
- **FOCUSED TESTS:** 1384 + 327 passed.
- **FULL TESTS:** 1867 passed / 3 skipped — parallel **and** serial.
- **RUST:** `cargo check` exit 0.
- **FRONTEND BUILD:** exit 0.
- **INSTALLER BUILD:** success — `Dizer Trader_0.1.4_x64-setup.exe` (NSIS, x64).
- **ICON:** canonical SHA256 preserved.
- **SECRETS:** not bundled; runtime `.env` at `%APPDATA%\Dizer Trader\.env` untouched.
- **PERFORMANCE:** NOT MEASURED.
- **KNOWN LIMITATIONS:** no genuine provider capture → live dedup/reconnect correctness not
  proven; Moomoo has no trade id (events preserved by design); throughput/latency/memory not
  measured; native fullscreen/live-feed behaviour not verified here.
- **NATIVE TESTS OUTSTANDING:** all of §7.
- **INSTALLER PATH:** `src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.4_x64-setup.exe`
- **READY FOR USER TESTING:** **YES** (automated gates green; native §7 outstanding).
