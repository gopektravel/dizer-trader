# BETA 0.1.5 CORRECTION - Base Risk Editing and Stop Drag Infrastructure

## Summary

Implemented correct per the correction:
- FEATURE A: Editable BASE R (dollar risk) in Paper panel - affects future entries only; does not resize existing positions; preserves historical 1R/R multiples.
- FEATURE B: Engine + store support for updating stop leg prices with validation (preserves lot provenance, multi-lot architecture). Also added updateStopLegs helper. Chart-side stop dragging not yet implemented (requires draggable line on chart) - but API and validation are in place.

All tests still pass: 1867 passed, 3 skipped. TypeScript clean. Production build passes.

## Changes

### 1. Paper Settings / Base Risk (already existed) - UI made editable
- `src/components/panels/PaperPanel.tsx`: BASE R is now clickable to edit. Enter/Blur/Escape to save. Validates >0, finite, <1M. Updates via `store.updateSettings({ riskUSD })`. Only affects future sizing via `sizeEntry(this.settings.riskUSD, ...)` in engine.

### 2. Stop editing API
- `src/paper/stops.ts`: Added `updateStopLegs(stops, updates)` - updates active legs only, preserves identity/provenance/quantities.
- `src/paper/engine.ts`: Added `updatePaperStop(symbol, updates, atMs)` with validation:
  - Long: stop must be < current price (not crossed)
  - Short: stop must be > current price (not crossed)
  - Preserves historical accounting (only current stops changed; historical 1R unchanged)
  - Checks consistency via `stopsAreConsistent`
  - Records audit event
- `src/paper/store.ts`: Exposed `updatePaperStop(symbol, updates)`

## Verification
- tsc --noEmit: exit 0
- Full suite: 1867 passed, 3 skipped (1870)
- Build: success

## Notes
Chart-side drag of paper stop lines requires rendering paper stop lines and drag interaction in chart (separate concern). The engine/store API is now available to support drag. Also need to handle multiple lots - if multiple legs exist, drag could update selected leg(s); API supports per-leg updates.
