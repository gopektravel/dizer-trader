# DIZER TRADER — Beta 0.1.4 Development Reports

Overnight engineering orchestrator. Stages run sequentially per the mission brief.
Each stage has its own file; this index links them.

- `STAGE_1_fullscreen_daily_editor.md` — implemented, focused + full suite green
- (Stage 2+) pending

Baseline: Beta 0.1.3 worktree (shared, ~242 uncommitted paths). No reset/revert/stash/clean,
no commit/push, no installer build during stages.

Safety note: an unrelated `vercel --prod` process was observed running in the shared tree and
was left untouched. Only this task's stale background vitest process was stopped.

---

# STAGE 1 — Fullscreen, daily history, single key-level editor

## FILES CHANGED
**Fullscreen (A)**
- `src-tauri/capabilities/default.json` — added `core:window:allow-set-fullscreen` (other permissions preserved)
- `src/platform/fullscreen.ts` — controller returns `{ isFullscreen, toggleFullscreen }`; pure `fullscreenApplyOutcome` + `fullscreenStateFromWindow`; failures logged via `rtLog` (no silent swallow); rejected calls never flip the indicator
- `src/platform/__tests__/fullscreen.test.ts` — capability, success/rejection, state-sync, toolbar assertions
- `src/components/workspace/DizerWorkspace.tsx` — toolbar FULLSCREEN toggle beside RESET LAYOUT; shares the controller with F11
- `src/styles/terminal.css` — `.ws-fullscreen-toggle` styling

**Daily history (B)**
- `src/market-data/MarketDataSubscriptionManager.ts` — daily fetch resolved independently of the 1m winner
- `src/market-data/dailyCurrentDayCandle.ts` — never render a lone derived candle as a daily chart
- `src/market-data/__tests__/DailyCurrentDayCandle.test.ts` — independent fetch + lone-candle + truthful-state tests

**Single editor (C)**
- `src/components/charts/levelEditorOwnership.ts` — NEW pure ownership rule
- `src/components/charts/__tests__/levelEditorOwnership.test.ts` — NEW
- `src/components/charts/CandleChart.tsx` — controlled selection (no local state); editor gated by ownership
- `src/components/charts/TfChartPane.tsx` — forwards selection props
- `src/components/workspace/dockview/WorkspacePanelContext.tsx` — `selectedLevelId`/`selectedLevelOwner`/`onSelectLevel`
- `src/components/workspace/dockview/panels.tsx` — passes selection through `levelProps`
- `src/components/workspace/DizerWorkspace.tsx` — workspace selection state; clears on symbol change
- `src/components/workspace/__tests__/emptyWorkspace.test.tsx` — single-editor wiring assertions

## ROOT CAUSES
1. **F11 fullscreen (confirmed).** `setFullscreen` requires `core:window:allow-set-fullscreen`.
   `core:window:default` (pulled in by `core:default`) grants only READ window queries
   (`desktop-schema.json:1422-1425`). The call was ACL-denied and **silently caught**, so F11
   did nothing and no error was visible. Tauri v2.11.5 / CLI 2.11.4.
2. **Daily ≈1 candle (confirmed code path).** The daily history fetch was gated on
   `effectiveSupplier` (the 1m history winner). With it null, `dailySeedNeedsFetch(null)`
   returns false and the daily series is never requested; in premarket
   `applyCurrentDayDisplayCandle` replaced all same-day bars with the derived candle, so an
   empty `dailyBySymbol` rendered exactly one candle.
3. **Multiple key-level editors (confirmed).** `selectedLevelId` was per-`CandleChart`
   `useState`; three instances → up to three editors for one level.

## IMPLEMENTATION
**A. Fullscreen**
- Declared the minimum window permission; base `core:default` + `opener:default` preserved.
- One shared controller: `useFullscreenHotkeys()` returns `toggleFullscreen`; F11, Escape and
  the toolbar button all call the same `apply()`.
- Success/rejection are a pure value: `fullscreenApplyOutcome(requested, error)` → `{ next,
  error }`. `next === null` on any rejection → the displayed state is NOT changed (no false
  fullscreen indicator) and the error is logged (`boundary-fullscreen.error`).
- State sync: reads `isFullscreen()` on mount and on `onResized` via `fullscreenStateFromWindow`.
- Maximized vs normal: only `setFullscreen` is called; the OS restores the prior window state
  on exit. No maximize/unmaximize is issued, so the user's maximized state is untouched.
- Dockview resizes automatically (its own ResizeObserver); no manual resize code.

**B. Daily history**
- Daily is resolved with `resolveCapabilityProvider('historicalBars', symbol, 'D')` when the
  1m winner is unresolved — the same daily-capability resolution `getDaySnapshot` uses. Daily
  is primary-eligible even on a single-exchange (IEX) feed, so it must not depend on the
  intraday winner. When the winner exists, behaviour is unchanged (no extra request).
- Alpaca's daily role is preserved (routing untouched); Alpaca requests a **365-day / 365-bar**
  daily window (`src-tauri/src/alpaca/commands.rs:202-207`) — a genuine multi-month series.
- Completed bars are merged by timestamp (one bar per ET date); the current-day derived candle
  is provisional (`intradayDerived: true`) and replaces only the matching current-day slot.
- **Truthful state:** if the composition leaves no completed history behind the derived candle
  (provider returned nothing, or only today), the series is `[]` — the pane shows its honest
  loading/unavailable state instead of a fake one-candle chart. Nothing is fabricated.
- Last-known-good: an empty refresh never replaces a stored series (existing `if (length>0)`
  guard, covered by `DailyRefreshPolicy.test.ts`).

**C. Single key-level editor**
- Selection is workspace-level: one `selectedLevelId` (shared → the line highlights on all
  charts) plus `selectedLevelOwner`. A chart renders the editor only when
  `chartOwnsLevelEditor(...)` (pure, tested) is true.
- `CandleChart` is fully controlled; no local selection state. Level click, Shift+click create
  and H-LINE create all report through `onSelectLevel(id, chartOwner)`.
- Deletion clears selection; symbol change clears selection; selecting on another chart moves
  the editor. Strategy permission / ARM changes go through the shared store (unchanged).

## TESTS
- `fullscreen.test.ts` — capability file, success, rejection (no false indicator), state sync, toolbar placement — PASS
- `levelEditorOwnership.test.ts` — exactly one owner across three charts, null-id, unknown owner — PASS
- `DailyCurrentDayCandle.test.ts` — independent fetch (fails without the fix), lone-candle guards, premarket/RTH/postmarket, truthful failure state — PASS
- `DailyRefreshPolicy.test.ts` — one-day refresh, empty, reconnect, last-known-good, duplicate dates — PASS (unchanged)
- `emptyWorkspace.test.tsx` — single-editor wiring assertions — PASS
- Focused acceptance (layout/panels/workspace/charts/paper/universe): 51 files, 1306 tests — PASS
- **Full suite (serial): 1790 passed, 3 skipped (1793).** No failures.

## ACCEPTANCE (Stage 1 scope)
- Empty-workspace ticker entry — PASS (emptyWorkspace + symbolEntryKeys)
- Ctrl+K entry — PASS
- Radar layout (no horizontal scroll, responsive collapse) — PASS
- All three charts remain visible / permanent — PASS
- Paper trading unchanged — PASS (`src/paper/**` untouched; paper tests pass)
- TypeScript — clean (`tsc --noEmit` exit 0)

## KNOWN LIMITATIONS
- **Native fullscreen is NOT verified here** — no Windows/WebView2 run available. The ACL fix
  is proven by the generated schema + a static test; the toolbar toggle is the reliable path
  and requires a real Windows test.
- Stale async daily responses rely on the existing generation guard (not separately
  unit-tested); symbol-switch clearing is covered.
- Editor ownership keys off the chart's timeframe label; the three permanent charts use stable
  labels.

## CONCURRENT WORKTREE STATUS
- 242+ uncommitted paths remain; only task-owned files were touched. The
  `MarketDataSubscriptionManager.ts` edit is additive and localized to the daily-fetch supplier
  resolution. An unrelated `vercel --prod` process was observed and left untouched.
- No secrets, no live broker actions, no OpenD restart, no provider config change.

## NEXT STAGE
Stage 2 — Time & Sales neutral presentation, significant prints, burst detection.
Proceed only because the full suite and all Stage 1 acceptance checks pass.
