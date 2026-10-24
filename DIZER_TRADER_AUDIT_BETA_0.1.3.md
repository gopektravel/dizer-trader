# DIZER TRADER — COMPLETE MARKET DATA, INDICATOR & TRADING TERMINAL AUDIT

**Release audited:** Beta 0.1.3 (worktree `feature/human-workspace`, heavily uncommitted — 241 changed/untracked paths)
**Method:** read-only code inspection of the actual worktree + official Hammer Pro documentation research. No edits, no build, no commit.
**Date:** 2026-10-09

> Passing unit tests are **not** treated as evidence of native behaviour. Every claim below is
> tied to a file/line or to a documented Hammer source, and native-only items are marked
> **NOT VERIFIED**.

---

## 1. EXECUTIVE DIAGNOSIS

The terminal's market-data **plumbing is largely sound** (execution gating, forming-minute
composition, median-based volume confirmation, time-of-day RVOL machinery, routing/feed
gating). The failures the user sees are concentrated in **presentation thresholds** and a
small number of **concrete defects**:

| # | Symptom | Verdict | Root cause (short) |
|---|---------|---------|--------------------|
| 1 | T&S overwhelmingly red/green | **CONFIRMED BUG (design)** | Every print with a contemporaneous quote gets a side hue; even tier-0 has a 10% wash + coloured digits. No "ordinary = neutral" path. |
| 2 | Large aggressive sequences don't stand out | **CONFIRMED (missing feature)** | No rolling aggressive-volume / frequency / burst detection. Tiers are absolute share counts only. |
| 3 | Better Volume may be inaccurate | **PARTIAL** | Median baseline is robust, but **no time-of-day adjustment** → premarket/RTH mixing; ~19% flag rate on real SPY. |
| 4 | RVOL noisy, no gradual-buildup signal | **CONFIRMED BUG (design)** | Numerator is **cumulative from session open**; fallback mode is a trailing 20-bar median; premarket mixed in; forced 1.0 with no baseline. Not a momentum measure. |
| 5 | Daily history shows ~1 candle | **CONFIRMED** | Premarket derived candle **replaces all same-day daily bars**; if `dailyBySymbol` is empty the pane shows exactly 1 candle while 1m/10m are full. |
| 6 | Chart reset awkward viewport | **CONFIRMED (mechanism), hypothesis corrected** | FIT shows the **whole loaded session**; AUTO range **includes VWAP** (can sit outside the tail). Key levels do **not** influence framing (hypothesis refuted). |
| 7 | L2 & T&S too wide | **CONFIRMED** | Lower-row shares L2 45% / T&S 18% / RADAR 37%; L2 content floor 300px causes internal h-scroll below 300px. |
| 8 | Multiple key-level editors | **CONFIRMED BUG** | `selectedLevelId` is per-`CandleChart` `useState`; three chart instances → up to 3 editors for one level. |
| 9 | Radar membership | **VERIFIED CORRECT** | Armed adds a row; disarmed does not; tracking independent; deduped; paper shown; genuine quotes only. |
| 10 | F11 fullscreen failed | **CONFIRMED BUG (root cause found)** | `core:window:default` does **not** grant `allow-set-fullscreen`; the call is ACL-denied and silently swallowed. |
| 11 | Performance/stability | **MOSTLY NOT MEASURED** | Code-level observations only; no profiler run in this audit. |

**Highest-confidence, highest-impact fixes:** #10 (one-line capability), #8 (workspace-level
selection), #5 (daily premarket derivation), #1 (T&S neutral default), #4 (separate VMOM from RVOL).

---

## 2. EXACT CODE LOCATIONS (index)

- T&S classification: `src/components/panels/printMetrics.ts:38-45,50-67,149-205`
- T&S rendering: `src/components/panels/TimeAndSalesPanel.tsx:143,147-150,285,314-329`
- T&S CSS: `src/styles/terminal.css:1753-1834`
- T&S magnitude: `src/components/panels/depthIntensity.ts:56-67,202-207`
- Trade buffer (no dedup): `src/market-data/MarketDataSubscriptionManager.ts:3940-3942`
- Forming-minute volume: `src/market-data/MarketDataSubscriptionManager.ts:3838-3904`
- Provider trade emit (no dedup): `src/market-data/alpaca/AlpacaMarketDataProvider.ts:518-538`, `src/market-data/webull/WebullMarketDataProvider.ts:501-519`, `src/market-data/moomoo/MoomooMarketDataProvider.ts:804-840`
- Rust execution gate: `src-tauri/src/moomoo/client.rs:2459-2501`
- Better Volume: `src/components/charts/volumeConfirmation.ts:106,113-120,123-126,149,168,396-406`
- Volume overlay/projection: `src/components/charts/volume1mOverlay.ts:277-334`, `src/components/charts/volumeProjection.ts:80-86,277-335`
- RVOL: `src/components/charts/rvol.ts:85,94,97,237-240,383-436,505-564`; daily RVOL `src/indicators/calculations.ts:164-189`
- RVOL render: `src/components/charts/CandleChart.tsx:1081-1132,1703-1737`; domain `src/components/charts/chartMath.ts:544,563-608`
- Daily series: `src/market-data/MarketDataSubscriptionManager.ts:2086-2096,2759-2781,2959-2966,4094-4109`; derivation `src/market-data/dailyCurrentDayCandle.ts:47-113`
- Viewport/reset: `src/components/charts/chartMath.ts:44-53,65-85,803-813`; `CandleChart.tsx:383,579-620,680-685,694-716,968-973`
- Slots: `src/components/workspace/dockview/panels.tsx:63-71,145,167,199`
- Layout: `src/components/workspace/dockview/defaultLayout.ts:48-49,59,95-145,181-252`; `bottomRowShares.ts:14-21`; `panelIds.ts:115-119`
- L2 CSS: `src/styles/terminal.css:1921-1955`
- Key-level selection: `CandleChart.tsx:398,1276-1279,2015`; context `WorkspacePanelContext.tsx:79`; `panels.tsx:122-133`
- Radar: `RadarPanel.tsx:283-287,293-305,541,613-639`; `keyLevels.ts:523-532,645-650,447`
- Fullscreen: `src/platform/fullscreen.ts:34,64,102-115`; `DizerWorkspace.tsx:126`; `src-tauri/capabilities/default.json:6-9`; `tauri.conf.json:21-22`
- Fullscreen ACL evidence: `src-tauri/gen/schemas/desktop-schema.json:1422-1425` (`core:window:default` list)

---

## 3. HAMMER PRO RESEARCH FINDINGS

Sources fetched and read in full:

- Real-Time Market Data — https://alaricsecurities.com/platforms/hammer-pro/real-time-market-data/
- Powerful Charting — https://alaricsecurities.com/platforms/hammer-pro/powerful-charting/
- Indicators article — https://support.alaricsecurities.com/hc/en-us/articles/360022127299
- Odd lots — https://support.alaricsecurities.com/hc/en-us/articles/4406058757148
- Backfill — https://support.alaricsecurities.com/hc/en-us/articles/10768876630684
- Zoom — https://support.alaricsecurities.com/hc/en-us/articles/360022114399
- Hotkeys — https://alaricsecurities.com/platforms/hammer-pro/hotkeys/

| Finding | Classification |
|---|---|
| T&S ("Raw data") columns: last price, exchange, volume, time; **optionally** bid and ask. Can "hide odd lots". | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Odd-lot handling: a Settings toggle "include odd lots in intraday charts"; **odd lots always remain in the raw-data (T&S) window**. | **CONFIRMED BY HAMMER DOCUMENTATION** |
| T&S is **not documented as directionally colour-coded**. No buyer/seller/aggressive colouring is described. | **CONFIRMED (absence) — documentation does not describe T&S direction colour** |
| Level II row colour-coding is **"arbitrary and is used to distinguish the price levels from each other"** — NOT directional. Optional **imbalance panel** and **depth graph**. | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Depth Charts: cumulative book (sum of bids/asks from best to a price). | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Indicators: "over 100 … including: Moving averages; RSI; WPR; **Volume moving average** etc." | **CONFIRMED BY HAMMER DOCUMENTATION** |
| RVOL / relative volume / volume acceleration: **not named** in the indicators article. | **NOT VERIFIED (not documented)** |
| Chart types: Line, Line Tick, Candle, OHLC, Renko, Tick/Volume/Range candles, Heiken Ashi, Staircase; Log scale on historical charts. | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Annotations: "Annotations Unique Per Chart setting — controls whether the annotations you draw are **shared between several same-symbol charts or only shown on the chart on which you drew it**." | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Backfill: fills historical daily or intraday data; "Auto Backfill" on chart open; **explicit/implicit backfill source** selectable. | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Hotkeys: fully programmable, window-scoped, order/price/qty/symbol, custom scripts. | **CONFIRMED BY HAMMER DOCUMENTATION** |
| Exact T&S large-print thresholds, burst detection, or volume-momentum maths. | **NOT VERIFIED — proprietary, not published; we must not invent it.** |

**Takeaways for Dizer:** Hammer's own docs **do not** justify painting every T&S print
green/red; they justify a **neutral raw tape with selectable columns and odd-lot filtering**.
Hammer's L2 colour is explicitly *arbitrary/non-directional*. Hammer documents a **Volume
moving average** (not RVOL) and an **Annotations-Unique-Per-Chart** setting — the latter is a
direct precedent for the single-editor problem.

---

## 4. CONFIRMED BUGS vs HYPOTHESES

### Confirmed bugs
- **B1 (T&S noise):** every quote-classified print is hue-washed (`terminal.css:1780-1782` tier-0 = 0.1) and digits coloured (`:1798-1803`). *Evidence: code.*
- **B2 (no burst detection):** only absolute size tiers + a median band; no rolling aggressive volume/frequency. *Evidence: `printMetrics.ts:38-45`, `depthIntensity.ts:56-67`.*
- **B3 (RVOL semantics):** cumulative-from-open ratio, not a momentum/acceleration measure. *Evidence: `rvol.ts:540,548`.*
- **B4 (daily ~1 candle):** premarket derived candle replaces all same-day daily bars. *Evidence: `dailyCurrentDayCandle.ts:108-113`.*
- **B5 (multi-editor):** per-chart `selectedLevelId`. *Evidence: `CandleChart.tsx:398`.*
- **B6 (fullscreen):** missing `core:window:allow-set-fullscreen`. *Evidence: `desktop-schema.json:1422-1425` vs `capabilities/default.json:6-9`.*
- **B7 (L2 h-scroll):** L2 content `min-width: 300px` vs panel floor 200px. *Evidence: `terminal.css:1928-1935`, `defaultLayout.ts:48-49`.*

### Hypotheses (need native/data validation, not yet confirmed)
- **H1:** some duplicated/out-of-sequence prints exist in production (no dedup anywhere) → possible volume inflation. *Needs a real provider capture.*
- **H2:** the daily pane's exact "1 candle" shape is premarket-derived-only (needs a live premarket capture to confirm which of `dailyCurrentDayCandle` vs empty `dailyBySymbol` dominates).
- **H3:** WebView2 may also intercept F11 at the host level; the ACL denial is confirmed but does not preclude a second layer.
- **H4:** perceived T&S throughput/freezes are render-bound at 400 prints; needs a profiler.

### Refuted
- **"Chart reset anchors to a key level."** Key levels never enter `stats`/`scale`/`resolveViewport`. *Evidence: `CandleChart.tsx:579-620` reads only `config.window` + VWAP; `chartMath.ts:65-85` takes only bars.* The awkward framing is **whole-session FIT + VWAP-inclusive AUTO range**, not level anchoring.

---

## 5. TIME & SALES HIGHLIGHTING DESIGN

### 5.1 Current data available per print
`MarketDataTrade` (`src/types/marketData.ts:85-97`): `price`, `size` (shares), `timestamp` (ms),
`exchange?`, `condition?`, `direction?` (raw provider number, display-only), `source`, `feed?`
(`CONSOLIDATED` | `IEX`). Quote for classification: `Level1Quote` bid/ask/timestamp.

### 5.2 Separate the three concerns (as required)
- **A. Classification** (factual, quote-relative): `AT_ASK | AT_BID | BETWEEN | INDETERMINATE`
  via `classifyPrintSide` (`printMetrics.ts:149-205`), with a 2 s contemporaneous-quote window
  (`:132`) and a 10%-of-spread tolerance (`:133`). **Keep, but stop rendering it as colour.**
- **B. Significance** (new, adaptive): relative print size + rolling aggressive volume +
  frequency in a short window. *Does not exist today.*
- **C. Presentation** (new): neutral default; red/green **only** for significance events.

### 5.3 Proposed significance model (to validate against a real capture before implementing)
1. **Print size z-score** against a rolling robust size distribution (median + MAD over the
   last N prints, N≈100–200), not an absolute share count. `z = (size - median) / (1.4826·MAD + floor)`.
2. **Rolling signed aggressive volume** over 1 s / 3 s / 5 s windows, signed **only** when
   classification is reliable (quote fresh + two-sided + spread sane); `INDETERMINATE` prints
   contribute size but **no sign**.
3. **Frequency** (prints/second) vs a rolling baseline — a "flush" or "surge" is a rate spike.
4. **Consecutive run** of same-side prints weighted by size.
5. **Short-window price move** (e.g., last 1–3 s) as a *confirmation*, never the primary signal.
6. **Adaptive thresholds** via a rolling percentile of the significance score (e.g., flag the
   top ~2–5%), so no fixed universal share threshold is needed.

**Windows:** implement 1 s / 3 s / 5 s and compare; 3 s is the likely default (fast enough for
momentum, long enough to reject single-tick noise). **Latency:** all signals are trailing-window
and evaluated on the newest print; nothing waits for a bar close. **False-positive control:**
adaptive percentile + requiring ≥K prints or ≥X signed volume in the window; odd lots (<100 sh)
can be de-emphasised (Hammer keeps them visible but filterable).

**Odd lots / aggregation / duplicates:** the code does not currently know whether a print is an
odd lot or an aggregated execution — this must be established from provider records first
(Part 3). Until then, significance must be **size-relative**, not absolute.

### 5.4 Modes
- **ALL PRINTS (default):** neutral rows; only significant events get the red/green emphasis.
- **SIGNIFICANT ONLY:** filter to significant rows (like Hammer's "hide odd lots" spirit).

### 5.5 Sensitivity presets
LOW / NORMAL / HIGH → map to the significance percentile (e.g., 5% / 2% / 1%) and the minimum
window volume. Document exact maths in the module.

### 5.6 Recommendation
- **Why:** the user's core complaint; Hammer's own docs support a neutral tape.
- **Benefit:** signal-to-noise; bursts become visible; no fabricated direction.
- **Tradeoffs:** a neutral default hides the (weak) quote-side signal that some traders like;
  mitigate with an optional "colour by quote side" toggle and the tooltip (which already carries
  `QUOTE_SIDE_LABEL` + detail).
- **Evidence:** `terminal.css:1780-1803`, `printMetrics.ts:149-205`, Hammer docs.
- **Files likely to change:** `printMetrics.ts` (add significance, keep classification),
  new `printSignificance.ts`, `TimeAndSalesPanel.tsx`, `terminal.css`, tests.
- **Success test:** synthetic tape where a 200-share aggressive run must highlight while
  scattered 200-share mixed prints stay neutral; deterministic fixtures.

---

## 6. RAW VOLUME CORRECTNESS ASSESSMENT

Pipeline traced: provider event → normalize → timestamp → dedup → 1m aggregate → completed →
forming → projected → chart.

| Check | Finding | Evidence |
|---|---|---|
| Volume is shares, not transaction count | **OK** — `volume: last.volume + size` (size = shares); `tradeCount` is separate. | `MarketDataSubscriptionManager.ts:3869,3886`; `barAggregation.ts:85-90` |
| Timezone/session boundaries | **OK** — ET bucketing via `etWall`/`etDayKey`. | `rvol.ts:237-240`, `dailyCurrentDayCandle.ts:60-63` |
| Cumulative-volume confusion | **OK** for bars (per-minute sums); RVOL uses cumulative by design. | `applyTradeToFormingMinute` |
| **Duplicate ticks** | **NOT GUARANTEED — no dedup anywhere.** Manager appends every trade, sorts by ts, caps 400 (`:3940-3942`). Providers emit without dedup (`Alpaca:518-538`, `Webull:501-519`, `Moomoo:804-840`). Rust `ticker_prints` filters non-executions but does **not** dedup (`client.rs:2473-2501`). | see §2 |
| Out-of-sequence prints | Sorted by ts for the buffer; **forming-minute** ignores prints older than the tail (`:3855`) and older than the official minute (`:3853`) — good. But an old duplicate within the buffer window is still counted. | `:3851-3855` |
| Missing provider updates | Not directly detectable in this audit; `rtLog` counters exist (`boundary-live.trade`). | `:3956-3960` |
| Double-count snapshots + streaming | **Guarded for the forming minute**: composed minute is replaced by the official bar and the composed flag cleared (`:3863-3876`, comment `:3834-3836`). | `:3838-3904` |
| Historical vs live | Historical seeds + live merge are timestamp-keyed (later wins) for bars. | `historicalBars.ts`, `mergeDailySeries` |
| Premarket/RTH separation | **Mixed** in the RVOL baseline and in Better Volume's 20-bar window (mitigated only by the 1000-share floor). | `rvol.ts:248-283`, `volumeConfirmation.ts:156-158` |
| Halt/reconnect behavior | Reconnect drops the daily cache and re-seeds; forming-minute composed flag not shown to reset on reconnect → **possible stale composed minute** worth checking. | `:2285-2287`; `tradeComposedMinuteBySymbol` |
| Volume bars proportional | **OK** — linear below p98 ceiling; 1px floor; cap marker. | `chartMath.ts:708-767` |

**Quantified gap:** none measured — **NOT MEASURED** without a real provider capture and an
external reference (e.g., consolidated tape totals). This is the single most important
validation to run before touching volume indicators.

**Recommendation:** add a **tick dedup key** at the provider boundary — providers expose
`tradeId` (Alpaca/Webull types) and Moomoo has a protocol `sequence` (`protocol.rs:728`) — drop
`(symbol, tradeId)` / `(symbol, sequence)` repeats and out-of-order repeats. Also reset the
composed-minute flag on reconnect. *Why:* prevents double-counted volume; *tradeoff:* a
mis-keyed dedup could drop a real print, so gate it behind a real capture. *Files:*
three providers + manager. *Test:* replay a recorded reconnect with overlapping ids; volume must
not inflate.

---

## 7. BETTER VOLUME FORMULA ASSESSMENT

**Current formula** (`volumeConfirmation.ts`): `interesting = climax OR churn`, where
`climax = (volume×range) ≥ 2.5 × trailing-median(volume×range)` and
`churn = (volume/range) ≥ 2.5 × trailing-median(volume/range)`, both gated by
`volume ≥ 2.5 × trailing-median(volume)` and `trailing-median(volume) ≥ 1000`, over a 20-bar
window (`:106,113-120,123-126,149,168,396-406`).

| Question | Answer | Evidence |
|---|---|---|
| What counts as abnormal? | climax/churn ratios ≥ 2.5× trailing **median**, plus a heavy-volume gate. | `:396-406` |
| Recent bars or time-of-day? | **Recent bars only** (20). Explicitly not time-of-day aware. | `:63-66,106` |
| One huge bar distorts baseline? | **No** — median baseline. | `:54-56`; test `volumeIndicators.test.ts:197-212` |
| Opening spikes false-positive? | **Yes, structurally** — the first RTH bars' 20-bar window is mostly premarket. | `:156-158` |
| Premarket/RTH mixed? | **Yes** — no phase filter; only the 1000-share floor limits it. | `:156-158` |
| Projected mistaken for completed? | **No** — closed bars locked; forming bars labelled `PROJECTED_INTERESTING`. | `:498-505`; `volume1mOverlay.ts:314-322` |
| Direction-specific colour? | **No** — already one cyan highlight (`VOLUME_FILL_INTERESTING`); normal bars grey. | `CandleChart.tsx` (`VOLUME_FILL_NORMAL`/`INTERESTING`) |

**Assessment:** the formula is a faithful, robust reduction of Better Volume and **already meets
the "grey normal / one accent" requirement on the 1-minute chart**. The genuine weakness is
**no time-of-day adjustment**, which inflates flags at the open and in extended hours.

**Recommendation (validate first):** add an optional **time-of-day baseline** (compare each bar
to the median volume at the same minute-of-day across prior sessions, reusing the existing RVOL
baseline builder in `rvol.ts`) OR at minimum **exclude extended-hours bars from the baseline**
when the current bar is RTH. Keep median + MAD robustness; keep one accent colour; keep the
projected/completed split. *Files:* `volumeConfirmation.ts`, tests. *Success:* flag rate during
RTH drops toward the documented ~18% while a genuine 18× event still flags.

---

## 8. RVOL FORMULA ASSESSMENT

**Two implementations exist:**

**(a) Intraday (the 1m chart line) — `rvol.ts`:**
`rvol = running / baseline.cumulativeByMinute[minuteOfDay]`, where `running` is cumulative
volume **from session open** (04:00 ET bucket) and the denominator is the **median cumulative
volume at the same ET minute-of-day across prior sessions** (`:540,544,548`). Smoothed with
`EMA(alpha=0.3)` reset per session (`:94,383-402`); method chosen once (`TIME_OF_DAY` if ≥5 prior
sessions else `FALLBACK_LOCAL_TREND`, `:85,508-514`); fallback = `volume / median(today's last
20 bar volumes)` (`:551-553`); forced to exactly **1.0** when no baseline (`:598-600`).

**(b) Daily (ticker bar) — `calculations.ts:164-189`:** `sessionVolume / mean(up to 10 prior
completed daily volumes)` — RTH-only numerator.

**Why the 1m line is noisy / unhelpful for "gradual buildup":**
1. It is a **cumulative-from-open ratio**, so early bars are dominated by the opening burst and
   the line mostly reflects *how far into the day we are*, not recent acceleration.
2. **Premarket is mixed** into both numerator and denominator (whole-ET-day bucketing).
3. The **fallback** mode is a 20-bar trailing median of *today's own* volumes — inherently jumpy.
4. **Forced 1.0** where there is no baseline silently reads "perfectly normal".
5. The EMA adds lag and the domain autoscale (`chartMath.ts:563-608`) can exaggerate small moves.

**Conclusion:** conventional RVOL cannot answer the user's question; it must be **kept as RVOL**
(optional) and a **separate VMOM** added. Do **not** rename VMOM as RVOL.

---

## 9. VMOM CANDIDATE COMPARISON

Evaluated qualitatively against the required axes (real-data evaluation is a **pre-implementation
task**; numbers below are design expectations, not measured):

| Model | Smoothness | Lag | Gradual buildup | Spike sensitivity | Outlier recovery | Open behavior | Thin premarket | Live partial bar |
|---|---|---|---|---|---|---|---|---|
| **A. EMA(vol,3)/EMA(vol,12)** | high | low–med | **strong** | good | good | stable | noisy (floor needed) | needs projection |
| **B. ln(EMA3/EMA12)** | high | low–med | **strong**, symmetric | good | good | stable | noisy | needs projection |
| **C. EMA(RVOL_tod)** | very high | **high** | med | **poor** | slow | inherits RVOL open spike | inherits RVOL | inherits |
| **D. Robust rolling-normalized (median/MAD) + EMA** | high | med | med | good | **strong** | stable | robust with floor | needs projection |

- **C** is the most lagged and inherits RVOL's open-spike distortion — **not recommended**.
- **D** is the most outlier-robust but slightly laggier and more complex.
- **A/B** directly express "recent rate vs slower baseline" and are the most interpretable.

**Recommended primary:** **Model B (log-ratio)** with `fast = EMA(vol,3)`, `slow = EMA(vol,12)`,
`VMOM = ln(fast/slow)`. Zero-centred, symmetric, one clean line, reference line at 0. Provide
Model A (`fast/slow`, reference 1.0) as a display variant since some traders prefer a ratio.

**Optional conventional RVOL:** keep the existing time-of-day RVOL as a separate, clearly
labelled toggle — not the default.

---

## 10. RECOMMENDED VMOM FORMULA AND DEFAULTS

**Formula:** `VMOM_t = ln( EMA_3(volume) / EMA_12(volume) )`, computed on the **1-minute** series.
- Reference line: **0**. Positive = recent rate exceeds the slower baseline (participation
  building); negative = fading; ≈0 = stable.
- **Baseline floor:** `slow = max(slow, FLOOR)` with `FLOOR` in shares (e.g., a per-symbol floor
  derived from the session's median 1m volume × small factor). Document its effect: it prevents
  a thin tape from producing enormous log-ratios. Below the floor → **INSUFFICIENT DATA**.
- **Session handling:** reset EMAs at each session boundary (like RVOL), so premarket never
  seeds the RTH reading. Do **not** mix phases in one EMA.
- **Sensitivity presets:** LOW `(3,20)`, NORMAL `(3,12)`, HIGH `(2,8)` — faster = more responsive,
  noisier. Default **NORMAL**.

**Partial (forming) bar — required behaviour:**
- Historical/confirmed points use **completed** bars only → the confirmed line is stable.
- The forming bar uses the **projected** minute volume (`volumeProjection.ts`) so a 5-second-old
  bar is not compared as if it were a full minute. Show the live endpoint as a **visually
  distinct provisional segment** (dashed), never overwriting the confirmed line.
- **Never** let future data into historical points (the existing RVOL code already enforces
  no-lookahead; reuse that discipline).
- Test at **5/15/30/45/59 s** into the forming bar: the endpoint must move smoothly toward the
  eventual confirmed reading and must not spike purely from the partial-volume artifact.

**Visualization:** one thin neutral line in the existing RVOL pane (or a dedicated sub-pane),
reference hairline at 0, latest value readout, tooltip with current/previous/direction/formula.
Avoid exaggerated autoscale (reuse the "fit visible window + 12% pad + keep reference on screen"
approach already in `chartMath.ts:563-608`, but for VMOM pad around 0).

**Scope:** 1-minute chart only (same gate as today's volume indicators).

**Not authorized:** no trading-entry logic may consume VMOM without separate approval.

**Failure modes to document:** thin premarket (floor → INSUFFICIENT DATA), halt (flat volumes →
VMOM≈0), single-print outlier (EMA damps), forming-bar artifact (projection + provisional
endpoint), denominator floor (documented).

---

## 11. DAILY-CHART ROOT CAUSE

**Confirmed mechanism:** `getDailyChartSeries` = provider daily history **with today replaced by
a premarket-derived candle**:

- `deriveCurrentDayDisplayCandle` returns a bar **only in `PRE_MARKET`** (`dailyCurrentDayCandle.ts:53,66`), built from today's 1m bars (`:82-93`).
- `applyCurrentDayDisplayCandle` **filters out every same-day history bar** and pushes the single derived bar (`:108-113`).

So the count is `dailyBySymbol.length − (#today bars) + 1`. If `dailyBySymbol` is **empty**, the
result is **exactly one candle** while 1m/10m (from the same 1m series) are full.

**Why `dailyBySymbol` can be empty despite full intraday:**
- The `'D'` fetch is gated by `effectiveSupplier` = the **1m history winner** (`:2717-2719`); if it
  is null, `dailySeedNeedsFetch` returns false and the daily fetch is **skipped** (`:2760-2773`).
- The daily request rides the 1m winner and each provider treats daily as best-effort
  (Alpaca/Webull `.unwrap_or_default()`); an empty daily response leaves `dailyBySymbol` empty.
- Only a day snapshot (≤2 bars) or a single live `'D'` bar may exist (`composeDaily :4094-4099`).

**Secondary:** `DAILY_SLOTS = 130` (`panels.tsx:66`) and `resolveViewport` shows the newest
`count` bars, so a 1-bar series renders one candle regardless.

**Recommendation:**
1. When `dailyBySymbol` is empty but intraday history exists, **do not** render a lone derived
   candle as if it were the daily chart — either show an honest "DAILY HISTORY LOADING/EMPTY"
   state, or fetch daily **independently** of the 1m winner (daily is primary-eligible even on
   IEX per `feedEligibility.ts:95-96`).
2. Issue the `'D'` fetch **whenever a symbol is displayed**, not only when the 1m winner is set.
3. During premarket, **append** the derived candle to whatever daily history exists instead of
   replacing same-day bars (or keep provider bars and mark the derived one provisional).
4. Verify Alpaca's 365-day/limit-365 daily window actually yields multi-month history.

**Evidence:** `MarketDataSubscriptionManager.ts:2086-2096,2717-2719,2759-2781,2959-2966`;
`dailyCurrentDayCandle.ts:47-113`. **Files:** manager (daily fetch gate), `dailyCurrentDayCandle.ts`,
`panels.tsx`. **Test:** cold start in premarket with an empty daily buffer must not show 1 candle;
symbol switch and reconnect must repopulate multi-month history.

---

## 12. CHART RESET RECOMMENDATION

**Current behaviour:** default view = newest `maxCandles` bars with right padding
(`chartMath.ts:44-53,65-85`); **FIT/double-click** on 10m/1m = the **entire loaded ET session**
via `latestCompleteEtDateRange` (`CandleChart.tsx:694-716`); AUTO price range = visible
high/low **+ VWAP** ± 7% (`CandleChart.tsx:579-620,680-685`); key levels are render-only.
Pan/zoom is preserved until reset (`:15-17`).

**Why framing looks wrong:** (1) FIT shows a whole session (hundreds of bars) rather than a
readable recent window; (2) AUTO includes session VWAP, which "often sits outside the
high/low of the visible tail" (`:606-608`) and can vertically compress the candles.

**Recommendation:**
- Keep the **default pinned view** (newest N bars + modest right padding) — it is already sane.
- Change **FIT** to a **recent readable window** per timeframe (e.g., DAILY ~120–130, 10m ~120,
  1m ~180–240) rather than the whole session; keep the "fit the loaded session" as an explicit
  secondary action only if wanted.
- Make the **AUTO range exclude VWAP by default** (or include it only when VWAP is toggled on
  *and* clamp its influence), so price action is not compressed.
- Keep 7% vertical pad; consider a small asymmetric pad (a touch more headroom) — **optional**.
- Preserve manual pan/zoom until reset (already true).

**Evidence:** `CandleChart.tsx:694-716,579-620`; `chartMath.ts:44-53,65-85`. **Files:**
`CandleChart.tsx`, `chartMath.ts`, `panels.tsx`. **Test:** per-timeframe FIT snapshot assertions
on visible count and that AUTO range is candle-derived when VWAP is off.

---

## 13. COMPACT L2 / T&S LAYOUT

**Current (lower-row shares, `bottomRowShares.ts:14-21`; `defaultLayout.ts`):**

| Panel | Share | @1280 dock | @1440 dock | @1920 dock | Content floor |
|---|---|---|---|---|---|
| LEVEL 2 | 45% | ≈576px | ≈648px | ≈864px | **300px** (`terminal.css:1928`) |
| T&S | 18% | ≈230px | ≈259px | ≈346px | 118px (`:1620`) |
| RADAR | 37% | ≈474px | ≈533px | ≈710px | 0 (fits) |

**Confirmed issue:** L2 content floor **300px** > L2 panel floor **200px** → internal horizontal
scrollbar when the L2 pane is dragged below 300px; and L2 is simply too wide by default relative
to a tape companion.

**Recommendation (proposal, preserve user resizing):**
- Rebalance lower-row shares toward **L2 ~26% / T&S ~16% / RADAR ~58%** (radar gets the room),
  or L2 ~28% / T&S ~16% / RADAR ~56%. Keep T&S floor 128px; lower the **L2 content floor** from
  300px to ~180–200px by tightening the two size columns (`grid-template-columns: minmax(0,1fr)
  3.8em 1px 3.8em minmax(0,1fr) auto`) and allowing the price columns to ellipsize.
- Keep all essential columns (price, size, cumulative/orders if present); drop nothing.
- Panels are already user-resizable; `RESET LAYOUT` restores canonical.
- Do **not** infer aggression from passive L2 orders (keep L2 non-directional, matching Hammer's
  "arbitrary" colour doctrine; the depth-imbalance panel is optional and must be labelled as
  resting liquidity).

**Evidence:** `bottomRowShares.ts:14-21`, `terminal.css:1921-1955,1620-1629`. **Files:**
`bottomRowShares.ts`, `terminal.css`. **Test:** rendered L2 has no horizontal overflow at 200px;
lower-row widths match the new shares.

---

## 14. SINGLE-EDITOR DESIGN

**Confirmed:** `selectedLevelId` is per-`CandleChart` state (`CandleChart.tsx:398`); three chart
instances each render their own `kl-inspector` (`:2015`), so the same level can show up to three
editors. Nothing in the workspace context shares selection (`WorkspacePanelContext.tsx:79`).

**Recommendation — one workspace-level selection controller:**
- Lift `selectedLevelId` into `DizerWorkspace` (or the panel context) as the single source of
  truth; pass `selectedLevelId` + `onSelectLevel(id|null)` down through `levelProps`.
- `CandleChart` becomes **controlled**: clicking a level calls `onSelectLevel(id)`; the inspector
  renders only in the chart whose instance **owns focus** for that selection, or in **one**
  designated editor surface. Simplest robust rule: render the inspector only in the chart that
  the user last interacted with (track an `editorOwnerChartId` alongside `selectedLevelId`), or
  render a **single** workspace-level inspector anchored to the owning chart.
- The **line remains visible on every chart** (unchanged — levels render on all charts).
- Editor changes already go through `levelActions` → the shared store, so edits synchronize
  everywhere once selection is centralized.
- Preserve keyboard shortcuts, dragging, and ARM.

**Precedent:** Hammer's "Annotations Unique Per Chart" setting shows this is a first-class,
expected behaviour decision — Dizer wants the "shared but one editor" variant.

**Evidence:** `CandleChart.tsx:398,1276-1279,2015`; `WorkspacePanelContext.tsx:79`;
`panels.tsx:122-133`. **Files:** `WorkspacePanelContext.tsx`, `DizerWorkspace.tsx`, `panels.tsx`,
`CandleChart.tsx`. **Test:** selecting a level yields exactly one inspector across three charts;
edits appear on all three; dragging/ARM unchanged.

---

## 15. RADAR VERIFICATION

**Verdict: CORRECT.** Membership = manually-`monitored` tickers ∪ symbols with ≥1 **monitoring**
level (`RadarPanel.tsx:283-287`). `monitoring` is kept in lockstep with `armed`
(`keyLevels.ts:645-650,447`).

- **Disarmed level alone → no row.** `getMonitoringLevels` filters `monitoring`
  (`keyLevels.ts:523-532`); disarming sets `monitoring:false` (`:648`).
- **Armed level → row without `+ADD`.** `getMonitoringSymbols()` is unioned in
  (`RadarPanel.tsx:286`); a transient `NOT TRACKED` entry is synthesized (`:293-305`).
- **Manual tracking independent** of arming (reads `TickerEntry.monitored`, `:284`).
- **Paper positions** shown in the `radar-paper` cell (`:541,613-639`).
- **No duplicates:** `Set` union (`:286`) + `RadarDayStore.add` / `addTicker` reject duplicates
  (`radarDay.ts:204`, `TickerUniverseStore.ts:123`).
- **Genuine quotes only:** `useRadarQuotes` reads `manager.getLatestQuote` (no fabrication).

**Empty-Radar meaning:** the panel is empty when there are **no monitored tickers and no armed
levels**. The disambiguation the user wants already exists (a level that merely *exists* but is
disarmed does not add a row). **No change required**; optionally add a one-line empty-state hint
distinguishing "no tracked tickers / no armed levels".

---

## 16. FULLSCREEN DIAGNOSIS

**Root cause (confirmed):** `getCurrentWindow().setFullscreen()` requires the ACL permission
`core:window:allow-set-fullscreen`. `core:window:default` (included by `core:default`) grants
only **read** queries plus `allow-internal-toggle-maximize` — it does **not** include
`allow-set-fullscreen` (`desktop-schema.json:1422-1425`). The capabilities file grants only
`core:default` + `opener:default` (`capabilities/default.json:6-9`). Therefore the call is
**denied**, throws, and is **silently swallowed** by the `try/catch` in `fullscreen.ts:75-77`.
F11 does nothing.

**Secondary risk:** WebView2/host may intercept F11 before the page (marked **H3**, unconfirmed).

**Recommendation:**
1. Add `"core:window:allow-set-fullscreen"` to `src-tauri/capabilities/default.json`.
2. Add a **toolbar fullscreen toggle** that calls the **same** handler (bypasses keyboard
   delivery entirely) — this is the reliable path the user asked for.
3. Keep F11/Escape; surface a **non-silent** failure (log via `rtLog`) so a denied call is
   visible rather than invisible.
4. **Do not claim native success** — verify on a real Windows build.

**Evidence:** `fullscreen.ts:34,64,102-115`; `capabilities/default.json:6-9`;
`desktop-schema.json:1422-1425`. **Files:** `capabilities/default.json`, `fullscreen.ts`,
`DizerWorkspace.tsx`. **Test:** capability file contains the permission (static test); native
F11 + toolbar toggle verified manually on Windows (**NOT VERIFIED here**).

---

## 17. PERFORMANCE — MEASUREMENTS OR LIMITATIONS

**NOT MEASURED** for: symbol-switch latency, daily fetch latency, T&S/L2 throughput, UI freezes.
No profiler was run; these require the native app under a live feed.

Code-level observations (not benchmarks):
- The manager appends+sorts+`slice` the **entire** 400-print buffer on **every** print
  (`:3940-3942`) — O(n log n) per tick; with hundreds of prints/second this is avoidable work.
- `useRadarQuotes` re-derives the whole quote map on any radar-symbol quote
  (`useRadarQuotes.ts:65-77`) — bounded by radar size, but re-runs per tick.
- T&S recomputes `classifyPrintSide` + `visibleDepthScale` per render over ≤300 rows
  (`TimeAndSalesPanel.tsx:143-150`) — fine, but re-renders on every print.
- RVOL baseline building is `O(bars × sessions × minutes)` once per series (`rvol.ts:521-525`)
  — acceptable, cached per render via `useMemo`.
- Charts are `React.memo`; `key={symbol}` remounts on symbol change (intentional).
- `dailyBars` refresh is identity-guarded per 1m bar (`useTradingWorkspaceData.ts:184-191`).

**Recommendation:** instrument before optimizing (the `countDataRateBoundary`/`rtLog`
infrastructure already exists). Candidates: incremental sorted insert instead of full re-sort;
memoize the radar quote map per (symbolsKey, revision).

---

## 18. PRIORITIZED IMPLEMENTATION PLAN

**P0 — correctness / one-liners (low risk, high impact)**
1. **Fullscreen capability** (`core:window:allow-set-fullscreen`) + toolbar toggle. *(§16, B6)*
2. **Daily history** — don't show a lone derived candle; fetch daily independently; append not replace in premarket. *(§11, B4)*
3. **Single key-level editor** — workspace-level selection. *(§14, B5)*

**P1 — the user's core complaints**
4. **T&S neutral default + significance highlighting** with ALL/SIGNIFICANT modes + LOW/NORMAL/HIGH. *(§5, B1/B2)*
5. **VMOM** as a new, separate indicator (Model B default), with RVOL kept optional. *(§9/§10, B3)*
6. **Chart reset** — recent-window FIT + VWAP-excluded AUTO. *(§12)*
7. **Compact L2/T&S** lower-row rebalance + L2 content floor. *(§13, B7)*

**P2 — data integrity**
8. **Tick dedup** at the provider boundary (validate with a real capture first). *(§6, H1)*
9. **Better Volume** time-of-day baseline option. *(§7)*

**P3 — polish/measure**
10. Performance instrumentation; incremental buffer; radar quote memo. *(§17)*
11. Radar empty-state hint. *(§15)*

---

## 19. REGRESSION TEST PLAN

Deterministic (synthetic, labelled): print classification; adaptive significance thresholds;
burst detection; duplicate/out-of-sequence prints; 1-minute volume aggregation; Better Volume
anomalies; RVOL formulas; VMOM formulas (incl. session resets, floor, INSUFFICIENT DATA);
partial-bar at 5/15/30/45/59 s; session boundaries; daily history (cold start, switch, empty,
reconnect); chart reset per timeframe; radar membership; single-editor selection; fullscreen
capability (static) + state; compact layout (no L2 h-scroll at 200px).

Real-data validation (separate from synthetic): recorded genuine provider captures for T&S
significance thresholds, tick dedup/volume totals, Better Volume flag rate, and RVOL/VMOM
behaviour on a real SPY session. **No live broker execution.**

Existing assets to reuse: `volumeIndicators.test.ts`, `volumeProjectionLive.test.ts`,
`volumeRawScale.test.ts`, `volumePaneScale.test.ts`, `volumeRealSession.test.ts` (390 real SPY
1m bars), `DailyCurrentDayCandle.test.ts`, `DailyRefreshPolicy.test.ts`, `RadarPanel.test.ts`,
`MarketDataSubscriptionManager.test.ts`, `MoomooExecutionIntegrity.test.ts`.

---

## 20. RISKS AND UNRESOLVED QUESTIONS

- **R1:** T&S significance is unvalidated without a real capture; a wrong threshold could hide
  real prints. Mitigation: adaptive percentile + ALL-PRINTS default + user presets.
- **R2:** Tick dedup could drop genuine prints if keyed wrong (Alpaca/Webull `tradeId`, Moomoo
  `sequence`). Must be validated against a recorded reconnect before enabling.
- **R3:** The daily fix must not fabricate history; any "loading/empty" state must be honest.
- **R4:** VMOM projection must never leak future data; confirmed line must stay stable.
- **R5:** Fullscreen ACL fix is confirmed for `setFullscreen`, but WebView2 F11 interception (H3)
  may still require the toolbar toggle as the primary path.
- **R6:** Lower-row rebalance changes the user's saved layout only on RESET; existing saved
  layouts keep their old proportions (validation does not check geometry).
- **Q1:** Are provider prints individual trades or aggregated executions? (Determines whether
  "large print" means one order or a sweep.) **Unresolved — needs provider-record inspection.**
- **Q2:** Does Moomoo's push replay on reconnect, and does its `sequence` monotonically advance
  across reconnects? **Unresolved.**
- **Q3:** Is the installed 0.1.3 build actually the current worktree? (The worktree is heavily
  uncommitted; the installer may not include every uncommitted change.) **Unresolved.**
- **Q4:** Actual native throughput/freeze cause. **NOT MEASURED.**

---

*End of audit. No code was changed, no installer built, nothing committed or pushed.*
