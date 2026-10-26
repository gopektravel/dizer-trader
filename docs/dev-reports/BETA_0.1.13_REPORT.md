# Beta 0.1.13 — Native Acceptance / Honesty Audit Report (Windows)

**Date:** 2026-10-26
**Branch:** `feature/human-workspace`
**Source revision tested:** `80b39b1138b91388f74d08afb29e48172a4d5765` (= the 0.1.12 baseline commit)
**Test mode:** Paper only. No live orders, no broker credentials, no live trading enabled at any point.
**Product change in this pass:** none. This pass produced evidence and this report only.
**Recommendation:** **HOLD — do not cut Beta 0.1.13 yet.** See §12.

---

## 0. Verdict in one paragraph

Paper execution is safe and the data surface is honest (it degrades to `STALE` / `CACHED` / `DELAYED` / `NO DATA` rather than pretending to be live), and the 15 built-in engine scenarios all pass natively. But two **new, pre-existing, mouse-path defects** were found in the key-level workflow: **H-LINE never creates a level with a plain click (D1)** and **the level inspector closes itself on any real mouse click, so ARM and STRATEGY permission cannot be set with a mouse (D2)**. Because a level must be armed *and* permitted before any setup may trade, the product's core loop is unreachable by mouse today. That is a release blocker for 0.1.13, independent of the two strategy-logic blockers that were already open. No new installer was built, because no product change was made and a build would have overwritten the only 0.1.12 installer on disk.

---

## 1. Summary table

| # | Check | Result | Notes |
|---|---|---|---|
| 1 | Native F11 fullscreen (enter) | **PASS** | `GetWindowRect` 152,152 1455×937 → 0,0 1920×1200 |
| 2 | Native F11 fullscreen (exit) | **PASS** | Exact restore to 152,152 1455×937 |
| 3 | Native Escape exits fullscreen | **PASS** | Exact restore; ignore when windowed |
| 4 | Toolbar FULLSCREEN toggle (OS mouse) | **PASS** | Both directions, measured |
| 5 | Restore after fullscreen (window state) | **PASS** | Position + size identical, no maximise/restore artefact |
| 6 | Cockpit panels render (6 tabs) | **PASS** | Charts, L2, T&S, RADAR all render after symbol select |
| 7 | Empty states before a symbol | **PASS** | Honest `WAITING FOR SYMBOL` / `NO DATA`, no fabricated bars |
| 8 | Data honesty: live → stale → cached | **PASS** | Footer + per-capability strings observed in all three states |
| 9 | Data Sources drawer routing | **PASS** | `L1/T&S/BARS/L2 → Moomoo/OpenD`, Alpaca/Webull CONNECTED |
| 10 | PAPER panel figures (`$10` 1R, `$40` 4R) | **PASS** | Balance/equity/realised + `NO OPEN POSITION` |
| 11 | Scenario Lab — 15/15 built-in scenarios | **PASS** | All green, app-reported `lab-status` |
| 12 | Restart persistence (layout + symbol) | **PASS** | 7 panels + `AAPL` restored from localStorage keys |
| 13 | `RESET LAYOUT` | **PASS** | 6 default panels, `aria-pressed=false`, symbol retained |
| 14 | `npx vitest run` | **PASS** | 150 files / 2470 tests passed, 1 file + 3 tests skipped |
| 15 | `npx tsc --noEmit` | **PASS** | exit 0 |
| 16 | `cargo check` | **PASS** | exit 0 (3 pre-existing `bars_benchmark` bin warnings only) |
| 17 | H-LINE plain click creates a level | **FAIL** | **D1** — no level created, native click, 0 levels |
| 18 | Level inspector operable by mouse | **FAIL** | **D2** — inspector closes on click; ARM/STRATEGY unreachable |
| 19 | Armed level → permitted setup end-to-end | **NOT TESTED** | Blocked by D2; arm only reachable programmatically |
| 20 | True "no provider connected" state | **NOT TESTED** | Not inducible without stopping OpenD / disabling providers |
| 21 | +4R / ADD event ordering | **BLOCKED** | Undefined policy, not a test outcome (§9.2) |
| 22 | Floor Break confirmation coverage | **PARTIAL** | 4 of 5 qualifiers inert/placeholder (§9.1) |
| 23 | 0.1.12 artifact hashes on disk | **FAIL (record)** | On-disk SHA-256 differ from the 0.1.12 report (§10) |

---

## 2. What was actually tested (method)

- The **installed/portable release binary** was used for behavioural checks where possible; a **debug build** was used only to attach DevTools-protocol instrumentation, with `additionalBrowserArgs` added to `src-tauri/tauri.conf.json` temporarily. That file and `src-tauri/Cargo.toml` were reverted with `git checkout --` afterwards; the tree is clean.
- **Native input** = real OS-level `SendInput` (keyboard and absolute mouse) against the real window, plus `GetWindowRect(MainWindowHandle)` for geometry. This is the only evidence accepted for the F11 verdict.
- **DOM/CDP** was used for text and state (panel contents, localStorage, refused/allowed decisions). No screenshot-based inference was used for any PASS.
- Scenario results come from the application's own `data-testid="lab-status"` / `lab-checks` output, i.e. the real engine's own check lines — not from re-running the test suite.

---

## 3. Fullscreen — corrected verdict on NATIVE-001

`BETA_0.1.12_NATIVE_ACCEPTANCE_REPORT.md` recorded **NATIVE-001 (LOW): "F11 does not toggle native fullscreen"**. **That finding is refuted.** The earlier FAIL was a harness defect, not an app defect:

- It injected `PostMessage(WM_KEYDOWN, VK_F11)` into the **top-level window handle**. The key never reached the WebView2 child that owns focus, so no app handler could ever run. Nothing about the app was measured.
- Its toolbar click at window `y≈20` landed on the **title bar / non-client area**, and the debug binary it drove was rendering the `devUrl` error page.

Re-tested with real OS input and native geometry:

| Action | Before | After | Result |
|---|---|---|---|
| F11 (native keyboard) | `152,152 1455×937` | `0,0 1920×1200` | **PASS** |
| F11 again (native keyboard) | `0,0 1920×1200` | `152,152 1455×937` | **PASS** — exact restore |
| Escape while fullscreen | `0,0 1920×1200` | `152,152 1455×937` | **PASS** — exact restore |
| FULLSCREEN toolbar button (OS mouse) | `1455×937` windowed | fullscreen | **PASS** — both directions |

Runtime corroboration: the renderer's own log contained `fullscreen.key`, `fullscreen.attempt`, `fullscreen.success` for each transition, so the handler ran and the window API succeeded — this is not merely "the window looks different".

`NATIVE-001` should be **withdrawn** from the 0.1.12 record. The prior report is left untracked and unmodified; this document supersedes it on that row.

---

## 4. Defects (reported first, not fixed)

### D1 — H-LINE toolbar never creates a level (HIGH, pre-existing)

**Repro (native OS mouse, clean state):** clear `dizer.key-levels.v1` → reload → click `H-LINE` (button becomes `active`) → click an empty plot area in the DAILY chart.
**Observed:** key-level count stays `0`, `localStorage['dizer.key-levels.v1']` stays `null`.
**Control:** the same click with **Shift** held creates exactly one level (count `1`, persisted record `AAPL · 310.90`, `armed:false`, `setupPermission:[]`). So the create path itself works; only the H-LINE branch does not.

**Cause (source):** `src/components/charts/CandleChart.tsx`
- `:1346-1352` — the `hlineActive` branch on pointer-down records `createRef.current = { pressX, pressY }` and returns.
- `:1699-1705` — pointer-move only *cancels* `createRef`, never consumes it.
- `onCreateLevel?.(` appears only in the **Shift** (`:1816`) and **Ctrl** (`:1830`) branches of pointer-up. The H-LINE press candidate is never resolved, so nothing is ever created and the tool never exits.

**Why tests did not catch it:** `src/components/charts/__tests__/keyLevelUiPolish.test.ts:51-57` asserts that certain strings exist *somewhere in the source file*. That passes for a branch that can never run. It is a false-confidence test, not a behavioural one.

**Impact:** the discoverable toolbar path for the product's central object (a key level) is dead. Only the undocumented Shift/Ctrl modifiers work.

### D2 — Level inspector is closed by any real mouse click (HIGH, pre-existing)

**Repro (native OS mouse):** select a level (inspector opens over the chart) → click the `FLOOR` strategy button, or click the PRICE input.
**Observed:** the inspector closes. `setupPermission` stays `[]`; the input never receives focus (`document.activeElement` is not the input). Same result for the ARM control on the same surface.
**Control:** calling `button.click()` programmatically from the console *does* set `setupPermission: ["FLOOR_BREAK"]` and keeps the editor open — so the React handlers are correct; the **pointer routing** is wrong.

**Cause (source):** the inspector markup is a child of `.chart-svg-wrap`, which owns `onPointerUp={onPointerUp}` (`CandleChart.tsx:2589-2595`). On pointer-up the chart's empty-space branch (`:1843-1850`) calls `selectLevel(null)` **before** the click reaches the button/input. `.kl-inspector button/input/select/textarea { pointer-events: auto }` (`src/styles/terminal.css:2805-2810`) makes the child hit-testable but does not stop the event from bubbling into the chart's selection reset.

**Impact (this is the release blocker):** ARM and STRATEGY permission are the *only* way a level becomes tradeable. With D2, neither can be set with a mouse. A user cannot arm a level, therefore cannot permit a setup, therefore cannot get a paper entry from the UI at all. The product's core loop is unreachable by mouse even though the engine is fine.

**Consequence for this audit:** the end-to-end "armed level → permitted setup → paper entry" check is **NOT TESTED**; it is blocked by D2. Only the programmatic path sets the fields, and testing through programmatic mutation would not be evidence about the shipped interaction.

### OBS-001 — Intermittent renderer spin (MEDIUM, unreproduced)

One renderer process reached **737 s CPU / 783 MB** working set during rapid automated scenario switching; the window stayed `Responding=True` (the OS message pump is in the host process) while `Runtime.evaluate` never returned; CDP `/json/list` stayed healthy. Only recovery was killing the process. **Not reproduced** in two subsequent full passes (23 scenario runs total, each <500 ms).

No unbounded loop was found in the runner: `ScenarioLab.runAll` is `while (stepIndex < steps.length) step()` over a finite array, and the visual runners use `setInterval` with a pause path. Treat as an open, low-frequency renderer-scheduling risk; do not close it as "fixed", and do not treat it as the cause of D1/D2 (those reproduce deterministically with zero CPU load).

---

## 5. Cockpit panel audit

| Panel | Before symbol | After `Ctrl+K` → `AAPL` |
|---|---|---|
| `AAPL · DAILY` | `WAITING FOR SYMBOL` empty state | 6 months of real daily bars, honest `DELAYED` badge |
| `AAPL · 10 MIN` | empty state, `PRE` markers | intraday bars, `ATH` annotations, price axis |
| `AAPL · 1 MIN` | empty state | bars, `VOL TREND INCREASING ↗`, `ATR 0.08` |
| `LEVEL 2` | empty grid | 10+ levels per side, `SIZE BID ASK SIZE ORD`, `updated 0s ago`, `MID/SPREAD` |
| `T&S` | `MARKET CLOSED` / empty | tape rows, `MARKET CLOSED` while session closed (correct) |
| `RADAR` | empty state | symbol row with proximity/strategy status |
| `PAPER` | balance card | `$1000.00` balance/equity, `+$0.00` realised, `1R $10.00 · 4R $40.00`, `NO OPEN POSITION` |

Every panel distinguished "no data" from "no symbol". No fabricated prices were observed at any point.

---

## 6. Data honesty (this is the strongest part of the build)

Observed states, in order, during the audit:

| State induced | Footer | Per-capability line | Verdict |
|---|---|---|---|
| Warm, OpenD fresh | `DATA LIVE` | `L1 LIVE · L2 LIVE · T&S LIVE · BARS LIVE` | honest |
| Streams went quiet | `DATA STALE` | `L1 LIVE · L2 LIVE · T&S STALE · BARS LIVE` + "Connected to Moomoo/OpenD but no fresh data (trades)" | honest — explains *why* |
| Page reload, cache only | `DATA CACHED` | (cached classification) | honest |
| Restart on a Sunday evening, Webull route | `DATA DELAYED` | `L1 DELAYED · L2 LIVE · T&S DELAYED · BARS NO DATA` | honest |
| Session | `CLOSED WEEKEND \| OPENS IN … 2026-10-26` | — | correct for the machine clock |

Data Sources drawer: `Moomoo/OpenD`, `Alpaca`, `Webull` all `CONNECTED`; `L1 / T&S / BARS AUTO → Moomoo/OpenD`; `L2 → Moomoo/OpenD`; ADVANCED cells read `LIVE 9s / STALE 3m / LIVE 10s / NOT VERIFIED`.

**Observation (LOW, cross-surface wording):** the drawer's `CONNECTED` and the footer's `DATA DELAYED` / `BARS NO DATA` are both true and not contradictory, but they use different vocabularies (transport state vs freshness). A reader can see `CONNECTED` for a provider that is currently supplying nothing usable. Worth a one-line clarifier in the drawer ("CONNECTED ≠ data flowing"), not a functional defect.

**Not tested:** the case where *no* provider is connected at all. Reaching it means stopping OpenD or disabling providers in settings — i.e. mutating the user's environment. It is covered by unit tests only, and must remain **NOT TESTED** natively.

---

## 7. Scenario Lab — 15/15 (native, real engine, isolated)

Run inside the shipped app via the lab's own controls; results read from `lab-status` / `lab-checks`.

| # | Scenario | Steps | Result | Key evidence |
|---|---|---|---|---|
| 1 | `volcano-confirmed-long` | 1 | **PASS** 2/2 | `ENTRY`, final position `LONG`, 50 sh @ 100.30 = 1R of $10 |
| 2 | `volcano-no-confirmation` | 1 | **PASS** 3/3 | `NO_TRADE`, `NO_CONFIRMATION` |
| 3 | `volcano-not-eligible-at-open` | 1 | **PASS** 3/3 | `NO_TRADE`, eligibility refusal |
| 4 | `volcano-price-floor` | 1 | **PASS** 3/3 | `NO_TRADE`, price-floor refusal |
| 5 | `volcano-new-trade-cutoff` | 1 | **PASS** 3/3 | `NO_TRADE`, `NEW_TRADE_CUTOFF` (11:30 ET) |
| 6 | `volcano-management-after-cutoff` | 2 | **PASS** 3/3 | existing position still managed after cutoff |
| 7 | `hammer-window-expired` | 1 | **PASS** 3/3 | refusal, FLAT |
| 8 | `hammer-failed-attempts-block` | 2 | **PASS** 6/6 | attempts exhausted, `NO_TRADE` |
| 9 | `floor-break-confirmed-short` | 1 | **PASS** 2/2 | `ENTRY`, final position `SHORT` |
| 10 | `floor-break-no-confirmation` | 3 | **PASS** 3/3 | `NO_TRADE`, `NO_CONFIRMATION` |
| 11 | `floor-break-cutoff` | 3 | **PASS** 3/3 | `FLOOR_BREAK_CUTOFF` (10:00 ET) |
| 12 | `floor-break-add-limit` | 4 | **PASS** 5/5 | 50→100→150 sh, third break `ADD_LIMIT_EXCEEDED` |
| 13 | `shared-profit-targets-4r-10r` | 2 | **PASS** 4/4 | 50→25 at +4R, →13 at +10R, 12 remain |
| 14 | `shared-vwap-trail-monotonic` | 2 | **PASS** 3/3 | tighten-only trail, later looser VWAP ignored |
| 15 | `shared-vwap-stop-merge` | 3 | **PASS** 5/5 | 2×25 sh merged into one 50 sh stop |

Every check row the app emitted was green; no scenario was skipped. **Caveat:** these scenarios assert the engine's *implemented* rules. A green `floor-break-confirmed-short` does **not** prove the confirmation policy is complete — it proves the engine does what the code says (§9.1).

---

## 8. Persistence and layout safety

- **Restart:** 7 panels (`DAILY`, `10 MIN`, `1 MIN`, `LEVEL 2`, `T&S`, `RADAR`, `PAPER`) and symbol `AAPL` restored from `dizer.workspace-layout.v1` + `dizer.last-symbol.v1`. Charts then showed honest `NO DATA Provider 'Moomoo/OpenD' resolved 'streamingBars' with no data for 'AAPL'` rather than stale bars.
- **`RESET LAYOUT`:** reduced to the 6 default panels, `PAPER` toggle `aria-pressed=false`, symbol kept. The user's 7-panel layout was **backed up first** (`layout-backup.json`) and restored afterwards, then verified by reload — the audit did not cost the user their layout.
- **Key levels:** left at `dizer.key-levels.v1 = null`, `H-LINE` off, so nothing the audit created remains.

---

## 9. Strategy blockers (unchanged, deliberately not "fixed by test")

These are policy gaps. Inventing thresholds to make a test pass is exactly the failure mode this codebase is built to avoid, so they are documented, not patched.

### 9.1 Floor Break confirmation coverage — **PARTIAL**

`src/paper/setups.ts:266-269` defines a qualifying confirmation as `bearish.filter(isQualifyingConfirmation)`. The bearish set (`src/paper/confirmations.ts:591-623`) is:
`level2_large_seller`, `bearish_ts_pressure`, `vwap_break` (side `BELOW`), `price_rejection` (side `BELOW`).

Of those four:
- `level2_large_seller` and `bearish_ts_pressure` are **inert** — the L2 and T&S classifiers return `null` by design (`confirmations.ts:450-451`, "no print-side classifier may be invented here").
- `price_rejection` is a **placeholder** (`setups.ts:246-247`).
- `CLEAN_FLUSH_DEFINITION = 'UNDEFINED'` (`setups.ts:571`) — the "clean flush" refinement is not quantified, and is recorded as a named constant precisely so it fails loudly if someone adds a threshold silently.

**Net effect today:** only `vwap_break` BELOW can qualify a Floor Break short. One live qualifier out of four stated. The detector is honest about this in its own signal text, but the *policy coverage* is incomplete, and no report should claim "Floor Break confirmations validated".

### 9.2 +4R / ADD ordering — **BLOCKED (undefined policy)**

`src/paper/engine.ts:1057-1077` — `rebalanceTo5050AfterFirstProfit` collapses stops to 50/50 after the first profit.
`src/paper/engine.ts:1243-1244` — it is invoked **only** on `TAKE_PROFIT_4R`.

Therefore the outcome depends on an ordering the strategy never defines:

| Sequence | Result |
|---|---|
| ADD, then +4R | stops rebalanced to 50/50 |
| +4R, then ADD | 75/25 and **never** rebalanced |

Both are reachable in a live session; the engine silently implements whichever happened first. This is not a bug in the function — the function is only called from one place — it is a specification hole. Until the owner states the intended rule, any test either has to encode an arbitrary choice or skip the case, and this report does neither.

### 9.3 Cross-surface status vocabulary (LOW)

Covered in §6: footer freshness and drawer transport state can disagree in wording while both being true. Not a blocker.

---

## 10. Artifact provenance — on-disk 0.1.12 no longer matches its record

`BETA_SETUP_VALIDATION_REPORT.md` §8 recorded:

| Artifact | Recorded SHA-256 | Recorded bytes |
|---|---|---|
| `dizer-trader.exe` | `28EC62AA…CDAAA9` | 6,949,888 |
| `Dizer Trader_0.1.12_x64-setup.exe` | `6DA473EC…B09A1A` | 2,779,793 |

On disk **now**:

| Artifact | Actual SHA-256 | Actual bytes | Last write |
|---|---|---|---|
| `src-tauri/target/release/dizer-trader.exe` | `D45F9B0B…` (6,949,888 B) | 6,949,888 | 2026-10-25 22:43:53 |
| `…\bundle\nsis\Dizer Trader_0.1.12_x64-setup.exe` | `C8A9785F2598486941B26C479A9BCBAD8A9CC749C3C0C498C5031C9692B8828E` | 2,779,038 | 2026-10-25 22:43:53 |
| `…\0.1.12_x64-setup.legacy-2026-10-12.exe` | `5EAD4675…` | 2,739,831 | 2026-10-12 08:32:43 |

Both 0.1.12 files were rewritten ~4.5 h after the report that "verified" them, so the reported hashes and the bytes on disk describe **different builds**. No copy matching the recorded hashes exists on disk.

Mitigation performed: the current release exe was scanned as text and contains **no** `remote-debugging-port=9222`, **no** `dizer-trader-debug.log`, and **no** `toggle_fullscreen` strings — i.e. it does not carry this audit's debug hooks. (`devtools` does appear; that is Tauri's normal API surface, not a listener.) It still cannot be asserted that either on-disk artifact equals the build that was accepted, and that must be stated plainly rather than papered over.

**Consequence:** if 0.1.13 is cut, it needs a fresh build from a known commit plus hashes recorded *after* the build, with nothing rebuilt afterwards.

---

## 11. Gates

| Gate | Command | Result |
|---|---|---|
| Unit/component tests | `npx vitest run` | **PASS** — 150 files passed, 1 skipped; 2470 tests passed, 3 skipped |
| Types | `npx tsc --noEmit` | **PASS** — exit 0 |
| Rust | `cargo check` (in `src-tauri`) | **PASS** — exit 0; only pre-existing `bars_benchmark` unused-variable warnings |

Working tree after the audit: clean apart from untracked docs. Debug-only edits to `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` were reverted; the debug binary and Vite dev server were stopped.

---

## 12. Recommendation — HOLD

**HOLD Beta 0.1.13.** Reasoning, in priority order:

1. **D2 is a blocker.** ARM and STRATEGY permission cannot be set with a mouse, so no setup can be permitted and no paper entry can be reached through the UI. A release whose central workflow requires a console command is not releasable, regardless of engine quality.
2. **D1 is a blocker.** The documented toolbar path (H-LINE) silently does nothing, and the test that is supposed to protect it asserts on source text rather than behaviour.
3. **9.1 / 9.2 are blockers for a "strategy complete" claim**, and they require a product decision, not code. Cutting a version that implies Floor Break is fully specified would be a false claim.
4. **10** means the 0.1.12 artifacts on disk are not the ones that were signed off; a 0.1.13 build needs to be reproducible and hashed afterwards.
5. **Nothing in this pass changes product behaviour**, so there is no build that would legitimately be called 0.1.13.

**No installer was built.** Beyond "nothing changed", building would have overwritten `Dizer Trader_0.1.12_x64-setup.exe` — the only 0.1.12 installer on disk — and the target directory already holds installers for 0.1.11 and 0.1.13–0.1.32 that must not be touched.

**What is safe to say about 0.1.12 today:** paper-only operation, honest data classification, deterministic engine scenarios, and correct native fullscreen. **What is not safe to say:** that the key-level → arm → permit → trade loop works by mouse, that Floor Break confirmations are fully covered, or that the on-disk binaries match the accepted hashes.

### Suggested order for 0.1.13

1. Fix D2 (stop the chart `pointerup` from clearing selection when the event originated inside `.kl-inspector`), then re-run the armed-level end-to-end check natively.
2. Fix D1 (resolve the `createRef` candidate in the H-LINE pointer-up branch, mirroring the Shift branch) and replace the string-presence test with a behavioural one.
3. Get an explicit decision on 9.2 ordering and on the 9.1 confirmation set; implement only after.
4. Build once from a known commit, then record exe + installer hashes in the same pass, with no later rebuild.

---

## 13. Method notes / limits

- **Not tested natively:** no-provider-connected state (§6); armed-level end-to-end (§4 D2); Windows scaling/font-size changes; multi-monitor fullscreen (`GetWindowRect` was measured on the primary display only); long-duration soak; installer upgrade-in-place over an existing install (would overwrite a preserved installer).
- **Determinism:** the machine clock is Singapore Standard Time; all session/cutoff statements above are ET as rendered by the app, and the audit ran on Sunday evening ET, i.e. outside RTH. That is why `MARKET CLOSED` and weekend footer text appear alongside real data.
- **Evidence sources:** native `SendInput` + `GetWindowRect`; renderer DOM text; the app's own scenario check lines; `localStorage` payloads. No PASS in this report rests on a screenshot alone.
