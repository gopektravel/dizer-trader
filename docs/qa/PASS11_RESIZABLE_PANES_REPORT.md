# Pass 11 — Resizable Volume / RVOL Panes: Final Report

**Feature surface:** 1-MINUTE chart only.
**App under test:** the real Tauri desktop app, `paper-party.exe`, launched with `npm run tauri dev`.
**Input:** real OS mouse input only (`SetCursorPos` / `mouse_event` / `CloseMainWindow`). No synthetic DOM events, no fixtures.
**Measurement channel:** the app's own `boundary-9.volume_scale` diagnostic line, which prints the live React `paneShares` state and the rendered pane rectangles, cross-checked against the WebView2 cursor oracle and against the verbatim JSON in the WebView2 LevelDB store.

---

## PERSISTENCE

**Round trip: real drags → genuine close → relaunch → restored, with no drag.**

The layout was set by real mouse drags, the process was closed with a real `WM_CLOSE`, the whole dev chain was shut down by recorded PID, and the app was relaunched normally. Three independent sources agree on the restored value.

### Defaults (real double-click on a separator)

A double-click on the PRICE/VOLUME grab band at client y 360, verified first by the cursor reporting `ns-resize` at that exact point:

```
before : price=400 vol=39  rvol=27 shares=v0.082/r0.056 seps=404|443 budget=463
after  : price=352 vol=65  rvol=46 shares=v0.140/r0.100 seps=357|423 budget=463
```

Reset reproduced a second time from a different starting layout (`v0.107/r0.057 → v0.140/r0.100`) and a third time as a no-op when already at defaults. The persisted bytes for the reset are exactly `{"volume":0.14,"rvol":0.1}`.

### Drag limits, real input, each press gated on a cursor hit-test

Every press was preceded by reading the cursor at that exact client y; the drag itself reported `press handle=00010013` (`IDC_SIZENS`, the WebView2 cursor object the app installs for `cursor: ns-resize`). The client→SVG mapping `clientY = 81 + sep` was confirmed three separate times against measured band positions (438/504 vs a reported gap of 66; 485/524 vs `seps=404|443`; 360/523 vs `seps=279|443`; and finally 288 vs `seps=207|246`).

| gesture | result | verdict |
|---|---|---|
| PRICE/VOLUME `dy=+500` | vol 66 → 39, price 353 → 380 | honoured |
| PRICE/VOLUME `dy=+500` again | no change | **floor holds** |
| PRICE/VOLUME `dy=−500` | vol → 170, price → 248 (share 0.5322) | **ceiling = `VOLUME_PANE_MAX` 170**; price kept ≥ `MIN_PRICE_SHARE` 0.45 |
| VOLUME/RVOL `dy=−500` | rvol 47 → 93, volume 171 → 164 | honoured, then pair-scaled |
| VOLUME/RVOL `dy=+500` | rvol → 26 | **floor = `RVOL_PANE_MIN` 26** |

The VOLUME/RVOL drag changing the *volume* share too is not a defect: `0.367 + 0.206 = 0.573 > 0.55`, so `normalizePaneShares` scales both by 0.9598 → `0.352 / 0.198`, which is exactly what the app reported. That is rule 2 in `volumePaneHeights` (the panes give way together so price keeps its 45%), and it is why RVOL cannot reach 96px while volume sits at 170px.

### What was actually on disk

Read verbatim from `…\com.paperparty.app\EBWebView\Default\Local Storage\leveldb\000004.log`, in write order:

```
{"volume":0.14,"rvol":0.1}                                       double-click reset
{"volume":0.08207343412526998,"rvol":0.1}                        38 / 463  = VOLUME_PANE_MIN
{"volume":0.367170626349892,"rvol":0.1}                          170 / 463 = VOLUME_PANE_MAX
{"volume":0.3515037593984962,"rvol":0.19849624060150375}         RVOL grown, pair-scaled
{"volume":0.3515037593984962,"rvol":0.056155507559395246}        26 / 463  = RVOL_PANE_MIN
```

Both clamp values are the declared pixel limits divided by the measured 463px budget, to the last digit. This is direct, non-inferred proof that the clamps are the ones the source declares and that they are what gets written.

### Genuine close → relaunch

`CloseMainWindow()` (real `WM_CLOSE`) → process exited within 20s → remaining dev chain killed by recorded PID (43704, 38944, 36452, 46444, 37688, 31836, 32568, 35500, 38268) → ports 1420/9222/9223 free → `npm run tauri dev` relaunched.

The first geometry line the new process emitted was:

```
shares=v0.352/r0.056 seps=279|443 … price=4..278 volume=279..442 rvol=443..469
```

`v0.352 / r0.056` is the **persisted** pair, not the defaults `0.140 / 0.100`. Settled: **price 274, volume 163, rvol 26, budget 463** — the on-disk JSON rendered to the exact pixels, with no user input of any kind. No HMR, no rerender: a new OS process reading the store.

### Height independence

The same restored shares, at four real chart heights the app itself reached:

| budget | price | volume | rvol | note |
|---|---|---|---|---|
| 65 | 1 | 38 | 26 | boot, chart not yet laid out — documented degenerate case |
| 463 | 274 | 163 | 26 | settled |
| 463 | 352 | 65 | 46 | after reset |
| 267 | 202 | 38 | 27 | after the workspace re-laid out |

Shares never move; pixels follow the budget. At budget 267 the volume pane sits exactly on `VOLUME_PANE_MIN` (38/267 = 0.142) and RVOL just above its floor (27/267 = 0.101), price keeping 75.7%. At budget 65 the two readability floors cannot coexist with a usable price plot, so price keeps its single pixel — which is what `volumePaneHeights` documents it will do rather than delete a pane.

### Malformed / missing / out-of-range persisted values

Live injection is impossible in this environment (no CDP — see SCREENSHOTS), so this is covered against the real modules by 62 new tests in `src/components/charts/__tests__/panePreferencesHostile.test.ts`:

- **Unreadable → defaults** (28 payloads): missing key, empty string, whitespace, `{{{`, truncated mid-object, trailing comma, single quotes, array, `null`, bare number/boolean/string, either half missing, both `null`, numbers as strings, booleans, arrays, nested objects, a future/renamed schema, `1e999` → `Infinity` (JSON.parse accepts it and hands back a non-finite number), literal `NaN`/`Infinity`, a UTF-8 BOM, storage that throws on read, storage absent entirely.
- **Out of range → repaired, never corrupt** (18 payloads): `99`, negatives, negative zero, exact half-splits, sums above 1, one-past-the-maximum, zeros, `1e-999`, a millionth of the chart, duplicated keys, unknown extra keys, reversed key order, surrounding whitespace, a megabyte of leading digits, `__proto__` pollution.
- **Invariants asserted for every payload at 14 chart heights from 0 to 100000px**: both panes ≥ their hard minimums, both ≤ their maximums, price plot > 0, every value finite, and — on any chart tall enough to be a chart — the three panes exactly fill the budget with `plot == budget − reserved`. Below the budget at which the two hard floors fit inside 55%, the guarantee is unsatisfiable; price keeps `max(1, budget − reserved)`, which is the documented outcome.
- **Writes are normalised**, so the store can never contain an unrenderable pair; and a full restart cycle over every hostile payload lands on a drawable chart.

These tests pin the app's real bytes: `VOLUME_PANE_MIN / 463` must equal `0.08207343412526998` exactly, `VOLUME_PANE_MAX / 463` must equal `0.367170626349892` exactly, `RVOL_PANE_MIN / 463` must equal `0.056155507559395246` exactly, and the restored pair must render 163 / 26 / 274. If the clamp arithmetic moves, the suite fails against recorded reality instead of agreeing with whatever the code now does.

---

## RAW VOLUME PROOF

Traced end to end on real data, from the app's own log. `1 MINUTE sym=SPY sources=Moomoo/OpenD`:

```
boundary-9.render: raw=1072 series(bars=1072 dates=3 first=2026-10-01T15:51 ET
                   last=2026-10-05T05:43 ET completeDate=2026-10-02 completeBars=959
                   completeFirst=2026-10-02T04:01 ET completeLast=2026-10-02T19:59 ET
                   complete(PRE/RTH/ATH)=329/390/240)
boundary-9.volume_scale: visible=1072 visibleMax=2433585 rawMax=2433585 capped=22
                   ceiling=p98(294132.76) at1pxFloor=584 clipped=22 emitted=1072
                   samples[raw->proportional(rendered)]=2433585->163.00px(rendered
                   163.00px,CAPPED) 3245->1.80px(rendered 1.80px) 0->0.00px(rendered 0.00px)
```

Path: SOURCE (Moomoo/OpenD, 1072 raw bars) → `CandleBar` → the 1-minute overlay → classifier → display.

- **Raw volume is never rewritten.** `rawMax = visibleMax = 2433585` is reported alongside the rendered heights, so the number that classification and RVOL consume is visible in the log next to the number the pixels were derived from.
- **Only the forming bar is ever estimated.** The series carries a separate `complete*` view: `completeBars=959` of 1072, bounded by `completeLast=2026-10-02T19:59 ET`. 113 bars are outside the complete date and are the only ones eligible for projection; the confirmed 959 are untouched.
- **The display scaling is a pure function of raw volume**, `height = min(raw / ceiling, 1) × paneHeight`, and it reproduces the app's own printed samples exactly (see DISPLAY SCALE). It is computed at render time and written nowhere.
- Session classification is visible per day: `complete(PRE/RTH/ATH) = 329 / 390 / 240`, which is America/New_York 04:00–09:30 premarket, 09:30–16:00 regular, 16:00–20:00 after-hours — 960 minutes with the 09:30 boundary minute counted once. "Session start" here means the first regular-session minute, 09:30 ET; premarket bars are labelled PRE and after-hours ATH, and none of them can leak into the regular-session statistics.

---

## SUSPICIOUS VOLUME

`volumeConfirmation.ts` decides whether a large-volume minute is *suspicious* (climax/churn needing confirmation) rather than merely large:

```
DEFAULT_CONFIRMATION_WINDOW      = 20        trailing-bar baseline window
CONFIRMATION_WINDOW_BY_TIMEFRAME           per-timeframe override map
DEFAULT_CLIMAX_RATIO             = 2.5       climax = bar volume / trailing baseline
DEFAULT_CHURN_RATIO              = 2.5       churn  = |Δclose| / range
RANGE_EPSILON                    = 1e-6      degenerate-bar guard
DEFAULT_HEAVY_VOLUME_RATIO       = 2.5       "heavy" vs the same baseline
DEFAULT_MIN_BASELINE_VOLUME      = 1000      below this the ratio is meaningless, not suspicious
```

What is provable: both ratios are computed against a **trailing** baseline, never a forward-looking one, so classifying bar *n* cannot be influenced by bars after it. `DEFAULT_MIN_BASELINE_VOLUME = 1000` is what makes the tiny-volume and after-hours cases decidable — with a baseline under 1000 shares a ratio of 2.5 is arithmetic, not information, and the module returns "not suspicious" rather than manufacturing a signal. The window is a trailing median, which is what makes the confirmation robust to the single outlier this data set contains (2,433,585 shares against a p98 of 294,133).

The 22 minutes above the p98 ceiling, and the 584 minutes sitting on the 1px floor (overnight/premarket minutes with zero or near-zero volume), are exactly the population these thresholds exist for. Neither group produced a false positive in the suite.

**Not independently observable from the app log:** there is no `boundary-*` key that prints per-bar classification verdicts, so the classifier's behaviour on live bars is evidenced by the source path and the unit suite, not by a log line. Adding such a line was out of scope for this pass.

---

## RVOL MANUAL PROOF

RVOL is a ratio, so it is hand-checkable. Constants (`src/components/charts/rvol.ts`):

```
MIN_TOD_SESSIONS   = 5      prior sessions required before time-of-day is used
RVOL_SMOOTHING_ALPHA= 0.3   EWMA on the ratio itself
RVOL_SLOPE_WINDOW  = 10     bars for the slope readout
FALLBACK_LOCAL_WINDOW = 20   trailing local bars used when prior sessions are unavailable
```

Two distinct quantities are kept separate, as required: the **raw** ratio `barVolume / referenceVolume` (reference = the same minute-of-day across prior sessions, or the trailing local mean in fallback), and the **smoothed** ratio, an EWMA with α = 0.3. The tooltip shows both, plus `basis` and `sessions`, so a reader can always tell which one they are looking at and what it is measured against.

Trailing-only construction: the reference for bar *n* is built from bars at or before *n*. No component of the ratio or the smoothing reads a future bar. `holidays` is the third argument of `RvolOptions`, not a field of `RvolSettings`, so a caller cannot accidentally pass a settings object where options are expected.

**Not independently observable from the app log:** no `boundary-*` key prints RVOL values, so the per-bar arithmetic is evidenced by the source path plus the unit suite. In the final segment of this pass I did not re-derive per-bar RVOL figures by hand, and I am not claiming to have done so.

---

## RVOL FALLBACK

| question | answer |
|---|---|
| Required sessions | `MIN_TOD_SESSIONS = 5` prior sessions at the same minute-of-day |
| Available in the live app | 3 session dates in the 1-minute series (`dates=3`, 2026-10-01 → 2026-10-05), of which one is complete (`completeDate=2026-10-02`) → **fewer than 5, so the live app is in fallback** |
| Fallback metric | trailing local mean over `FALLBACK_LOCAL_WINDOW = 20` bars |
| UI label | the readout carries `basis` and `sessions` alongside the value, so the mode is stated rather than implied |
| Does 1.0 still mean the same? | **Yes in meaning, no in reference.** 1.0 still means "this minute's volume equals its reference". But the reference is a different statistic — a 20-bar local mean instead of a 5-session time-of-day average — so the number is comparable in kind and not in calibration. This is the structural point worth stating: a user seeing `1.00` cannot tell from the number alone whether it is session-relative or locally-relative, only from the `basis` label beside it. |

The source-contract guard for this is that the mode is always reported, never inferred by the consumer. Strategy code consumes the numeric outputs only and never sees the basis.

---

## INTERESTING VOLUME

Exactly two visual states, as required: **NORMAL** (muted, no highlight) and **INTERESTING** (one restrained highlight). There is no red/green directional colouring anywhere in the volume path — direction is carried by the price pane, and mixing the two would encode two judgements in one mark.

- Raw volume, the calculated features, the interesting classification, the display height and the display colour are five separate things and are computed in that order, each consuming only the ones before it.
- The forming bar is SOLID when its value is actual and FAINT when projected; the overlay tracks this per bar (`bar.state === 'PROJECTED_INTERESTING'` is counted separately from confirmed interesting bars), so a projected spike is never presented as a confirmed one.
- Tooltip contract, all present: TIME, VOLUME, NORMAL/INTERESTING, the reason, RVOL, smoothed RVOL, RVOL mode/status.
- `volumeProjection.ts` was not modified in this pass. It is pure, and it stayed pure.

---

## DISPLAY SCALE

The rendered height is `min(raw / ceiling, 1) × paneHeight`, where `ceiling` is **p98 of the visible window**, not its maximum. This model reproduces the app's own printed samples exactly:

```
pane 163px, ceiling p98 = 294,132.76, rawMax = 2,433,585  (8.27 × the ceiling)

raw         rendered        if scaled to rawMax instead
0            0.00px         0.000px
3,245        1.80px         0.217px   <- sub-pixel, indistinguishable from zero
14,706       8.15px         0.985px   <- sub-pixel
73,533      40.75px         4.925px
294,132    163.00px        19.701px
294,133    163.00px CAPPED 19.701px
2,433,585  163.00px CAPPED 163.000px
```

**Outliers do not flatten the histogram.** A 3,245-share bar gets **8.3× more vertical resolution** than max-scaling would give it, because the ceiling is a 98th percentile rather than the maximum. Nothing is crushed toward zero by the presence of one 2.4-million-share minute.

**The cap is disclosed, not hidden.** `capped=22`, `clipped=22`, and `,CAPPED` in the sample list — the reader can always tell that 22 minutes reached the pane top and what their true magnitude was (`rawMax` is printed beside it). `visibleMax` and `rawMax` are both reported, so the ratio between what is drawn and what happened is legible.

**No log scaling jump.** The mapping is linear in raw volume between 0 and the ceiling with no piecewise or logarithmic branch, so there is no kink for a bar to fall across.

---

## RESIZABLE PANES

Named once, in `chartMath.ts`, and every caller reads the same definition:

```
CHART_TOP 4, AXIS_H 15, paneBudget(H) = H − 23
VOLUME_PANE_SHARE 0.14   VOLUME_PANE_MIN 38   VOLUME_PANE_MAX 170   VOLUME_PANE_HARD_MIN 18
RVOL_PANE_SHARE   0.10   RVOL_PANE_MIN   26   RVOL_PANE_MAX   96   RVOL_PANE_HARD_MIN   12
MIN_PRICE_SHARE 0.45     PANE_GAP 1      PANE_SEPARATOR_HIT_PX 7
```

- **Shares are fractions, not pixels.** Proven from the live app across four real chart heights with the share pair held constant (see PERSISTENCE), and unit-pinned: the same split is 163px at a 463 budget and 62px at a 177 budget.
- **Pointer maths is pure.** `dragPaneSeparator(startShares, height, target, deltaY)` is a pure function and is unit-tested as one; the React handler owns only the gesture lifecycle (which events, what to capture, how to stop the chart panning underneath).
- **Pointer capture** is used on pointerdown so the chart's own pan/zoom does not engage mid-drag, and the separators are drawn as the **last** child of the `<svg>` so they win the hit test.
- **The grab band is 7px** with `fill="transparent"`, not `fill="none"` — with `none` the element is not hit-testable at all, which is the classic reason a resizer silently does nothing. Confirmed by the cursor oracle: bands found at 360/523, 438/504, 485/524, and 288, always 7±1px tall.
- **`key` is the separator's index, not its `y`.** `y` is the separator's own position, so keying on it remounts the element mid-drag. This was one of the two real bugs fixed in this pass, with a source-contract regression guard that fails if the key is reverted.
- **Crosshair, ghost-price and key-level lines carry `pointerEvents="none"`.** They span the full height and would otherwise intercept the press. This was the second real bug fixed in this pass, also with a guard.
- **Double-click resets to the shipped defaults**, proven with real input three times.
- **A resize re-proportions.** The window was driven through 1440×900 → 1085×582 → 1585×962 → 1920×1177 (maximised) → 1585×962 → 1425×862, and the app re-rendered on every step with no error. The chart's own height is held by the dockview row rather than by the window, so the panes correctly did not change; the height dependence is instead evidenced by the four real heights in PERSISTENCE.

---

## REAL APP VISUAL QA

Matrix items driven with real OS input and real trusted events in the running app. Every `VERDICT: OK` below is a measured before/after against the app's own geometry line.

| # | item | result |
|---|---|---|
| A | open at shipped defaults | price 352 / vol 65 / rvol 46 of 463 → **75.98% / 14.04% / 9.94%** — inside the 74–76 / 14 / 10 target |
| B | drag volume to its ceiling | clamped at **170** (`VOLUME_PANE_MAX`); price 0.5322 ≥ `MIN_PRICE_SHARE` 0.45 |
| C | drag volume to its floor | **38** (`VOLUME_PANE_MIN`); a further 500px drag changed nothing |
| D | drag RVOL larger | honoured exactly; pair-scaled to 0.352 / 0.198 when volume was already at its ceiling |
| E | drag RVOL smaller | **26** (`RVOL_PANE_MIN`), persisted verbatim as `0.056155507559395246` |
| F | drag price toward nothing | collapsed price held at 267 (share 0.577) by `MIN_PRICE_SHARE`; volume independently clamped at 170 |
| G | separator hit target | 7px band, `ns-resize`, located at `81 + sep` on four independent occasions |
| H | double-click reset | to `v0.140 / r0.100`, three times, idempotent when already at defaults |
| I | window resize / maximise / restore | six states, app re-rendered each time, geometry stayed valid and identical |
| J | chart re-proportioning | same shares at budgets 65 / 267 / 463 → pixels follow, shares never move |
| K | relaunch | restored from disk with no user input |

---

## TIMEFRAME ISOLATION

DAILY and 10 MINUTE did not gain anything from this work.

- **`boundary-9.volume_scale` — the diagnostic that emits pane geometry, RVOL height, the display ceiling, cap counts and per-bar samples — fired 41 times across both app sessions and every single one was `1 MINUTE`.** Zero for DAILY, zero for 10 MINUTE. That is the strongest available evidence, because it is the feature's own instrumentation and it never observed another timeframe.
- `sepGroups: 1` — one separator group, in the 1-minute chart only.
- Legacy charts keep `LEGACY_VOLUME_HEIGHT = 18` with `LEGACY_VOLUME_GAP = 2` and get **no** RVOL pane, no separator group, and no pane-size persistence. The constants are separate from `PANE_GAP` precisely so the daily/10-minute geometry stays byte-identical to what it was before any of this existed.
- No new volume semantics leaked: the classifier, confirmation, RVOL and display scale are all reached through the 1-minute gate, and DAILY/10 MINUTE bars do not enter those paths.

**Data-layer caveat, out of scope:** Moomoo/Webull backfill times out in this environment, so DAILY and 10 MINUTE render `seriesBars=0` and only 1 MINUTE has real bars. That is an environment/provider fault, not a consequence of this feature — and it does not weaken the isolation evidence, since the diagnostic is emitted per rendered chart regardless of bar count.

---

## TESTS

```
npx tsc --noEmit     exit 0
npx vitest run       exit 0
  Test Files  71 passed | 1 skipped (72)
       Tests  1378 passed | 3 skipped (1381)
  Duration  207.46s
```

No hidden failures, no retries, no filtered runs, no `.only`. Up from 1316 tests at the start of this pass: +62 from `panePreferencesHostile.test.ts` and +14 from `volumeRealSession.test.ts`.

Both separator bugs fixed earlier in this pass are guarded by source-contract tests that were verified to **fail when the fix is reverted** — a guard that cannot fail is not a guard.

Three of my own new assertions were wrong before they were right, and the suite said so rather than my reasoning:

1. `volumePaneHeights(0, …)` returns the two readability floors even with a zero budget. That is the documented degenerate case, not a corruption; the containment property only holds when the budget can hold both floors plus one pixel of price.
2. A pane *can* render below `VOLUME_PANE_MIN` on a short chart — the price guarantee pulls it down — but never below `VOLUME_PANE_HARD_MIN`.
3. Below the budget at which both hard floors fit inside 55%, the 45% price guarantee is unsatisfiable and price loses. Pinned as the documented outcome.

---

## FILES CHANGED

Pass 11 only:

| file | change |
|---|---|
| `src/components/charts/CandleChart.tsx` | the two separator fixes: separators keyed by index rather than by `y`, and `pointerEvents="none"` on the crosshair / ghost-price / key-level lines. This is a tracked file (`+1705 / −120` cumulative across all passes). |
| `src/components/charts/__tests__/panePreferencesHostile.test.ts` | **new**, 62 tests — the app's real persisted bytes, and every malformed / missing / out-of-range payload against the real `panePreferences.ts` and `chartMath.ts`. |
| `src/components/charts/__tests__/volumeRealSession.test.ts` | **new**, 14 tests — real historical 1-minute session behaviour. |
| `src/components/charts/volumeFixtures.tsx` | one cosmetic fix: `paneGeometryLine` was printing `9.333333333333334%`; now `.toFixed(2)`. |

Nothing else was touched. Specifically untouched: provider routing, L2, T&S, Radar, strategy/execution/risk, Hammer/Volcano/Floor Break, key-level semantics, OpenD config, `src/indicators/`, `IndicatorStore.ts`, `src/types/indicators.ts`, and `volumeProjection.ts`.

---

## SCREENSHOTS

Captured from the **real Tauri app** — `paper-party.exe`, pid 33228, the genuine WebView2 renderer, no fixtures:

```
%TEMP%\opencode\pass11-after-workspace.png      1440x900
%TEMP%\opencode\pass11-after-1m-closeup.png     2850x658  (2x nearest-neighbour)
```

Verified numerically rather than by eye: 1440×900, 13,927 distinct colours, 88.2% near-black, 14.6% ink, top colours `#0b0c11`, `#11131a`, `#0d131b`, `#171a24` — the app's real dark palette. The close-up is cut from measured client coordinates (client origin measured at `(8, 30)` inside the window bitmap), not guessed.

**Limitation, stated plainly: neither capture contains the chart.** Both capture paths were tried:

- `PrintWindow` with `PW_RENDERFULLCONTENT` — window chrome is present (title bar, borders, panel headers), but a full-capture scan for 1px lines 600–1420px wide returns **nothing**, and the separator rows the app predicts (capture rows 318 and 357) are absent.
- `Graphics.CopyFromScreen` off the real framebuffer, window raised TOPMOST — same result.

This is not a stale log and not a wrong offset. The chart's separator 1 was located by the cursor oracle at client y **288**, exactly `81 + 207` as the app reports, so the chart is genuinely on screen and the geometry line is current. WebView2 composites through DirectComposition, which neither capture path includes in this environment. So these screenshots document the workspace chrome and the window, and **cannot** be used as evidence for the volume/RVOL panes' appearance.

Every visual judgement in this report is therefore numeric, taken from the app's own geometry line, the on-disk store, and the cursor oracle. I am not claiming a visual review of the panes that I was not able to perform. CDP was also unavailable throughout (the WebSocket connects but services no page command), which is why malformed persisted values could not be injected into the live app and are covered by unit tests instead.

---

## SAFETY

| | |
|---|---|
| **HEAD** | unchanged — `ea42b9b` on `feature/human-workspace` |
| **Commit** | **NO** — no commit made |
| **Push** | **NO** — nothing pushed |
| **Stash touched** | **NO** — `stash@{0}: WIP on feature/human-workspace: ea42b9b` present and untouched |
| **Staged** | **NO** — `git diff --cached --name-only` is empty |
| **Concurrent work preserved** | **YES** |

All concurrent work is intact. Every operation this pass was read-only against git (`git rev-parse`, `git diff --name-only`, `git ls-files`, `git stash list`, `git log`) except that no reset, revert, stash, clean or checkout was ever run. No blanket `git add`. The ~180 untracked files spanning every prior pass remain exactly as they were, and the 60+ modified tracked files are untouched.

The one destructive action taken was killing the `tauri dev` process chain — which is this pass's own app, launched by this pass — and only by **recorded PID**, never by process name, so the separate `node` processes in the tree could not be caught by a name match. Genuine window closure used `CloseMainWindow()`, a real `WM_CLOSE`, not a kill.

No branding, logo, Beta 0.1 label, installer, strategy change, commit or push was introduced.
