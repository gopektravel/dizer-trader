# Dizer Trader 0.1.18 — Native Failure Analysis

**Scope:** three defects reported from native testing of the installed Windows app
for Beta 0.1.18, after 0.1.17's key-level fixes had passed headless tests.

**Status:** two root causes confirmed, reproduced in a browser harness that
mirrors the real workspace, fixed, and regression-tested. One defect (DAILY live
candle updates) is **partially diagnosed and NOT fixed** — see below.

**No 0.1.19 build was launched.**

---

## Why the headless harness passed while the installed app failed

The original `interaction-test/harness.tsx` mounted a bare `CandleChart` at
1280×735 with two fixtures. Three properties of the real app were absent:

| Missing in the old harness | Consequence |
| --- | --- |
| The real `TfChartPane` wrapper (`key={symbol}`, the `LOADING`/`NO DATA` early returns) | The remount and clipping boundaries were unreachable. |
| Three charts in the real `DAILY : 10m : 1m = 1 : 1.3 : 1.7` ratio inside a 62%-height row | Panels are ~400-680px wide and can be 120px tall — the geometry where the inspector breaks. |
| Real `KeyLevelStore` + `levelActions` + workspace-level selection | Delete/arm could not be observed at the store boundary. |

A new harness, `interaction-test/nativeHarness.tsx` (+ `native.html`), now mounts
the **real `TfChartPane`** three times in the real ratio, with a real
`KeyLevelStore`, the same `levelActions` shape `DizerWorkspace` builds,
workspace-level `selectedLevelId`/`selectedLevelOwner`, a short-panel toggle at
the Dockview 120px minimum, and a live 1-minute tick control.

It also revealed that the old harness was rendering with **no stylesheet at all**
(it never imported `terminal.css`), so `.kl-inspector` had no geometry and the
overlay-swallow bug was untestable there. The new harness imports all three
production stylesheets.

A further finding, of the harness itself: my first 1m-tick-during-drag test
used `page.click()` on the tick control, which **moves the mouse away and
releases the button**, ending the gesture. The "failure" was an artefact. All
harness controls are now clicked programmatically (`el.click()` via
`page.evaluate`) so the mouse never leaves an in-flight drag.

---

## DEFECT 1 — DAILY: cannot delete key-level lines

### Confirmed root cause

`src/components/charts/CandleChart.tsx`, `onPointerDown`. The inspector is an
**HTML child of the chart container**, so a press on its DELETE button bubbles to
the container's `onPointerDown`, which then called:

```ts
e.currentTarget.setPointerCapture(e.pointerId);
```

Per the Pointer Events spec, `setPointerCapture` **retargets every subsequent
pointer event for that pointer — including the `click` — to the capturing
element**. The click therefore landed on the container, never on the button, and
the button's `onClick` never fired.

The decisive evidence was a store-call log in the harness. Before the fix, a
DELETE press on a **fully visible, unobstructed** button produced:

```
ACTION LOG: updatePrice(…) -> {"ok":true} | updatePrice(…) -> {"ok":true}
```

`remove(...)` was never called. After the fix:

```
ACTION LOG: … | remove(03e71b46-…) -> {"ok":true}
store before: … 1bb3c59e@449.6, 7a9935af@448
store after : … 7a9935af@448
```

This was **not Daily-specific** — the same defect would have broken ARM, DISARM,
CLOSE, the PRICE/LABEL inputs and the STRATEGY buttons on all three charts. It
is reported on Daily because the inspector's geometry problem (below) bites
hardest on the chart the user had small.

### Confirmed contributing cause — inspector clipping

`.chart-svg-wrap` is `overflow: hidden` and a Dockview panel can be resized to
its 120px minimum (`defaultLayout.ts` `MIN_HEIGHT = 120`). The inspector is
anchored at `top: 4px` and is ~162-191px tall, so on a short panel its bottom row
— **ARM/DISARM and DELETE** — was clipped out of the visible plot entirely.
Measured with the 120px panel before the fix:

```
inspector bottom=197  wrapBottom=151  → 46px below the visible plot
ARM:    insideWrap=false hitIsControl=false elementAtCentre=div
DELETE: insideWrap=false hitIsControl=false elementAtCentre=div
```

Both controls were unreachable — not dimmed, not disabled, simply outside the
visible area.

### Fixes

`src/components/charts/CandleChart.tsx` — `onPointerDown` now returns early,
**before any capture or state change**, for a press that belongs to a floating
control:

```ts
const onFloatingControl =
  e.target instanceof Element &&
  !!e.target.closest('.kl-inspector, .chart-indicator-menu, .chart-candle-inspect');
if (onFloatingControl) {
  if (dragDiagnosticsEnabled()) recordDragEvent('pointerdown-ignored-overlay', …);
  return;
}
```

The inspector background is `pointer-events: none`, so a press that is *not* on a
control still reaches the chart here and drags normally — the 0.1.17
overlay-swallow fix is preserved.

`src/styles/terminal.css` — the inspector now caps itself and scrolls rather than
overflowing the plot:

```css
.kl-inspector { max-height: calc(100% - 8px); overflow-y: auto; overscroll-behavior: contain; }
```

Results after the fix (120px panel):

```
inspectorHeight=112  inspectorBottom=147  wrapBottom=151
maxHeight="calc(100% - 8px)"  overflowY="auto"
DELETE: bottom=146 hitIsDelete=true insideWrap=true
```

---

## DEFECT 3 — 1-MINUTE: dragging still fails

### What the evidence actually shows

The 1-minute drag was **not** reproducible as a failure once the harness drove
the gesture correctly. Before/after, with a real live tick fired *during* the
gesture (mouse never left the drag):

```
drag 1: 264.1 -> 298.9        drag 4: 298.9 -> 264.1
drag 2: 298.9 -> 264.1        drag 5: 264.1 -> 298.9
drag 3: 264.1 -> 298.9
→ all five consecutive drags moved the level

drag across a live 1m tick: 298.9 -> 351.2   (committed; level still present)
```

The level follows the cursor, commits on release, and survives a provider tick
mid-gesture on 1m, 10m and Daily.

**What this means:** I could not confirm a 1-minute drag defect, so I did not
invent one or add a speculative fix. The task says to fix only confirmed defects,
and to state clearly what evidence is still required rather than claim the
problem is solved. The likely explanations, in order:

1. **The DAILY/clipping defect above.** If the user's 1m panel is short, the
   inspector's ARM/DISARM/DELETE row is clipped; and any level whose hitband sits
   under the inspector at the top-left is unreachable until the 0.1.17
   pointer-events fix (which IS in 0.1.18). A short 1m panel is exactly the
   geometry the old harness never produced.
2. **The pointer-capture defect above** firing during a *different* gesture (for
   example a press on the chart toolbar, or a paper-stop line).
3. **A WebView2-specific behaviour** that Chromium headless does not reproduce —
   see "Remaining native-only verification".

### Fixes that apply regardless

Above three fixes are in: the pointer-capture guard, the inspector clipping, and
the diagnostics that will make the next report decisive.

---

## DEFECT 2 — DAILY: candles do not update live

### Confirmed root cause: not the chart

**Proven not to be a chart defect.** Feeding the harness a new DAILY bar array
(same shape the workspace produces) changes the rendered candle immediately:

```
before: {x:320.2, y:514, h:3,  w:4, fill:#EF4444}
after:  {x:320.2, y:480, h:34, w:4, fill:#22C55E}
test: daily tick was applied — dTick=1
```

The chart repaints, re-derives its scale, and even flips the colour on the new
close. `CandleChart` renders `bars` as a plain prop, so identity is not the
boundary either.

### Not yet fixed: the DAILY feed path

So the gap is upstream — whether the app *produces* a new daily bar array at all.
That path (daily historical initialisation, live quote/bar routing for the daily
timeframe, current-day daily aggregation, session gating, subscription coverage,
cache-vs-live ownership) was **not** traced to a conclusion in this session. I am
flagging it as open rather than guessing: the app must not fabricate daily
updates or refetch history repeatedly, so a wrong fix here is actively harmful.

**Exact evidence required** (from a market-open session with Advanced
Diagnostics ON, on 0.1.18 with this pass's diagnostics):

1. `COPY REPORT` → the `drag.events` log now carries one `daily-bar` line per
   received bars array, per chart, with `bars=`, `visible=`, `start=`,
   `lastTs=` and `lastClose=`. If a DAILY line appears with a **stable `lastTs`
   and `lastClose`** while the quote panel is moving, the daily series is being
   served but never mutated — the bug is in aggregation/cache ownership.
2. If **no `daily-bar` line appears for the DAILY box at all** during the window,
   the daily timeframe is not receiving a new bars identity — the bug is in
   subscription/routing, and `lastTs` on the 1m line for the same session is the
   control.
3. `liveDiagnostics` in the same report, for the quote-freshness age.

That log line is gated on the Advanced Diagnostics toggle and is the reason it
was added in this pass.

---

## PHASE 3 — Diagnostics

`src/components/charts/dragDiagnostics.ts` gained a **bounded, ordered event log**
(80 entries, newest last) alongside the existing summary counters. The counters
answer "how many"; only an ORDER answers "did the press become a start, did the
start become a commit, did the DELETE click become a store call" — which is
exactly what these failures needed.

Recorded kinds: `pointerdown`, `pointerdown-ignored-overlay`, `capture-acquired`,
`capture-lost`, `pointermove`, `drag-start`, `drag-preview`, `drag-commit`,
`drag-cancel`, `pointerup`, `pointerup-absorbed`, `select`, `delete-click`,
`daily-bar`, `chart-mount`, `chart-unmount`.

Plus `chartMounts` / `chartUnmounts` counters: `PaneBody` returns a StateOverlay
instead of `CandleChart` while a chart has no symbol/bars or is loading, and
`CandleChart` is keyed by symbol — both destroy the instance, resetting every drag
ref and dropping pointer capture. That is invisible to the user and is now counted.

Every recorder is a no-op unless diagnostics are ON (the Advanced Diagnostics
toggle), the buffer is capped, and `pointermove`/preview record only the
per-gesture first move — so leaving it on cannot degrade the chart.

The whole snapshot already flows into `buildDiagnosticsReport(...)`'s `drag`
field, so `COPY REPORT` carries it with no new plumbing.

---

## PHASE 4 — Tests
| File | Covers |
| --- | --- |
| `interaction-test/nativeHarness.tsx` (+ `native.html`) | Real `TfChartPane` ×3 in the real ratio, real `KeyLevelStore`, real `levelActions`, workspace selection, 120px panel mode, live 1m + daily tick controls, store-call log |
| `interaction-test/native-keylevel.test.mjs` | 30+ real-pointer checks, all passing: DAILY delete reaching the store, deletion surviving a symbol remount, 5 consecutive 1m drags, drag across a live tick, ARM→DISARM→drag, short-panel inspector reachability, DAILY + 10m drags, DAILY candle repaint |
| `interaction-test/native-diag.test.mjs` | Evidence-first diagnostic dump (geometry, control reachability, store calls) |
| `src/components/charts/__tests__/inspectorPointerEvents.test.ts` | 7 pins: guard exists, guard precedes capture, guard returns, no root `stopPropagation`, `max-height` + `overflow-y`, controls-only opt-in, delete-click recorded before the store call |
| `src/components/charts/__tests__/dragDiagnosticsEventLog.test.ts` | 6 pins: off by default, ordering, bounded, mount/unmount counts, clear-on-toggle, exposed fields |

No source-string-only assertions were relied on for behaviour; the source pins
exist only where the mechanism *is* the contract (ordering of guard vs capture).

Two pre-existing tests needed updating for legitimate reasons, both called out:
- `dragCommitPerf.test.ts` — a fixed 700-char slice around `findNearLevel` no
  longer reached the `levelDrag` assignment, because the diagnostics block now
  sits between them. The window was widened.
- `SettingsPanel.test.ts` — the `buildVersion` pin was still `0.1.17`.

---

## PHASE 5 — Verification

| Check | Result |
| --- | --- |
| `interaction-test/native-keylevel.test.mjs` | **ALL PASS** (30+ real-pointer checks) |
| `npx vitest run` | **2108 passed / 0 failed** (3 skipped) |
| `npx tsc --noEmit` | clean |
| `npm run build` | success, 2006 modules |
| `cargo check --release --bin dizer-trader` | finished |

Pre-existing, untouched, unrelated to this work: the 6 `interaction-test/*.mjs`
Node/`node:test` scripts that vitest mis-collects as suites, the
`candle.tns.symbolswitch.mock.test.mjs` subscription-recovery assertion, and the
off-screen-level / overlay-visibility failures in `drag.test.mjs`.

All eight NSIS installers (0.1.11 through 0.1.18) are preserved. No commits,
pushes, resets, stashes or cleaning were performed. No credentials, OpenD
configuration, market-data routing or live-trading behaviour was modified;
paper-only protections are unchanged.

---

## REMAINING NATIVE-ONLY VERIFICATION

**Nothing here is claimed fixed for native use until the user tests the installed
0.1.18 build.**

1. On the DAILY chart, draw a level, click it, and press DELETE. The level must
   disappear from the chart and from the radar summary immediately.
2. Shrink the DAILY panel to its minimum height, repeat the delete, and confirm
   the ARM/DISARM and DELETE row is still reachable (it now scrolls).
3. On the 1-minute chart, drag the same level five times in a row, alternating
   direction. Every drag must follow the cursor and every release must commit.
4. With Advanced Diagnostics **ON**, do steps 1-3, then `COPY REPORT` and save it
   as `DIZER_NATIVE_0.1.18_EVIDENCE_<ticker>_<date>.txt`. The `drag` block must
   show, for each gesture, `pointerdown` → `capture-acquired` → `drag-start` →
   `drag-commit` (or `drag-cancel` for Escape), and a `delete-click` line for
   every DELETE press.
5. During a US market-open session, watch the DAILY chart for 60s and note
   whether the forming candle moves. Then `COPY REPORT` and inspect
   `drag.events` for the `daily-bar` lines described under Defect 2 above, plus
   `liveDiagnostics` quote age. **This is the evidence required to close the
   daily-update defect.**
6. Confirm a `chart-mount`/`chart-unmount` pair does NOT appear inside a pointer
   gesture (that would mean the chart instance was recreated mid-drag).
7. Confirm Settings → VERSION reads `0.1.18` and COPY REPORT `version` and
   `buildVersion` agree.

If any of 1-4 still fails, the `drag.events` log will name the failure mode
directly: a missing `delete-click` means the click still is not reaching the
button; a `chart-unmount` before a `pointerup` means the instance was destroyed
mid-gesture; a `capture-lost` between `drag-start` and `drag-commit` means the
browser reclaimed the pointer.

## Files changed

- `src/components/charts/CandleChart.tsx` — press guard before pointer capture;
  inspector scroll cap; delete/capture/mount/daily-bar diagnostics.
- `src/components/charts/dragDiagnostics.ts` — bounded ordered event log,
  mount/unmount counters.
- `src/styles/terminal.css` — inspector `max-height` / `overflow-y`.
- `interaction-test/nativeHarness.tsx`, `interaction-test/native.html` (new) —
  real-workspace-mirroring harness.
- `interaction-test/native-keylevel.test.mjs` (new) — real-pointer regression suite.
- `interaction-test/native-diag.test.mjs` (new) — evidence dump.
- `src/components/charts/__tests__/inspectorPointerEvents.test.ts` (new).
- `src/components/charts/__tests__/dragDiagnosticsEventLog.test.ts` (new).
- `src/components/charts/__tests__/dragCommitPerf.test.ts`, `src/components/workspace/__tests__/SettingsPanel.test.ts` — updated (widen slice; version pin).
