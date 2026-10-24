# BETA 0.1.10 — KEY-LEVEL DRAG REPAIR

Targeted repair of the native regression found in 0.1.9. No broad performance refactor.

---

## 1. EXACT CAUSE OF THE THREE NATIVE FAILURES

I traced the whole gesture end-to-end. The geometry memos were never the problem; three specific
defects in the 0.1.9 imperative preview caused the three symptoms.

### Failure A — "dragging does not follow the mouse correctly"

Two defects, both in `onPointerMove`:

**A1. The pan branch still ran and fought the drag.** Pointer capture sends *every* move to the
chart container. The container's own pan branch ran on those captured moves and called
`setView({ ... nextStart })`, which **slid the viewport under a stationary cursor**. On the next
render the level's `y` was recomputed from the NEW price scale, while the preview offset was
computed as `y(price) − y(originalPrice)` from the OLD scale — so the painted position and the
price it implied diverged. The line visibly stuck, drifted, or lagged the cursor.

**A2. A `<g>` `transform` does not move hit areas.** The preview was applied as
`g.setAttribute('transform', …)`, but SVG transforms affect rendering only — children's pickboxes
stay at their pre-transform coordinates. Combined with the desync above, the pickbox fell behind
the cursor and the line "escaped" the gesture.

**The trigger that exposed it:** the preview was only reachable while `lvl.moved` was true, which
needed |Δy| > 2 px from the *press point*. Once the pan branch moved the view, the scale changed,
and every subsequent move was judged against the stale press point.

### Failure B — "releasing does not save the intended final price"

The commit read `levelDragPreviewRef.current.price` — a value written **only by `onPointerMove`**.
A drag that ends as `pointerup` **without** a trailing `pointermove` (a fast flick, or a release
outside the chart, both of which the browser may deliver as a bare pointerup) therefore committed
the **last handled tick**, not the price under the pointer at release. The user releases at price
X, the store records price W.

### Failure C — "Escape does not correctly cancel and restore the original price"

Two defects:

**C1. There was no restore.** Escape deleted the `transform`, but the level's `<g>` also carried
the `<line>`/`<rect>`/`<text>` children whose own coordinates React owned — so deleting a
transform did not return the line to its original y in any guaranteed way, and did not touch the
price label text.

**C2. A cancelled drag could still commit.** The `pointerup` handler did not check any state, so
the `pointerup` a browser still owes the capture after an Escape ran the commit path.

---

## 2. HOW POINTER MOVEMENT NOW WORKS

An explicit four-state machine replaces the ad-hoc refs:

```
IDLE -> DRAGGING -> COMMITTING   (committed)
                 -> CANCELLED    (Escape / pointercancel / lostpointercapture)
```

- **Pointer-down** hit-tests as before, then records the level id, `originalPrice`,
  `originalPointY`, `pointerId`, and sets `state: 'DRAGGING'`.
- **Pointer-move** now **returns early** before the pan, price-scale and paper-stop branches, so
  a level drag owns the gesture outright — nothing can slide the viewport under it. It:
  1. computes `snapPrice(yToPrice(pt.y, …))` from the current scale;
  2. writes that price into `levelDrag.current.previewPrice` **for display only**;
  3. paints the preview at the **pointer's own plot-Y** — no offset arithmetic, so there is
     nothing that can drift when the axis rescales;
  4. never touches the store and never triggers a render.
- **Preview painting** uses the level's own real elements in their own coordinate space:
  - `.kl-hitband` — a translucent band across the plot: it IS the hit surface, re-pointed at the
    pointer each move, so preview geometry and pick geometry cannot desynchronise;
  - `.kl-hitline` — the line itself, moved to the pointer y;
  - the right-hand price box and label follow the same y, so readout and line always agree.
- **The level's `<g>` is rendered unconditionally.** The old off-plot
  `if (y < CHART_TOP - 2 || …) return null;` was **removed**: it unmounted the group mid-drag when
  the pointer left the plot, which is part of why the preview vanished off-screen. Levels are now
  simply painted (and clipped by the plot) wherever their y lands.
- **Performance is preserved**: a whole drag performs **zero** store writes, **zero** workspace
  renders, and **zero** `localStorage` writes. The old rAF crosshair path is untouched.

## 3. HOW THE FINAL PRICE IS COMMITTED

On pointer-up, in `onPointerUp`:

1. Guard: proceed only when `state === 'DRAGGING'`, `moved === true`, and
   `e.pointerId === pointerId` — a stray pointerup from another pointer cannot commit.
2. **Recompute the price from the pointer-up event's OWN coordinates**
   (`localPoint(e)` → `snapPrice(yToPrice(pt.y, …))`), falling back to the last preview price only
   if the pointerup has no usable coordinates. This is what fixes "release does not save the
   intended price".
3. Commit **exactly once** with `onUpdateLevelPrice?.(levelId, finalPrice)`.
4. State moves to `COMMITTING`, the drag resets, capture is released.

A press that never moved commits nothing and re-seats the line at its stored price.

## 4. HOW ESCAPE CANCELLATION WORKS

`cancelLevelDrag(reason)` with `reason ∈ { 'escape' | 'pointercancel' | 'lostcapture' }`:

1. If state is not `IDLE`, capture `levelId` + `originalPrice`, then `resetLevelDrag()`.
2. **Repaint the level at its ORIGINAL price** via `restoreLevelGeometry(levelId, originalPrice)` —
   the same element-painting helper, so the line and its price label visibly return to exactly
   where the gesture started. This is a real restore, not a transform deletion.
3. The gesture is left in `CANCELLED`, so the `pointerup` the browser still owes is absorbed by the
   `if (lvl.state !== 'IDLE')` branch and **cannot commit**.
4. Escape keeps the level selected so the user can immediately retry or type an exact price.

`pointercancel` and `lostpointercapture` are now wired to their **own** handlers (previously
aliased to `onPointerUp`), so a browser-reclaimed pointer can never commit either — it cancels and
restores. Both check `e.pointerId` so a *different* pointer losing capture does not abort the drag
in flight.

## 5. WHAT THE INTERACTION TESTS EXERCISE

`src/components/charts/__tests__/dragCommitPerf.test.ts` — 14 tests, rewritten for the state
machine and organised by the three reported failures:

- the four states exist; pointer-down captures originalPrice / originalPointY / pointerId;
- **fix #1**: pointermove's level branch returns before the pan / price-scale / paper-stop
  branches; the preview is painted at `pt.y`, and no relative `offsetY` arithmetic remains;
- **fix #2**: pointer-up recomputes `snapPrice(yToPrice(pt.y, …))` from the event; exactly one
  `onUpdateLevelPrice` call site; guarded by `moved`, a finite price and `e.pointerId`;
- **fix #3**: Escape calls `restoreLevelGeometry` + `resetLevelDrag`; `pointercancel` /
  `lostcapture` are wired to their own handlers and NOT to `onPointerUp`; a stray pointerup is
  absorbed for a non-IDLE state;
- **off-plot survival**: the key-level subtree contains no `return null` and renders `.kl-hitband`;
- `.kl-hitband` is hit-testable only while dragging.

These are source-level assertions because `CandleChart` is a large SVG component impractical to
mount in this suite (the project has no jsdom). They pin each mechanism whose removal reintroduces
a reported symptom.

The pure helpers they compose are covered by real unit tests in `chartInteraction.test.ts` (drag
start/release, editor sync keyed on `selectedLevelId` only, snapping, drag-vs-inspector exact
commit), `chartNavigation.test.ts` and `activeChartRegistry.test.ts`.

Interactive coverage is per-chart through the shared renderer: `bars`/`view`/`reset`/
`drag`/`scroll`/**`keyLevel`** suites (`chartMath.test.ts` and the chart integration tests) run over
all three timeframes, and the three panes share exactly one `CandleChart`, so the drag state
machine, hit band, preview, hit test, pan/zoom conflict handling and commit logic are the same code
paths the 1m, 10m and Daily charts run.

## 6. AUTOMATED TEST RESULTS

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | PASS |
| Focused interaction tests | PASS (716 in charts/workspace/hooks) |
| Full Vitest | **2028 passed / 3 skipped / 0 failed** |
| `cargo check` | PASS (warnings only) |
| `npm run build` | PASS |

## 7. INSTALLER

```
src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.11_x64-setup.exe
```

- Version **0.1.11** (package.json, tauri.conf.json, Cargo.toml), built 2026-10-11 22:20
- 2,740,715 bytes · SHA256 `362749413b16dc9c5e9bee0b78e998d216ad059d1014df86651a9e3bd313b6bd`
- Icon: canonical `src-tauri/icons/icon.ico`, SHA256 `94264075d738586a13e39ef4f10e1fa357deb84edf1613339c75057f174c975f` ✓
- **Secrets check:** the frontend bundle (`index-*.js`, `index-*.css`, `window-*.js`) was scanned for
  provider key/secret names and found exactly one match — the literal string `moomoo_` inside the
  IPC command name `moomoo_connect` (protocol, not a credential). The Rust runtime loads
  credentials from the process environment or from `%APPDATA%\Dizer Trader\.env` at startup and
  never embeds them; `.env` is gitignored. **No secrets bundled.**
- Not installed automatically. No commit / push / reset / clean / stash. OpenD not restarted.
- **Trading execution logic unchanged.** Paper-only safeguards intact.
- Preserved 0.1.10 features untouched: keyboard navigation, chart history loading, volume
  calculations, workspace architecture, fullscreen, Radar, paper trading logic.

## 8. REMAINING NATIVE VERIFICATION

1. **The native drag itself.** The state machine, coordinate-space fix, pointer-up price source and
   restore path are pinned structurally, but the user must actually drag a level on the installed
   0.1.10 build and confirm it follows the cursor, releases at the intended price, and cancels with
    Escape. That evidence does not exist yet and I am not claiming it does.
2. Drag of a level while a chart pan/zoom is in progress (multi-touch, wheel during drag).
3. Level editor open while dragging (the draft reseed guard is unit-tested, not natively).
4. Non-mouse pointers (touch/pen), which deliver different `pointercancel` semantics.
5. The diagnostics numbers from Beta 0.1.9 have still never been captured against a live feed.
