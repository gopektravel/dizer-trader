# STAGE 3 — Rebuild volume analytics

Status: implemented; focused suites green; full suite running.

## 1. INPUT-DATA VERIFICATION (traced)
- **Volume is SHARES, not transaction count.** Forming minute: `applyTradeToFormingMinute`
  accumulates `volume + size` (`MarketDataSubscriptionManager.ts:3869,3886`); higher timeframes
  sum `bar.volume` (`barAggregation.ts:85`); `tradeCount` is a separate field.
- **Timestamp boundaries** are ET (`etWall`/`etDayKey`); 1m bars are keyed to the minute start.
- **Session classification** via the shared ET classifier (premarket/RTH/after-hours/closed).
- **No cumulative confusion for bars** (per-minute sums). RVOL is cumulative BY DESIGN.
- **No double-count of snapshot + streaming** for the forming minute: the composed minute is
  replaced by the official bar and the composed flag cleared (`:3834-3876`).
- **Zero-volume** bars render as 0px (the 1px floor applies only to volume > 0).
- **Partial-bar updates** are the forming bar only; projection is separate.
- **UNCERTAINTY (reported, not hidden):** there is **no tick-level deduplication** anywhere
  (manager appends every trade, sorts, caps 400; providers emit without dedup). Duplicate/out-
  of-order prints on a reconnect could double-count volume. **Not fixed here** (needs a real
  provider capture — Stage 5). Volume totals were NOT altered to match another chart.

## 2. THREE SEPARATE CONCEPTS (kept apart)
- **RAW VOLUME** — shares per bar (histogram).
- **BETTER VOLUME** — anomaly highlight on the histogram (median-based; one cyan accent; grey
  normal; direction-free; confirmed vs projected distinguished). **Unchanged formula**, with a
  new OFF switch.
- **VMOM** — smoothed participation momentum (NEW).
- **RVOL** — conventional time-of-day relative volume (optional, off by default).

## 3. BETTER VOLUME (evaluated, preserved)
The existing implementation is a faithful, robust reduction: `interesting = climax OR churn`
vs a **trailing median** (20-bar window), gated by a heavy-volume ratio and a 1000-share
median floor; direction-free; projected verdicts labelled separately. Known limitation (from the
audit): **no time-of-day adjustment**, so the open can over-flag. A `betterVolume` toggle now
disables highlighting by setting the ratios to Infinity (VMOM still renders). Proportional bar
heights and the confirmed/projected split are untouched.

## 4/5. VMOM — FORMULA AND DEFAULT
**`VMOM = ln(EMA(volume, 3) / EMA(volume, 12))`**, reference **0** (`src/components/charts/vmom.ts`).
- Positive = recent rate above the slower baseline (participation building); negative = fading;
  ~0 = stable. The LOG makes multiplicative rises/falls symmetric.
- **A rising VMOM does NOT mean the latest bar's absolute volume rose** — the module doc states
  this explicitly.
- **Candidate comparison** (A ratio, B log-ratio, C smoothed time-of-day RVOL, D robust
  normalized): the log-ratio (B) is the recommended default — it is the symmetric form of A and
  is exactly `ln(ratio)`, verified by an independent test. C inherits RVOL's cumulative-from-open
  open-spike distortion and is the laggiest; D is the most outlier-robust but laggier.
- **Sensitivity presets:** LOW 3/20, NORMAL 3/12 (default), HIGH 2/8.

## 6. VISUAL DESIGN
One thin line (`VMOM_LINE`, restrained cyan) in the momentum pane, a **0 reference hairline**,
a compact `VMOM +x.xx` readout, and **no red/green for slope**. The line BREAKS on an ET-day
change and on missing readings. Autoscaling fits the VISIBLE window and guarantees 0 is on
screen (`vmomPaneDomain`), so small changes are not exaggerated.

## 7. FORMING BAR
The **confirmed line uses COMPLETED bars only**; the forming bar enters solely as a **dashed
provisional endpoint** computed from the PROJECTED full-minute volume. A partial bar is never
compared against full bars. Tests cover 5/15/30/45/59 s and assert the confirmed points are
byte-identical with and without the projection. Projection assumption: uniform within-minute
curve (`volumeProjection.ts`), unchanged.

## 8. RVOL (optional, fixed display)
Conventional cumulative-from-open time-of-day RVOL is preserved as a SEPARATE, optional line
(off by default). The **forced 1.0** is no longer presented as "normal participation": the
overlay now carries `currentAvailable` / `currentStatus`, and the readout shows `RVOL WARMUP` or
`RVOL —` when there is no baseline. The formula and its limitation remain transparent.

## 9. SETTINGS
`volumeIndicatorPreferences` (persisted, untrusted-input safe): VMOM (default ON), RVOL
(default OFF), Better Volume (default ON), sensitivity (default NORMAL). Toggled from the
chart's indicator menu (right-click); the advanced VMOM window parameters live in the presets,
not on the chart.

## 10. TESTS
- `vmom.test.ts` (15): independent reference EMA + ln-ratio; flat=0; ramp up/down; single spike
  + recovery; sustained; alternating; WARMUP; INSUFFICIENT_DATA (no forced value); ET-day reset;
  forming-bar projection (confirmed points unchanged; 5/15/30/45/59 s); determinism/purity.
- `vmomOverlay.test.ts` (2): the overlay exposes VMOM separately; the forming bar is excluded
  from the confirmed line and yields a provisional endpoint.
- `volumeIndicatorPreferences.test.ts`: defaults, round-trip, invalid payload, corruption,
  throwing storage.
- `volumeOneMinuteGate.test.ts`: updated the daily/10m suppression assertion.
- Focused suites (charts/panels/workspace): all green. TypeScript clean.

**Fixtures are SYNTHETIC and deterministic** (values computed independently in-test). No real
recorded tape was available; native/live verification is not claimed.

## KNOWN LIMITATIONS
- No tick dedup (Stage 5); volume totals could be inflated by duplicate prints on reconnect.
- Better Volume still lacks time-of-day adjustment.
- VMOM window/sensitivity defaults are reasoned, not tuned on a real capture.
- Not verified against a live feed / WebView2.

## NEXT STAGE
Stage 4 — Chart reset, compact L2/T&S and workspace layout.
