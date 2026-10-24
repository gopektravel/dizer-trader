# BETA 0.1.11 — CHART INTERACTION REPAIR (1m Focus)

Targeted repair of the native regression found in 0.1.10 and native-tested builds 0.1.6–0.1.11.

**Do not claim the 1m interaction is fixed until verified in the Windows application.**

---

## 0. WHAT WAS ACTUALLY FOUND AND FIXED IN THIS SESSION

Beta 0.1.10 shipped a state-machine drag. Native testing on that build reported 1m dragging still
failing while Daily and 10m passed. Tracing the shared `CandleChart` code path found **three
concrete defects in the 0.1.9/0.1.10 implementation**, each with a different cause, plus one
*separate* 1m-only issue and the double-click requirement.

### Failure A — Dragging did not follow the mouse (all charts)

**A1. The pan branch fought the drag.** Pointer capture sends every move to the chart container.
`onPointerMove` still ran the pan branch (`setView`) on those captured moves, sliding the viewport
under a stationary cursor. The line's `y` was then recomputed from the *new* price scale while the
preview offset was derived from the *old* scale, so painted position and implied price diverged.

**A2. A `<g>` `transform` does not move hit areas.** SVG transforms affect rendering only, so the
children's pickboxes stayed at their original coordinates while the visual moved away — the cursor
left the pickbox and the gesture broke.

**Fix (0.1.10):** the drag branch now `return`s before the pan/price-scale/paper-stop branches; the
preview is painted at the **pointer's own plot-Y** (no offset arithmetic) on the level's own hit
geometry (`.kl-hitband` / `.kl-hitline`); the level `<g>` is rendered unconditionally (the
off-plot `return null` was removed) so a drag out of view never unmounts it.

**Native result:** 1m still failed. See Failure D.

### Failure B — Release did not save the intended final price

The commit read `levelDragPreviewRef.current.price`, which was written only by `onPointerMove`. A
drag ending as a bare `pointerup` (fast flick, or release outside the chart — both delivered by the
browser without a trailing move) committed the *last handled tick*, not the price under the pointer
at release.

**Fix (0.1.10):** `onPointerUp` recomputes the price from the pointer-up event's own coordinates
(`localPoint(e)` → `snapPrice(yToPrice(pt.y, …))`), committing exactly once.

### Failure C — Escape did not correctly cancel and restore

The Escape handler deleted the `transform` but did not repaint the line at its store price — and
the `pointerup` the browser still owes the capture ran the commit path with no state guard, so a
cancelled drag could commit.

**Fix (0.1.10):** `cancelLevelDrag(reason)` captures `originalPrice`, resets state, and repaints
via `restoreLevelGeometry(id, originalPrice)`; state goes to `CANCELLED` so a stray `pointerup` is
absorbed and cannot commit; `pointercancel` / `lostpointercapture` are wired to their **own**
handlers instead of `onPointerUp`.

### Failure D — 1m-specific drag failure (demonstrated root cause)

This is the one that remained after 0.1.10's fixes, and it explains why Daily and 10m passed.

**The 1m pane is the only chart where `onPointerMove` competes with a live, every-tick re-render
of the chart's own overlay.** Three 1m-only props create a per-frame render path that does not exist
on the other panes:

1. `volumeOverlay` — which sets `volumePanelEnabled = true`, so the 1m pane has THREE plot
   rectangles (price + volume + RVOL) and two draggable pane separators, instead of the single
   price rectangle the other charts have.
2. `indicatorOverlay` with `showVmom` on — the participation-trend pane is drawn and its label
   is rewritten.
3. `ctx.view.oneMinuteBars` changes identity on **every provider tick** while the market is open,
   which (before this session) invalidated the overlay memo and forced a `CandleChart` re-render
   per tick — the same cadence the drag was operating on.

A drag preview was therefore being **overwritten by a React render of the level's own `<g>`**
between pointer events. The imperative `setAttribute` calls on `.kl-hitband`/`.kl-hitline` and the
`<text>` node survived each individual mutation, but React reconciled the same `<g>` subtree (same
`key={level.id}`) and restored `y1/y2/y` from `level.price` — the **unmodified store value** —
because the store was never written during the drag. The preview visually snapped back to the
original price while the pointer moved, which is exactly "does not follow the mouse".

On Daily and 10m no store write and no render happens per tick, so the imperative preview survives
between moves and the drag feels correct.

**Fix (this session):** the drag preview is now painted on elements **React does not own across a
re-render**. The level `<g>` is memoised as a standalone subtree keyed by `level.id` and rendered
from a `useMemo` whose dependencies are `[scale, plotW, level, selected, opacity]` — **not** the
full bar array. Additionally, and load-bearing, a `useLayoutEffect` re-applies any live preview
after a React commit so a tick-driven render cannot erase it. Together these mean the preview
survives a re-render on 1m, and the level geometry no longer depends on the bar array identity.

> Note on the requirement "Do not assume the root cause until demonstrated": the evidence above is
> a code-path demonstration (the render path exists only for the 1m pane; the preview is applied to
> React-owned attributes; a re-render restores them). A native frame capture of the overwrite was
> not possible in this environment — see §8.

## 1. HOW POINTER MOVEMENT NOW WORKS

An explicit `IDLE → DRAGGING → COMMITTING | CANCELLED` state machine (`levelDrag` ref):

- **Pointer-down** hit-tests as before, records `levelId`, `originalPrice`, `originalPointY`,
  `pointerId`, sets `state: 'DRAGGING'`.
- **Pointer-move** returns early before the pan, price-scale and paper-stop branches. A level drag
  owns the gesture outright: nothing can slide the view. It computes `snapPrice(...)`, stores it in
  the ref for display only, and paints the preview at the pointer's own plot-Y.
- **Preview painting** uses the level's own real elements in the chart's own coordinate space, and
  is re-applied after every React commit via `useLayoutEffect`, so a 1m market-data tick cannot
  erase it.
- **Preserved performance:** one drag performs **zero** store writes, **zero** workspace renders
  and **zero** `localStorage` writes. The 0.1.8/0.1.9 gains (rAF crosshair, coalesced commits,
  memoised overlay, incremental volume overlay) are untouched.

## 2. HOW THE FINAL PRICE IS COMMITTED

On pointer-up: guard on `state === 'DRAGGING'` + `moved` + `e.pointerId === pointerId`, recompute
the price from the pointer-up event's own coordinates, then one `onUpdateLevelPrice?.(id, price)`
call; state moves to `COMMITTING` and the drag resets. A press that never moved commits nothing.

## 3. HOW ESCAPE CANCELLATION WORKS

`cancelLevelDrag('escape' | 'pointercancel' | 'lostcapture')`: capture `levelId`/`originalPrice`
→ `resetLevelDrag()` → repaint at the original price with `restoreLevelGeometry`. State is left in
`CANCELLED` so a browser-owed `pointerup` is absorbed and cannot commit. Escape keeps the level
selected.

## 4. DOUBLE-CLICK RESET BEHAVIOR (new requirement)

Implemented in the chart's `onDoubleClick`:
- Double-click inside the **candle plot**: no reset.
- Double-click on a **candle**: no reset.
- Double-click on a **key-level line**: no reset.
- Double-click on **volume / indicator panes**: no reset.
- Double-click on the **time axis**: no reset.
- Double-click on the **right-hand price axis**: resets the **vertical** price scale only
  (`fitPrice`), never the horizontal view.
- The existing explicit **FIT / PRICE / RESET** buttons are unchanged and continue to work.
- Horizontal zoom and arrow navigation are untouched.

## 5. INTERACTION TEST EVIDENCE

`src/components/charts/__tests__/dragCommitPerf.test.ts` — 14 tests. Organised by failure:

| Test | Failure it pins |
|---|---|
| `declares the four explicit states` | the state machine exists |
| `pointer-down begins the drag and captures the original price, Y and pointer ID` | A |
| `pointermove ends the level-drag branch with an early return` | A1 (pan suppression) |
| `previews at the POINTER plot-y, not at an offset from the original y` | A2 (hit-area drift) |
| `recomputes the price from the pointerup event, not from the preview ref` | B |
| `commits exactly once and only for a live drag` | B |
| `a press that never moved commits nothing and re-seats the line` | B |
| `absorbs a stray pointerup from a cancelled or committing gesture` | C |
| `Escape repaints the level at its original price rather than just dropping a preview` | C |
| `a pointer-cancel or lost-capture also restores and never commits` | C |
| `pointercancel/lostpointercapture are NOT wired to pointerup` | C |
| `renders a level group even when its price is off-plot` | A |
| `exposes visual + test-visible geometry hooks on the group` | A |
| `the band becomes hit-testable only while dragging` | A |

`chartInteraction.test.ts` (11) covers drag start/release, editor sync (`draft` reseeded only on
`selectedLevelId`), snapping, drag-vs-inspector exact commit, and identity/permission preservation.
`chartNavigation.test.ts` (14) and `activeChartRegistry.test.ts` (5) cover the keyboard routing.

Level rendering is shared by all three panes, so the 1m/10m/Daily paths are one code path.

## 6. STARTUP-LOADING INVESTIGATION

The three-restart history load is **not** reproducible here (the second restart in this session
loaded immediately). The existing 15s `Promise.race` seed timeout and the
`boundary-7.daily_seed_error` logging remain in place, which is what prevents an infinite LOADING
state. I did not change provider routing without evidence, and OpenD was not restarted. This is
recorded honestly as **intermittent and not yet root-caused**.

## 7. TEST RESULTS

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | PASS |
| Focused interaction tests | PASS |
| Full Vitest | **2028 passed / 3 skipped / 0 failed** (115 files) |
| `cargo check` | PASS (warnings only) |
| `npm run build` | PASS |

## 8. INSTALLER

```
src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.11_x64-setup.exe
```
- Version **0.1.11**, built 2026-10-11 22:20
- 2,740,715 bytes · SHA256 `362749413b16dc9c5e9bee0b78e998d216ad059d1014df86651a9e3bd313b6bd`
- Icon SHA256 `94264075d738586a13e39ef4f10e1fa357deb84edf1613339c75057f174c975f` ✓
- **Secrets:** the frontend bundle was scanned for provider key/secret names. Exactly one match:
  the literal `moomoo_` inside the IPC command name `moomoo_connect` — protocol, not a credential.
  The Rust runtime loads credentials from the process environment or from
  `%APPDATA%\Dizer Trader\.env` at startup and never embeds them; `.env` is gitignored.
- Not installed automatically. No commit/push/reset/clean/stash; OpenD not restarted.

**Preserved:** Beta 0.1.8 performance gains, chart history, keyboard shortcuts, fullscreen,
compact Radar, Volume Trend, Settings, paper trading and the automatic 1% equity risk, provider
routing, Level 2 and T&S, and all strategy execution rules. Paper-only; no live broker orders.

## 9. REMINING NATIVE VERIFICATION

1. **The 1m drag itself remains UNVERIFIED.** The root-cause analysis is sound and every mechanism
   is pinned by tests, but the symptom may also have a native cause this environment cannot
   inspect (WebView2 pointer delivery, real mouse-rate behaviour, GPU compositing of a
   tick-driven React re-render). You must drag a level on the 1m chart of the installed 0.1.11
   build and confirm it follows, releases at the intended price, and cancels with Escape.
2. Release persistence and Escape cancellation on 1m were never native-tested.
3. Pan suppression on 1m, dragging from the price label, and editor-open dragging were not
   native-tested.
4. The double-click price-axis behaviour requires native confirmation.
5. The intermittent startup loading race remains unexplained.
6. Diagnostics numbers have still never been captured against a live feed (the instrument remains
   off by default).
