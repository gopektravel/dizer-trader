# STAGE 4 — Chart viewport and compact terminal

Status: implemented; focused suites green; full suite running.

## A. CHART RESET
**Root causes (audit):** RESET reused the WHOLE loaded session for the 10m/1m panes
(`latestCompleteEtDateRange`), framing hundreds of bars; and the AUTO price range included
VWAP, so a distant session VWAP could dominate the vertical scale.

**Implementation**
- New pure `chartReset.ts` with per-timeframe recent-window targets (starting preferences,
  clamped to bars available): **DAILY 130** (multi-month), **10 MINUTE 240** (~2.5 sessions),
  **1 MINUTE 390** (one RTH session, ~6.5h — still reaches into the premarket near the open).
  `panels.tsx` now uses these for the pane slot counts.
- **FIT TIME** (`fitTime`) = recent window, pinned to newest with the existing right-side
  breathing room. **FIT PRICE** (`fitPrice`) = AUTO price scale. **RESET VIEW** (`resetView`)
  = both — the coherent combined reset. The chart's top-right now has **FIT / PRICE / RESET**
  buttons; double-click runs RESET VIEW; the `0` key still fits price.
- **VWAP removed from the price scale.** `stats` no longer reads `vwapPoints`; the price range
  is candle-only. The VWAP line is still drawn (clipped to the price pane when it leaves the
  candle range) and its value is still in the indicator menu.
- No accidental 1-candle zoom: the window is a fixed recent count clamped to ≥1 bar; a sparse
  series simply shows its real bars.
- Manual zoom/pan is preserved until an explicit reset (unchanged).

## B. LEVEL 2 COMPACTNESS
- `.l2-book` min-width **300px → 190px** so the book fits the 200px panel floor with **no
  internal horizontal scrollbar**.
- Price columns **4.6em → 4.2em**, `column-gap 4px → 3px`, padding `6px → 4px`; ORD column
  `2.2em → 2em`. Bid/ask prices, sizes, heat-by-size shading, best-bid/ask markers, the ORD
  column (when supplied) and the freshness/health cluster are all preserved. No fabricated
  depth; passive liquidity is never read as executed pressure.

## C. TIME & SALES COMPACTNESS
- `column-gap 6px → 5px`, padding `6px → 5px`. PRICE, SIZE, the significance highlights and
  the count/pace/health cluster are preserved; no horizontal scrolling; the Stage-2
  significance engine is untouched.

## D. DOCKVIEW PROPORTIONS
- `LOWER_ROW_SHARES` rebalanced **L2 0.45 → 0.30**, **T&S 0.18 → 0.14**, **RADAR 0.37 → 0.56**
  (RADAR is now the widest panel). Applied by the default layout and RESET LAYOUT only.
- **Saved user layouts are preserved**: the default is applied only when there is no valid
  saved layout, or on a deliberate RESET LAYOUT (unchanged behaviour). Panel minimums are
  unchanged (L2 200 / T&S 128 / RADAR 200).

## E. WORKSPACE POLISH (checked)
Header/toolbar click targets 24px (Stage 2/3), L2 no h-scroll, T&S no h-scroll, single
key-level editor (Stage 1), radar-paper position cell visible (Stage 2), empty states
unchanged. No large new headers added.

## F. TESTS
- `chartReset.test.ts` (new): timeframe classification; per-timeframe targets; clamping to
  available bars; targets are recent (not whole-session).
- `chartResetUi.test.ts` (new): FIT/PRICE/RESET buttons exist; double-click = resetView; the
  price scale no longer reads `vwapPoints`; no `latestCompleteEtDateRange`/whole-session FIT.
- `L2AndTape.test.ts`: updated proportion bands (L2 28-34%, T&S 12-17%, RADAR ≥50%, ratio ≥2).
- Focused suites (charts/panels/workspace/layout): 34 files / 786 tests + workspace 120 — PASS.
- TypeScript: clean.

**Fixtures are synthetic/deterministic.** Native/live verification is not claimed.

## KNOWN LIMITATIONS
- The reset targets are reasoned starting preferences, not tuned against a live session.
- The 1m reset window (390) shows the premarket near the open but not the whole extended
  session; panning exposes older bars (no bar is fabricated).
- L2/T&S compactness is CSS-only and was verified by source/render tests, not a live drag.

## NEXT STAGE
Stage 5 — Provider event integrity, reconnect and deduplication analysis.
