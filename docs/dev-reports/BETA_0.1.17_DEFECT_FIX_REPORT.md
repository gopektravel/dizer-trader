# Dizer Trader 0.1.16 — Defect Fix Report (radar removal · 1-min history · version)

As-of: 2026-10-13. Scope: the three reported 0.1.16 defects. No installer was built, OpenD was
not restarted, no credentials were touched, nothing outside paper-only behaviour changed, and
nothing was committed.

Everything below is either (a) reproduced from source and covered by a test, or (b) explicitly
marked as **needing the live app**. No defect is claimed fixed without a reproducing test.

---

## BUG 1 — NVDA removal from Radar failed with "SYMBOL NOT FOUND" — FIXED

### Root cause (proven)
A radar row is visible when `TickerUniverseStore.monitored` **or** any of the symbol's key
levels is MONITORED (`RadarPanel.tsx` `effectiveSymbols`). The trash handler called only
`universe.removeTicker(symbol)`:

- An ARMED-ONLY symbol (a chart-created level never `+ ADD`ed) has **no universe entry**, so
  `removeTicker` returned `NOT_FOUND` → rendered as **"SYMBOL NOT FOUND"**.
- Either way, a still-monitoring level kept the symbol in the effective row set, so **the row
  never disappeared** — exactly the reported NVDA behaviour.

### Fix
New pure, unit-tested `applyRadarRemove(universe, radar, keyLevels, symbol)`
(`src/components/panels/RadarPanel.tsx`), called by the trash handler:
1. **End monitoring** — disarm every level of the symbol (the only supported way to stop
   monitoring under the store invariant `monitoring => armed`). Levels are **never deleted**;
   the trader's drawn price survives and can be re-armed.
2. **Drop today's radar membership** — `radar.remove(symbol)`; its `NOT_FOUND` is expected and
   ignored for armed-only rows.
3. **Untrack only when a universe entry exists** — no bogus `NOT_FOUND`.

Only a genuine failure surfaces an error.

### Regression coverage
`src/components/panels/__tests__/RadarPanel.test.ts` — new block
`RADAR removal drops the row (tracked ∪ monitored)`, 6 tests:
armed-only removal (no error, row gone, level kept+disarmed); tracked+armed removal; tracked-only
(the pre-existing path); all-of-symbol's-levels disarmed with another symbol untouched; re-ADD
allowed afterwards; idempotent/no-op removal and blank-symbol rejection.

---

## BUG 2 — 1-minute historical chart loading unreliable
Root cause per the recorded 2026-10-01 RTH evidence
(`MARKET_DATA_INTEGRITY_AUDIT.md`): the QA boundary log was emitted into a Tauri
`debug_log` IPC round-trip backed by an **unbuffered Rust `eprintln!`** holding the global
stderr lock. The resulting backpressure starved the WebView event loop enough that the
historical fast-paint race overshot its hard `2 × fastPatienceMs` cap
(`settleMs` 22,351 / 23,141 / 59,985 ms), settled **0 of N** probes, and **discarded history the
backend had genuinely fetched in 2.7–6.3 s** — leaving the 1-minute chart empty.

### Fix (sink-level, matching the module's own design note)
`src/market-data/rtLog.ts` — `emit()` now gates the **Tauri forwarding half** on the Advanced
Diagnostics toggle (`liveDiagnosticsEnabled()`), the app's documented "I am collecting
evidence" switch:
- **Normal sessions** (diagnostics OFF) pay **no IPC / no stderr-lock round-trip**, so the
  backpressure source on hot render/effect paths is removed by default.
- **QA runs** (diagnostics ON) still capture the full backend trail.
- The `console.log` trail stays **unconditional** — it costs no IPC and is what the
  log-asserting suites and the audit read.

This supersedes nothing already in the file: the existing per-tag coalescing (budget 40/window
for render-path tags, low-frequency evidence tags never throttled, every dropped line accounted
for by an `rtLog-window` line) is retained. Only the expensive backend sink became opt-in.

### Regression coverage
New `src/market-data/__tests__/rtLog.test.ts` (4 tests): console trail always emitted; **no
backend forward while diagnostics OFF**; forward once ON; low-frequency tags never throttled;
render-path coalescing accounts for every dropped line (`emitted`/`coalesced`/`last`).

### Still requires a live session
The 1-minute load is also bounded by OpenD/provider latency and by the seed retry/staleness
recovery windows (initial seed timeout 15 s, 2 retries 8 s apart, then supplier-change or 300 s
ownership-staleness re-seeds). Those paths were **read and traced, not changed** — no defect was
proven there, and the user's instruction is to fix only proven defects. The `Copy Report`
(now carrying diagnostics) is the correct next-evidence channel at a market open.

---

## BUG 3 — Settings showed version 0.1.2
**Not a source defect.** Verified every version source resolves to **0.1.16**:
`package.json` `"version"`, `src-tauri/tauri.conf.json` `version`, `src-tauri/Cargo.toml`
`version = "0.1.16"`; a word-boundary search finds **no `0.1.2` literal anywhere** in
`src`/`src-tauri`. `resolveAppVersion()` returns the Tauri `getVersion()` in the packaged app
and falls back to the Vite-injected `__APP_VERSION__`. The reading therefore indicates a
**stale/old executable** (or a misread), not a build defect.

### Diagnostic added (only where necessary)
`SettingsPanel` → **COPY REPORT** now includes, alongside `version`:
- `buildVersion` — the constant baked into the running bundle (`buildAppVersion()`), and
- `runtime` — `"tauri"` vs `"browser"`.

If `version` ≠ `buildVersion`, the installed executable is stale; if they match at 0.1.16, the
label is correct.

---

## Verification run (this session)

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `npx tsc --noEmit` | **pass** (exit 0) |
| Unit tests | `npx vitest run` | **2091 passed, 0 failed**, 3 skipped |
| Affected suites | RadarPanel / SettingsPanel / rtLog / SessionIneligibilityD18 / appVersion | **104 passed** |
| Frontend build | `npm run build` (`tsc && vite build`) | **pass** (exit 0) |
| Rust | `cargo check --manifest-path src-tauri/Cargo.toml` | **pass** (exit 0, warnings only) |

The only non-passing entries in `vitest run` are 5 `interaction-test/*.mock.test.mjs`
**browser/Playwright** files that vitest mis-collects (untracked, reference neither `rtLog` nor
diagnostics, need a browser + Vite dev server); they are pre-existing and unrelated to these
changes.

## Files changed
- `src/components/panels/RadarPanel.tsx` — `applyRadarRemove` + trash handler.
- `src/components/panels/__tests__/RadarPanel.test.ts` — removal regression tests.
- `src/market-data/rtLog.ts` — opt-in Tauri sink gate (console trail unchanged).
- `src/market-data/__tests__/rtLog.test.ts` — **new**.
- `src/components/workspace/SettingsPanel.tsx` — `buildVersion` + `runtime` in Copy Report.

## Not done (out of scope / no proof)
- No installer built; no OpenD restart; no credentials touched; nothing committed/pushed.
- No change to provider routing, seed retry cadence, or ownership staleness windows.
- Live acceptance (five level drags + a market-open Copy Report on a fixed 0.1.16 build)
  remains user-run.
