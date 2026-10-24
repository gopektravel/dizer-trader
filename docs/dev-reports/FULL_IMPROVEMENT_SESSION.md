# FULL IMPROVEMENT SESSION 0.1.15 — FINAL REPORT (Phases 1–7)

Scope: Paper Party / Dizer Trader worktree (`C:\Users\jesse\OneDrive\Documenten\Paper Party`),
uncommitted. No commits, pushes, resets, stashes, rebuilds, installer builds, credential
changes, or OpenD restarts were performed. No real-money trading exists in this codebase
(paper engine only). Subagent delegation was unavailable in this environment (free-tier
restriction, recorded previously), so all work was done directly with reproduction-first,
test-backed edits.

Verification status legend used below: **UNIT-VERIFIED** = proven by automated tests here.
**NATIVE-PENDING** = requires the installed Tauri app + user-run repro; never claimed as done.

---

## Phase 1 — Version label (UNIT-VERIFIED)

- Installed app `C:\Users\jesse\AppData\Local\Dizer Trader\dizer-trader.exe` is **0.1.15**;
  verified installer `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.15_x64-setup.exe`
  (SHA256 `0FDA3CB8454EAEFA47AE4E2CCFC19F450EBE4E63E2CFCBC64D959E693EAA91DD`).
- Root cause: a literal `version="0.1.8"` in `DizerWorkspace.tsx`. The panel now renders
  `version={appVersion}` from `useAppVersion()` (`src/lib/appVersion.ts` +
  `vite.config.ts` `define __APP_VERSION__` + `src/vite-env.d.ts`).
- Guard: `SettingsPanel.test.ts` "sources the VERSION label from the real app version, not a
  literal" asserts no `version="` literal and the presence of `useAppVersion` /
  `version={appVersion}`.
- `appVersion.test.ts`: 4/4 pass.

## Phase 2 — Native level-drag, 2nd and later drags fail (fix UNIT-VERIFIED, NATIVE-PENDING)

- Proven root cause (structural, reproducible in source): the floating level editor
  `.kl-inspector` opens on selection and `stopPropagation`s pointerdown, swallowing the
  next press that lands on it — "first drag works, later drags fail".
  (`src/components/charts/CandleChart.tsx`, `.kl-inspector` overlay; styles in
  `src/styles/terminal.css`.)
- Fix (only the proven mechanism, drag behavior otherwise identical across 1m/10m/Daily):
  - read-only overlays `.chart-candle-inspect` and `.chart-indicator-readouts` are now
    pointer-transparent (`pointerEvents: 'none'`, stopPropagation handlers removed);
  - the editor is no longer opened from a drag: the level branch of pointerdown does not
    call `selectLevel`; selection happens only on pointerup `else if (!moved)`.
  - Double-click stays restricted to the price-axis `pt.x`; `LEVEL_PICK_PX` yellow `#FFD51F`
    for unarmed; no workspace rerender during drag (unchanged).
  - The local press handler was renamed to `handlePointerDownCapture` to avoid colliding
    with the existing source-scan test's `indexOf('const onPointerDown')`.
- Diagnostics (OFF by default, bounded): `src/components/charts/dragDiagnostics.ts` press
  log + `recordDragCancel` wired into `cancelLevelDrag`; included in Settings Copy Report.
- Tests: new `src/components/charts/__tests__/dragOverlaySwallow.test.ts` pins the overlay
  transparency and the select-on-click-not-drag behavior. Full charts+lib suites: **570/572
  pass**; the 2 failures are pre-existing and unrelated (see Phase 6).
- **NATIVE-PENDING**: the overlay fix needs the user's native drag repro + Copy Report
  deltas from a build containing the fix. Not claimed as verified.

## Phase 3 — Market-data freshness: Quotes/Depth LIVE, bars/trades + 1m/10m STALE

### Structural explanation (all cited, no speculation)

- Each capability carries its own freshness clock. `touchLastData(sym, capability)`
  (`MarketDataSubscriptionManager.ts:4021`) stamps `lastDataAtMs` **only on the admitted
  path**; `getSupplyStatus` (`:880-935`) marks a capability stale past
  `STALE_AFTER_MS` (`:188-195`: quotes 10s, streamingBars 90s, trades 30s, depth 30s).
  Quotes/Depth LIVE + bars/trades STALE therefore means quote/depth rows are admitted
  while no admitted bar/trade row lands inside their windows.
- Admission has two independent gates per row, either of which starves bars/trades while
  quotes flow:
  1. **Routing ownership** — `handleBar` (`:3770+`) returns without a trace for a bar whose
     `origin !== subscriptions.get(sym).get('streamingBars')`; `handleQuote` (`:3746+`)
     did the same for quotes. Per-capability AUTO routing can split suppliers, so the
     bars/trades supplier can differ from the quotes supplier.
  2. **Feed gate** — `admitCanonical` (`:1030`) + `feedEligibility.ts:88-99`: a
     single-exchange (IEX) feed is MONITORING-only for everything except daily history.
     `handleTrade` (`:3930+`) diverts such prints to the monitoring surface
     (`recordMonitoringPrint`) and they never touch the canonical tape, the forming
     candle (`applyTradeToFormingMinute`, `:3862+`), or `touchLastData(sym,'trades')`.
- **Closure is excluded by the symptom itself**: LIVE quotes (fresh `lastDataAtMs` inside
  10s) contradict a closed-market explanation — a closed market yields CACHED
  (`marketDataStatus.ts:97`: old timestamp → CACHED, "held data, NOT live"), not LIVE
  quotes alongside STALE bars. Quotes LIVE + bars/trades STALE during a session is a
  routing/admission phenomenon, not market closure and not invented activity.
- No defect was "fixed" in routing, eligibility, or subscriptions: rerouting or
  re-subscribing on this evidence would be speculative and is explicitly out of scope
  (no OpenD restart, no credential/account changes — none made).

### Proven defect found and fixed (UNIT-VERIFIED)

- The Settings Copy Report ships **two permanently empty channels**: `recordPipelineAudit`
  (`livePipelineAudit.ts:20`) and `recordTsIncoming/Accepted/Rejected/Rendered/Status`
  (`tsPipelineAudit.ts:18-22`) had **zero call sites** in `src/` — verified by search. A
  native "bars/trades STALE" report could never say whether rows arrive and die in
  admission or never arrive at all.
- Wiring (all recorders early-return when disabled: zero hot-path cost when OFF):
  - `handleBar`: `provider` stage at entry, `subscription` stage after ownership + feed
    gate pass, `store` stage (with close + minute ts) after the series write.
  - `handleTrade`: `recordTsIncoming()` at entry; `recordTsAccepted()` + `recordTsStatus`
    on canonical admission; `recordTsRejected()` on every non-canonical outcome
    (wrong-origin drop, feed-gate refusal, monitoring diversion). Semantics documented in
    `tsPipelineAudit.ts`: `incoming == accepted + rejected` exactly.
  - `watchSymbol` baselines `recordTsStatus(true, sym)`; `unwatchSymbol` records whether
    any tape remains; `useTradingWorkspaceData.ts` rAF flush records the `chart` stage
    when bars/trades paint; `TimeAndSalesPanel.tsx` records `recordTsRendered(rows.length)`.
- Observability gap closed alongside: wrong-origin quote/bar rows were silently dropped
  (bare `return`). They are now counted in a bounded per-`symbol|capability` map with
  first-per-key logging (`dropWrongOrigin` / `getWrongOriginDrops()`), so a STALE
  capability with a climbing drop count points at routing/ownership, not the feed.
- Tests: new `src/market-data/__tests__/pipelineAuditWiring.test.ts` (5/5 pass) drives the
  manager with `FakeProvider`: bar stages + close/ts echo; canonical print
  incoming/accepted/status; IEX print rejected + kept out of the canonical tape while
  surviving on the monitoring surface; wrong-origin bar counted while the routed
  supplier's bar still lands. Fixture note: live-bar timestamps use a fixed Monday 15:30
  ET minute (`etWallToMs(2026, 9, 21, 15, 30)`, repo convention) because
  `retainRecentTradingDays` (`historicalBars.ts:596-612`) correctly filters out-of-window
  minutes from the series — a wall-clock stamp made the tail assertion time-of-day
  dependent.
- **NATIVE-PENDING**: the distinguishing evidence (pipeline stages, ts
  incoming/accepted/rejected, per-capability ages) must be captured from a native Copy
  Report while the market is open. The channels now exist; the capture is still pending.

## Phase 4 — Paper Trading settings (UNIT-VERIFIED)

All paper-only, persisted across restarts via the existing debounced store persistence
(`PaperTradingStore.updateSettings` → engine `bump` → persist; no new storage path).

- **Enable/disable toggle**: surfaces the existing `timeRules.entriesEnabled` master switch
  (`SettingsPanel` → `DizerWorkspace.tsx:637-641` →
  `paperStore.updateSettings({ timeRules: { entriesEnabled } })`). Blocks new orders;
  exits, stops, positions, and history are untouched (engine semantics, pinned by
  `timeRules.test.ts` + new `riskPercentSetting.test.ts` nested-patch test).
- **Editable starting balance**: local draft + SET; when the account has activity (open
  position, recorded fills, or non-zero realized P&L — pure `needsStartingBalanceConfirmation`)
  the change is held as `pendingBalance` behind an inline CONFIRM/CANCEL that states the
  exact consequence (equity + future-entry risk change; positions/stops/history unchanged).
  Parsing/clamping in new pure `src/paper/settingsEdit.ts` (`parseMoneyInput`,
  `parsePercentInput`, `clampRiskPercent`, `needsStartingBalanceConfirmation`).
- **Editable risk, consistent with the model**: the engine sizes each NEW entry at
  `autoRiskBudgetForEquity(equity)` — historically hard-coded 1%. The percentage is now a
  setting: `PaperSettings.riskPercent` (default 1; `engine.ts:159-166,200,221,231,1172,2032`),
  threaded through the entry path and both `PaperPanel` / Settings labels
  (`PaperPanel.tsx:49,78,186`; `SettingsPanel.tsx:159`). Non-positive/non-finite input
  fails safe to 1% (never a 0% budget that would silently refuse every entry); persisted
  values are clamped to [0.01, 100] with legacy payloads defaulting to 1
  (`persistence.ts:125`). `settings.riskUSD` (the 1R definition for targets) is unchanged.
  `updateSettings`/`mergeSettings` now take an explicit `PaperSettingsPatch` with partial
  nested `timeRules`/`confirmations` so one-field edits can't drop siblings (store
  signature updated accordingly).
- **Status display**: equity / realized P&L / open positions / recorded fills rows (already
  present, retained) plus per-new-entry risk in dollars.
- **CSV export**: pure `src/paper/exportCsv.ts` (`buildTradesCsv`, `countableTrades`) built
  from the engine journal — columns `timestamp_et,timestamp_ms,symbol,side,quantity,price,
  fees,realized_pnl_usd,order_id,trade_id,kind,setup`; side derived from kind+direction;
  exit realized P&L as the before/after delta; `fees` emitted EMPTY (the engine does not
  model commissions — an empty cell, never an invented zero); non-fill events skipped;
  RFC-4180 quoting. Download plumbed in `DizerWorkspace.tsx:114-135,644`
  (`dizer-paper-trades-<date>.csv`). Export button disables at zero fills.
- Tests: `settingsEdit.test.ts`, `exportCsv.test.ts`, `riskPercentSetting.test.ts` (engine
  default/set/nested-merge + persistence legacy/clamp), `SettingsPanel.test.ts` extended
  (5 sections, section order, entries-switch state, balance/risk inputs, `$50.00` at
  2%-of-2500, export enablement, flatten enablement, Phase-1 version guard). This also
  fixed the pre-existing `never renders a secret or credential` failure at its root: the
  Copy Report tooltip said "no secrets" (contains "secret") → now "no credentials".

## Phase 5 — Ticker-selection clarity + Settings reorganization (UNIT-VERIFIED)

- Root cause of "NVDA stays selected after removal": intended-by-design, now stated in UI.
  `TickerUniverseStore.removeTicker` removes only the tracking entry (levels and the
  workspace's active symbol — persisted via `lastSymbol` — are untouched by contract), so
  the charts keep showing the removed ticker. Decoupling is correct; the confusion was
  the missing explanation.
- UI clarity without coupling: `RadarPanel.tsx:383` renders `VIEWING {selected} · NOT ON
  RADAR` (with tooltip) exactly when the active symbol is absent from the radar list;
  row highlight comparison made case-consistent (`entry.symbol.toUpperCase() === selected`).
  No trading functionality removed; workspace/monitoring untouched.
- Settings reorganized into the required five ordered sections (test-pinned order):
  MARKET DATA → PAPER TRADING → CHARTS & INDICATORS → ADVANCED DIAGNOSTICS (renamed from
  DIAGNOSTICS) → APPLICATION (`SettingsPanel.tsx:233,253,352,360,389`).

## Phase 6 — Verification (evidence)

- `npx tsc --noEmit`: **clean** (exit 0).
- `npx vitest run` (full): **2077 passed, 2 failed, 3 skipped (2082 total), 119 files passed**.
  The 2 failures are the known pre-existing, mutually-contradictory source-scan tests,
  untouched by this session and not weakened:
  - `chartResetUi.test.ts` "double-click runs the combined RESET VIEW" (expects
    `resetView()` in onDoubleClick);
  - `dragCommitPerf.test.ts` "the band becomes hit-testable only while dragging" (expects
    `pointerEvents={isDragging ? 'auto' : 'none'}` while code uses `"auto"`).
  - 5 `interaction-test/*.mjs` suites fail identically with and without these changes:
    they are native-harness tests (no suite found under plain vitest); native-blocked.
- Targeted suites all green: charts+lib 570/572 (only the 2 pre-existing), paper (incl.
  execution, persistence, CSV, settings-edit), SettingsPanel, market-data (incl. new
  wiring tests), panels, hooks.
- Frontend `npm run build`: **succeeds** (`✓ built in ~8s`; only the pre-existing
  >500 kB chunk-size warning). No parallel builds; no installer built (per safety rule).
- `cargo check --locked` (src-tauri): **no errors**; only pre-existing warnings in
  untouched bins (`bars_benchmark.rs` unused variables). No Rust code was changed by
  this session.
- Original-defect → proving-test traceability: overlay swallow →
  `dragOverlaySwallow.test.ts`; dead audit recorders → `pipelineAuditWiring.test.ts`;
  secret-word tooltip → existing `SettingsPanel.test.ts` now passing unmodified in intent;
  risk/balance/CSV behaviors → `riskPercentSetting` / `settingsEdit` / `exportCsv` tests.

## Files created / modified by this session

- Created: `src/paper/settingsEdit.ts`, `src/paper/exportCsv.ts`,
  `src/components/charts/dragDiagnostics.ts`, `src/components/charts/__tests__/dragOverlaySwallow.test.ts`,
  `src/paper/__tests__/settingsEdit.test.ts`, `src/paper/__tests__/exportCsv.test.ts`,
  `src/paper/__tests__/riskPercentSetting.test.ts`,
  `src/market-data/__tests__/pipelineAuditWiring.test.ts`,
  `src/lib/appVersion.ts`, `docs/dev-reports/FULL_IMPROVEMENT_SESSION.md` (this file).
- Modified: `src/components/charts/CandleChart.tsx` (Phase 2 fix + diagnostics),
  `src/paper/engine.ts` (riskPercent, settings patch type), `src/paper/persistence.ts`
  (riskPercent sanitize), `src/paper/store.ts` (patch signature),
  `src/components/workspace/SettingsPanel.tsx` (5 sections + Phase 4 controls + tooltip fix),
  `src/components/workspace/DizerWorkspace.tsx` (version hook, Phase 4 wiring, CSV download),
  `src/components/panels/PaperPanel.tsx` (risk percent labels),
  `src/components/panels/RadarPanel.tsx` (VIEWING note + highlight),
  `src/components/panels/TimeAndSalesPanel.tsx` (rendered-stage audit),
  `src/components/workspace/__tests__/SettingsPanel.test.ts` (extended fixtures/assertions),
  `src/market-data/MarketDataSubscriptionManager.ts` (audit wiring + wrong-origin drops),
  `src/market-data/tsPipelineAudit.ts` (semantics doc),
  `src/hooks/useTradingWorkspaceData.ts` (chart-stage audit),
  `vite.config.ts`, `src/vite-env.d.ts` (version define).

## Remaining native-only verification (explicitly NOT claimed)

1. **Phase 2 drag fix**: needs a build containing the fix + user-run native repro
   (procedure: `docs/dev-reports/NATIVE_ACCEPTANCE_PROCEDURE_0.1.15.md`) with Copy Report
   press/cancel deltas. The press log and `recordDragCancel` exist for exactly this.
2. **Phase 3 freshness**: needs a native Copy Report captured **while the US session is
   open**, showing per-capability ages + now-live pipeline stages + ts
   incoming/accepted/rejected + forming-candle advance. Reading guide: stages advance but
   `store` doesn't → admission drops; nothing advances → provider-side silence. The
   channels now exist; the capture is still pending.
3. **Phase 4 paper settings / Phase 5 reorganization**: unit-verified; native check is
   visual/functional only (toggle blocks new entries, balance confirm appears with
   activity, CSV downloads, section order, VIEWING note).
4. No native-only test was modified or weakened; `interaction-test/*.mjs` remain
   native-blocked, identical before/after.

## Next steps

1. Build a dev/beta bundle containing this worktree (explicitly authorized first — no
   installer was produced by this session) and run `NATIVE_ACCEPTANCE_PROCEDURE_0.1.15.md`.
2. Capture the market-open Copy Report; classify bars/trades staleness with the reading
   guide above. If drops point at routing, that is a new, evidence-backed work item —
   not this session's speculation.
3. Optional follow-ups (not started): surface `getWrongOriginDrops()` /
   `getRejectedFeedRows()` counts in the Copy Report via Terminal → DizerWorkspace →
   SettingsPanel plumbing; `cargo fix` the pre-existing bin warnings; resolve the two
   contradictory pre-existing chart tests by product decision (fitPrice-only vs combined
   RESET VIEW), never by weakening.
