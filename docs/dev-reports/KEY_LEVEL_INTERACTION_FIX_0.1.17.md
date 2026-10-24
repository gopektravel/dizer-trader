# Dizer Trader — Key-Level Interaction Defects (Beta 0.1.17)

**Scope:** two native-reported key-level interaction defects on the 1-minute chart.
**Status:** both fixed and verified with real-browser pointer interactions.

---

## BUG 1 — SECOND DRAG FAILS

### Proven cause

The floating level inspector (`.kl-inspector`) is an HTML overlay rendered as a
sibling of the chart SVG, positioned at the plot's top-left corner
(`position: absolute; top: 4px; left: 4px; width: 152px`, `z-index: 5`).

Its root element carried blanket pointer-event handlers:

```
onPointerDown={(e) => e.stopPropagation()}
onPointerUp={(e) => e.stopPropagation()}
onPointerMove={(e) => e.stopPropagation()}
onDoubleClick={(e) => e.stopPropagation()}
onWheel={(e) => e.stopPropagation()}
```

`e.stopPropagation()` on the overlay's root **swallowed every pointer event that
landed anywhere inside the inspector's rectangle**, so `CandleChart`'s container
`onPointerDown` never fired. A key-level hitband spans the full plot width
(`LEFT_PAD` → `LEFT_PAD + plotW`), so any level whose line passed through the
inspector's box (roughly the top ~190px of the plot at 1280×735) could not start
a drag when the pointer was over the left ~152px of that band: the first drag
worked (pointer grabbed to the right of the overlay), but the next attempt — at a
slightly different x, or on the same level once it had been selected and the
editor opened — did nothing at all.

Beta 0.1.15 had already added the same overlay to the capture-phase press log
("the prime suspect is `.kl-inspector`", `CandleChart.tsx` lines 992-997) but the
root cause was never removed.

### Reproduction (real browser, Playwright + real `CandleChart`)

`interaction-test/keylevel-interaction.test.mjs` mounts the real chart with a
third level `kl-top` at price 480.0, far above every candle, so it renders near
the top of the plot — under the inspector. Clicking its hitband at x ≈ 126
(10% in from the left edge, i.e. inside the inspector's box) and dragging:

- before fix: all 5 drags reported `yAfter === initialY` — the gesture never started.
- after fix: all 5 drags moved the level.

### Fix (smallest reliable change)

1. `src/components/charts/CandleChart.tsx` — removed the five
   `stopPropagation` handlers from the `.kl-inspector` root.
2. `src/styles/terminal.css` — the inspector root is now transparent to the
   pointer (`style={{ pointerEvents: 'none' }}` inline plus
   `.kl-inspector > * { pointer-events: auto }` in CSS), so its background lets
   presses fall through to the chart while every interactive child
   (buttons, inputs) still receives its own events.

Result: a level drag hitband under the inspector is clickable again, and the
inspector's controls still work.

---

## BUG 2 — ARM BUTTON DISAPPEARS

### Proven cause

The ARM control is inside the inspector and is gated on `setupPermission`:

```
disabled={(selectedLevel.setupPermission?.length ?? 0) === 0}
opacity:  (selectedLevel.setupPermission?.length ?? 0) === 0 ? 0.5 : 1,
cursor:   (selectedLevel.setupPermission?.length ?? 0) === 0 ? 'not-allowed' : 'pointer',
color:    'var(--text-muted)'
```

Every level drawn from the chart starts with an empty `setupPermission` (the
user has not picked HAMMER / VOLCANO / FLOOR yet), so the ARM button rendered
greyed out at 50% opacity with a `not-allowed` cursor — which is what native
testing read as "the ARM button disappears or is inaccessible". It was never
hidden: it was visually and functionally disabled.

### Reproduction

Same browser test, TEST B: click a selected level, then inspect the
ARM/DISARM button's computed style and box. After the fix the button has
`opacity: 1`, `cursor: pointer`, non-zero box, and is enabled.

### Fix

`src/components/charts/CandleChart.tsx` — removed the `disabled` attribute, the
`opacity: 0.5`, and the `not-allowed` cursor. The ARM button is now always
visible and always clickable. Selection state is still communicated visually
(dim border / secondary text colour when no setup is chosen) and a `title`
tooltip now explains the requirement. Pressing ARM still routes through
`KeyLevelStore.setKeyLevelArmed`, which continues to refuse to arm a level with
no setup (unchanged, paper-only, no trading behaviour touched) — so a click on
ARM with no setup selected produces the store's own rejection rather than a dead
control.

---

## Verification

| Check | Result |
| --- | --- |
| `interaction-test/keylevel-interaction.test.mjs` (real chromium, real CandleChart) | ALL PASS — 5 mid-chart drags, 5 top-level drags under the inspector, click-to-select, ARM/DISARM visibility + toggle, drag-after-arming |
| `npx vitest run` | 2095 passed / 0 failed (the 5 `interaction-test/*.mjs` failures and the 1 `candle.tns.symbolswitch.mock.test.mjs` failure are pre-existing: Node `node:test` files wrongly collected by vitest, unrelated to these changes) |
| `dragOverlaySwallow`, `dragCommitPerf`, `chartInteraction`, `levelEditorOwnership` | 40 passed |
| `keyLevelArming`, `keyLevelSetupPermission` | 68 passed |
| `npx tsc --noEmit` | clean |
| `npm run build` | success (2 006 modules) |
| `cargo check --release --bin dizer-trader` | finished |

## Remaining native-only verification

- Confirm on a market-open session that dragging a level whose line sits under
  the inspector works on 1m, 10m and Daily, including five consecutive drags and
  Escape cancellation.
- Confirm the ARM button is visible and clickable for a freshly drawn level
  (no setup selected) and that ARMED state persists to the Radar panel summary.
- `interaction-test/drag.test.mjs` has pre-existing failures (level off-screen
  after timeframe switches; overlay-visibility expectation) that predate this
  work and were left untouched.

## Files changed

- `src/components/charts/CandleChart.tsx` — inspector no longer swallows chart
  pointer events; ARM button always enabled.
- `src/styles/terminal.css` — inspector background `pointer-events: none`,
  interactive children opt back in.
- `interaction-test/harness.tsx` — import app stylesheets (the harness was
  previously rendering with no CSS at all, so `.kl-inspector` had no geometry and
  the overlay-swallow bug was untestable); add a third top-of-chart level
  `kl-top` that renders under the inspector.
- `interaction-test/keylevel-interaction.test.mjs` — new real-browser regression
  suite.

No installer was built, per instructions. No credentials, OpenD routing,
market-data plumbing or live-trading behaviour was touched. All changes are
uncommitted in the working tree.
