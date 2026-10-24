# STAGE 2 — Professional Time & Sales engine

Status: implemented; focused suites green; full suite running.

## FILES CHANGED
- `src/components/panels/printSignificance.ts` — pure significance engine (pipeline layers, burst kinds)
- `src/components/panels/tapePreferences.ts` — **NEW** persisted mode/sensitivity (untrusted-input safe)
- `src/components/panels/TimeAndSalesPanel.tsx` — significance-driven colour; ALL/SIG mode; LOW/NORMAL/HIGH; pause; persistence; `data-burst` hook
- `src/components/panels/__tests__/printSignificance.test.ts` — 24 tests (burst kinds, robustness, windows, classification)
- `src/components/panels/__tests__/tapePreferences.test.ts` — **NEW** persistence tests
- `src/components/panels/__tests__/L2AndTape.test.ts` — updated colour contract + DOM render tests
- `src/styles/terminal.css` — significance-based colour, controls, pause button

## 1. THE PIPELINE (explicit layers)
```
RAW PRINT → VALIDATION → TRADE CLASSIFICATION → SIGNIFICANCE → BURST DETECTION → PRESENTATION
```
- **Validation** — `applyTradeToFormingMinute` rejects non-finite price/timestamp/size; `handleTrade`
  admits only canonical/eligible prints. Significance additionally treats a non-finite or
  non-positive size as 0 and a non-monotonic timestamp defensively (the window never goes
  backwards).
- **Trade classification** (`classifyPrintForSignificance`, derived from `printMetrics.classifyPrintSide`):
  `BUY_SIDE` (printed at the ask we held) · `SELL_SIDE` (at the bid) · `NEUTRAL` (inside the
  spread) · `UNRELIABLE` (no contemporaneous two-sided quote). Classification is INDEPENDENT of
  significance: a correctly classified at-bid print may still be visually neutral.
- **Significance** and **Burst detection** — this module.
- **Presentation** — `TimeAndSalesPanel` maps (level, tone) to CSS.

**Honesty preserved:** classification never reads candle colour, never invents a bid/ask, and
the user-facing vocabulary stays ASK/BID/MID/-- (`FORBIDDEN_PRINT_LABELS` untouched). The
2 s contemporaneous-quote window and crossed/one-sided guards are unchanged.

## 2. ADAPTIVE SIGNIFICANCE
- **Size z-score** vs a rolling ROBUST baseline (median + MAD of the preceding `sizeWindow`
  prints, default 150) — a single huge print cannot inflate the baseline; a thin and a liquid
  symbol are each judged against their own recent sizes. **No fixed share threshold.**
- A print is `SIGNIFICANT` when `sizeZ >= sizeZThreshold` (sensitivity preset).

## 3. BURST DETECTION — kinds
A trailing window (default **3 s**; 1 s / 5 s evaluated) is a burst when it carries genuine
evidence: enough prints, material volume (adaptive percentile of the tape's own windows AND a
multiple of the median window), and — crucially — **no single print dominating** (a lone block
is SIGNIFICANT, never a burst). Kinds:
- **DIRECTIONAL** — a fast same-side sequence (material same-side volume, ≥ minBurstPrints
  same-side prints). Tone BUY/SELL. This is the aggressive buy/sell burst.
- **MIXED** — both buy and sell volume substantial (`smaller/larger ≥ mixedRatio`). Tone NEUTRAL.
- **UNCLASSIFIED** — mostly UNRELIABLE prints (no contemporaneous quote). Tone NEUTRAL.
- **HIGH_FREQUENCY** — busy with material volume but no dominant side. Tone NEUTRAL.
- A **LARGE ISOLATED print** is `SIGNIFICANT`, not a burst.

**No fabricated direction:** a large `NEUTRAL`/`UNRELIABLE` print is emphasised in MAGNITUDE
only. `tone` is BUY/SELL only for a DIRECTIONAL burst or a SIGNIFICANT print with a classified side.

## 4. MODES, SENSITIVITY, PERSISTENCE
- **ALL PRINTS** (default) — every print, selective highlight. **SIGNIFICANT ONLY** — filter.
- **LOW / NORMAL / HIGH** map to the burst percentile and size z (`SIGNIFICANCE_PRESETS`:
  LOW p98/z5, NORMAL p95/z3.5, HIGH p90/z2.5). They change THRESHOLDS only, never data.
- Persisted via `tapePreferences` (`dizer.tape-prefs.v1`), untrusted-input safe, corruption →
  defaults.

## 5. PRESENTATION
Compact rows; ordinary prints strictly neutral; `tier-N` keeps magnitude (block width/weight);
`data-side` / `data-significance` / `data-burst` / `data-tone` hooks for testability. Print
size is the row's own size (no cumulative figures). **PAUSE** stops auto-scroll only — prints
keep arriving and the buffer keeps filling; resume restores the live tail.

## 6. PERFORMANCE
- All significance is a pure function called in a `useMemo` off the visible window (≤300
  prints) — no work in render, no per-trade allocation beyond the bounded result array.
- The window uses a two-pointer sweep (O(n) per call, no full-history rescan per tick).
- The print buffer is the manager's bounded 400-print ring; the visible window is 300.
- **Limitation:** the significance pass is recomputed over the visible window on each render
  (bounded, but not incremental). Incremental/rolling-buffer optimisation is deferred to
  Stage 6 (Performance).

## 7. TESTS
`printSignificance.test.ts` (24): ordinary neutral; robust size z (huge print does not inflate
the baseline); large at-ask→BUY / at-bid→SELL / BETWEEN→NEUTRAL; DIRECTIONAL / MIXED /
UNCLASSIFIED / HIGH_FREQUENCY bursts; large isolated print is SIGNIFICANT not BURST; neutral
run never directional; sensitivity monotonicity; classification layer; **duplicate input**;
**out-of-order timestamps**; **thin vs liquid** relative judging; **1 s / 3 s / 5 s** window
evaluation; determinism.
`tapePreferences.test.ts`: valid/invalid, round-trip, corrupted JSON, throwing storage.
`L2AndTape.test.ts` (100): colour contract (green BUY, red SELL, grey NEUTRAL; burst wash >
significant wash > none; ordinary digits neutral); DOM render tests — ordinary tape all
neutral; directional burst `sig-burst`/`tone-sell`; MIXED burst neutral; controls render.
Focused suites (panels/charts/workspace/layout/market-data/platform): all green.
TypeScript: clean.

**Fixtures are SYNTHETIC** (clearly labelled). No real recorded tape fixture was available in
this environment; the presentation is verified by server-render over real-shaped
`MarketDataTrade` inputs, not a live feed.

## 8. KNOWN LIMITATIONS
- Not verified against a live tape / WebView2.
- HIGH_FREQUENCY is a narrow fallback (busy but below the directional count floor); it is
  reachable but rare in practice.
- The significance pass is not incremental (Stage 6).
- A real-data tuning pass on window length and presets is still desirable.

## NEXT STAGE
Stage 3 — Volume integrity, Better Volume, conventional RVOL and new VMOM.
