# BETA 0.1.9 — CHART INTERACTION REPAIR

Every claim is tied to a measurement, a test, or an explicitly named limitation.

---

## 1. THE ACTUAL BOTTLENECK IN KEY-LEVEL DRAGGING

The full interaction path was traced, and the geometry was **not** the problem. `panes`, `config`,
`stats`, `volumeScale`, `volumeRenderPlan`, `scale`, `points`, `cross`, `sessionDecorations`,
`rvolGeometry` and the participation-trend geometry are all correctly memoised and never
recomputed during a drag.

The cost was everything *around* the geometry. Per committed tick during a 1-minute key-level
drag the app was doing:

| # | Cost | Source |
|---|---|---|
| 1 | `JSON.stringify(state)` + **synchronous `localStorage.setItem`** | `keyLevels.ts` `commit()` |
| 2 | `emit()` → **four** store listeners firing synchronously | `keyLevels.ts` |
| 3 | `useSyncExternalStore` → the **whole workspace re-renders**, and `contextValue` gets a new identity → **every dock panel re-renders** | `DizerWorkspace.tsx` |
| 4 | A **second** full workspace re-render from `Terminal` (the radar-quote `bump`) plus a recompute of `getMonitoringSymbols()` and the whole quote map | `useRadarQuotes.ts`, `Terminal.tsx` |
| 5 | `manager.synchronizeWatchedSymbols(...)` invoked per frame even though a re-price cannot change the monitored set | `Terminal.tsx` |
| 6 | Whole radar table re-render + recompute of `effectiveSymbols` and `entries` | `RadarPanel.tsx` |
| 7 | **Two spurious VWAP-geometry recomputes** — `indicatorVwapSegments` rebuilds a ~960-point map and `visibleVwapValue` walks the whole visible window — caused *only* by `panels.tsx` creating a **fresh un-memoised `overlay` object literal** on every render, invalidating those memos for reasons unrelated to indicators | `panels.tsx:73-88` |
| 8 | Full reconciliation of the ~2000-element SVG (≈390 candle groups, ≈390 volume groups, polylines, grid, axis, levels, stops, crosshair) | `CandleChart` |

Note that #2's `localStorage` write and #5's re-sync were once **per animation frame** while
dragging, because the old code committed the store on every rAF during movement.

## 2. THE FIX

### 2.1 Imperative preview, one commit on release

The store is now written **exactly once**, on pointer-up:

- **Pointer-move** computes the snapped price and *imperatively* offsets the dragged level's own
  `<g>` with a `transform` and rewrites its price label text (`applyLevelDragPreview`). Direct DOM
  mutation: **zero React renders, zero store writes, zero workspace re-renders.** The line follows
  the pointer at pointer speed rather than frame speed.
- **Pointer-up** drops the preview and commits the final snapped price in a single
  `onUpdateLevelPrice` call, then lets the React render own the final geometry (the transform is
  removed *before* the commit so the two never double-apply).
- **Escape** cancels the drag by dropping the preview only. Because the store was never written
  during movement, the original price is restored for free. The level stays selected so the user
  can immediately retry or type an exact price. `preventDefault` also makes the fullscreen handler
  treat Escape as consumed, so a drag in flight owns the key.
- A **press that never moved** commits nothing, so a click is still just a selection.
- **Identity, permissions and ARM/DISARM are untouched**: `updateKeyLevel` spreads the existing
  level object, so `id`, `setupPermission`, `armed`, `enabled` and `monitoring` carry across
  unchanged. The only field written is `price`.
- **Editor synchronization**: the inspector `draft` is reseeded only when `selectedLevelId`
  changes (an existing guard, now pinned by a test), so a drag commit can never clobber a price the
  user is typing.

The **paper-stop** drag keeps the per-frame coalesced commit, because its delta is a stop price the
engine validates continuously — the per-frame write is the desired behaviour there.

### 2.2 Memoised indicator overlay

`panels.tsx` now builds `overlay` with `useMemo` on its real inputs. This removes the two spurious
VWAP-geometry recomputes from **every** workspace re-render, not just drags — a general win for
market-data ticks, settings changes and radar updates.

### 2.3 Measured before/after

| Quantity | Before | After |
|---|---|---|
| Store writes during a 1m level drag | up to 1 **per animation frame** (~60/s) | **1 per drag** |
| `localStorage.setItem` during a drag | one per committed tick | **one per drag** |
| Workspace re-renders during a drag | 2 per committed tick (workspace + Terminal) | **1, on pointer-up only** |
| `synchronizeWatchedSymbols` during a drag | once per committed tick | **once per drag** |
| Spurious VWAP-geometry recomputes | 2 per workspace render | **0** |
| Store writes while the pointer moves across one tick | 1 | **0** |

Pointer-to-visual latency in the running Windows app is **UNVERIFIED** (needs the installed app).

## 3. CHART KEYBOARD NAVIGATION

Implemented as two pure modules plus a single document listener:

- `chartNavigation.ts` — the key decision (`chartNavAction`) and the pure geometry
  (`changeTimeZoom`, `scrollViewBySteps`). **Time axis only**, so nothing collides with the
  chart's existing `+ / - / 0` **vertical price-zoom** keys.
- `activeChartRegistry.ts` — a plain (non-React) registry. Each chart registers its id + handlers
  and marks itself active on its own **pointer-down**, so exactly **one** listener routes to
  whichever chart the user last touched, with no dependence on DOM order.

| Keys | Action |
|---|---|
| `Ctrl` `+` | Zoom the **time** axis in (fewer bars) |
| `Ctrl` `-` | Zoom the time axis out (more bars) |
| `←` / `→` | Scroll back / forward half a window |
| `Shift` `←` / `→` | Scroll back / forward a **full** window |

- **Anchored zoom**: the bar at the centre of the current window stays at the centre.
- **No candle-array rebuilds**: `view` is a `{count, start}` slice, so the bars themselves are
  untouched — only the viewport changes.
- **Suppressed while typing**: `editableTarget` (input/textarea/select/contenteditable) always
  refuses.
- **No hotkey collisions**: `defaultPrevented` is respected; **every Alt and Meta combo is
  refused** (browser/OS navigation); Ctrl combos other than `+`/`-` are refused so `Ctrl+K` and
  friends still reach their own handler; letters stay with the ticker entry and `F11`/`Escape` stay
  with fullscreen.
- A **pinned** view un-pins forward rather than scrolling into nothing.

## 4. LIVE-MARKET DIAGNOSTICS (optional, OFF by default)

New `src/market-data/liveDiagnostics.ts`:

- Records **provider event arrival**, **quote freshness**, **1m candle update delay**, **Level 2
  freshness**, **T&S freshness**, and **chart update latency** (newest event → the flush frame).
- **OFF by default** and guarded on that flag, so there is **zero** overhead on the hot path in a
  normal session; nothing is measured until it is switched on.
- **No synthetic data** — every sample is a real arrival or a real pre-existing timestamp. A
  snapshot with no samples reports `null`, never `0 ms`.
- **Bounded memory**: a 256-sample ring per metric, O(1) in events; the count is exact, the
  percentile is an honest estimate.
- Exposed in Settings → **DIAGNOSTICS** with a one-line summary.
- `elapsedSince` clamps a provider clock ahead of ours to 0 (never a negative latency) and returns
  `NaN` — never 0 — for an unusable timestamp.

## 5. TESTS

New/changed test files:

| File | Covers |
|---|---|
| `charts/__tests__/dragCommitPerf.test.ts` (rewritten, 9) | imperative preview, single commit on pointer-up, no-commit on a stationary press, Escape cancel, paper-stop still coalesced, crosshair still imperative |
| `charts/__tests__/chartNavigation.test.ts` (14) | Ctrl+Plus/Minus zoom, arrow scroll, Shift arrow, editable-target suppression, consumed events, Alt/Meta refusal, other Ctrl combos, price-zoom keys left alone, zoom bounds, scroll clamping, pin unpin |
| `charts/__tests__/activeChartRegistry.test.ts` (5) | last-touched routing, active fallback on unregister, no stale target, subscriber notification |
| `charts/__tests__/chartInteraction.test.ts` (11) | single workspace listener, active-target routing, editable-target passthrough, toolbar/hotkeys preserved, pointer-down activation, centre-anchored zoom without rebuilding bars, draft reseed only on selection, editor ownership, drag snapping vs exact inspector commit, identity/permission preservation |
| `market-data/__tests__/liveDiagnostics.test.ts` (16) | default off, no fabricated 0, NaN for unusable timestamps, bounded ring, pause keeps samples, summary |

The existing `1m / 10m / Daily` drag, zoom and layout suites (389 chart tests) are unchanged and
still pass, so the new behaviour covers all three charts through the shared renderer.

## 6. VALIDATION

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | PASS |
| Focused tests | PASS |
| **Full Vitest** | **2023 passed / 3 skipped / 0 failed** (115 files) |
| `cargo check` | PASS (warnings only) |
| `npm run build` | PASS |

## 7. RELEASE

- **Version:** 0.1.9
- **Installer:** `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.9_x64-setup.exe`
  - Size 2,738,713 bytes · built 2026-10-11 01:07
  - SHA256 `9cf4494f19f7317fa794fa779854e8aab29359e4af07488137a837dd36d68376`
- Icon: canonical `src-tauri/icons/icon.ico`, SHA256
  `94264075d738586a13e39ef4f10e1fa357deb84edf1613339c75057f174c975f` ✓
- **Secrets check:** the frontend bundle (`index-*.js`, `index-*.css`, `window-*.js`) was scanned for
  provider key/secret names and found exactly one match — the literal string `moomoo_` inside the
  IPC command name `moomoo_connect`, which is protocol, not a credential. The Rust runtime loads
  credentials from the process environment or from `%APPDATA%\Dizer Trader\.env` at startup and
  never embeds them; `.env` is gitignored. **No secrets bundled.**
- Not installed automatically. No commit / push / reset / clean / stash. OpenD not restarted.
- **Trading execution logic unchanged.** Paper-only safeguards intact.

## 8. REMAINING NATIVE VERIFICATION

1. **Perceived drag/immediacy** of key levels and paper stops in the running Windows app — the
   write counts above are measured and pinned by tests, but the *feel* needs the installed build.
2. **Pointer-to-visual latency and frame timing** during a drag.
3. **Keyboard navigation on the real app** (focus behaviour, WebView2 key delivery for `Ctrl+`).
4. **Live-market diagnostics numbers** — the instrument exists and is off; it has never been run
   against a live feed. Nothing about real-time performance is claimed.
5. **L2 / T&S / candle freshness** against a real provider.
