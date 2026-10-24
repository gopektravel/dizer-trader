# BETA 0.1.7 — Performance, Volume, VMOM & Radar

Honest status. Nothing below is claimed without the mechanism or the test that supports it.
Native-only items are marked **UNVERIFIED (needs the installed app)**.

---

## 1. WHAT CAUSED THE REMAINING LAG (and what was changed)

Beta 0.1.6 made the crosshair imperative (rAF + direct SVG attribute mutation). The crosshair
itself was already cheap. The remaining lag had a different root cause:

### 1.1 Key-level and paper-stop drag wrote the store on EVERY pointermove

`CandleChart.onPointerMove` called `onUpdateLevelPrice(...)` / `onUpdatePaperStop(...)` inline
on every move. A 1000 Hz mouse therefore issued up to **~1000 store mutations per second**;
each mutation notified every subscriber and re-rendered the whole workspace (three charts +
Radar + panels).

**Fix (measured by construction, not by a frame counter):** drag commits are now coalesced into
a single `requestAnimationFrame` and skipped when the snapped price has not changed.

- `scheduleDragCommit()` stores the pending `{id, price}` / `{legId, stopPrice}` in a ref and
  schedules one frame.
- The frame flushes **at most one commit** and drops it when `price === lastCommitted`.
- A press that never moves writes **nothing** (the no-op guard is seeded with the current price
  at pointer-down).
- The queued frame is cancelled on unmount.

Effect: store mutations during a drag drop from "one per pointer event" to **at most one per
painted frame (≤60/s)** and often **zero** between ticks. The level line still follows the
pointer because the committed price *is* the line position and a frame is the paint interval.

Test: `src/components/charts/__tests__/dragCommitPerf.test.ts` pins all five properties.

### 1.2 Crosshair — kept, verified

The rAF + imperative crosshair from 0.1.6 is **preserved, not replaced**. `dragCommitPerf.test.ts`
also asserts it is still imperative (coalesced rAF, direct `setAttribute`, no per-move React
state) so a later refactor cannot quietly revert it to a per-move re-render.

### 1.3 Fullscreen felt slow — it awaited IPC before repainting

`useFullscreenHotkeys` waited for `setFullscreen()` to resolve before updating the UI state, so
the toggle only repainted after a full IPC round-trip.

**Fix:** optimistic update + in-flight guard.
- The UI state is set **immediately** (before the await) so the toggle repaints on the same frame
  as the keypress.
- A failed call **reverts to the last confirmed value** (`confirmedRef`) so a rejection never
  leaves a false fullscreen indicator.
- `inFlightRef` ignores a second request while one is in flight, so a fast F11-F11 cannot issue
  two concurrent `setFullscreen` calls where "last to resolve" wins.

Test: `src/platform/__tests__/fullscreen.test.ts` (`fullscreen responsiveness (Beta 0.1.7)`).

### 1.4 What was NOT measured

No FPS counter, no React Profiler commit-count, and no pointer-to-visual latency number is
reported, because those require the **installed Windows app** with a live feed. **UNVERIFIED.**

---

## 2. RAW VOLUME — VERIFIED BY PIPELINE AUDIT (no external reference available)

The raw-volume pipeline was traced end to end:

```
provider prints ──▶ per-provider tradeId dedupe ──▶ applyTradeToFormingMinute ──▶ 1m bar.volume
                     (Alpaca, Webull)                (accumulates size)          (REAL)
```

Findings:
- **Deduplication:** Alpaca and Webull apply a provider-native `tradeId` deduper
  (`tradeDedup.ts`). Moomoo emits no `tradeId` and the deduper is deliberately not applied there
  (documented), so no false dedup. No double-counting path found.
- **Forming-bar volume:** `applyTradeToFormingMinute` accumulates `last.volume + size` only when
  the minute was composed from trades. When the minute matches a HISTORICAL bar it updates
  OHLC but **not** volume, so live prints cannot double-count a historical bar's volume.
- **Projection is never merged:** `actualVolume` (real) and `projectedVolume` (estimate) are
  separate fields; the chart draws them as separate rects; `volumeProjection.ts` never writes a
  bar's `volume`.

**What could not be verified:** an external reference (TradingView / Thinkorswim) comparison of
actual 1-minute volume. No synchronized capture is available in this environment.
**UNVERIFIED (needs a real synchronized reference).**

---

## 3. BETTER VOLUME — how it works now

- **Normal bars:** gray (`rgba(148,163,184,0.62)`).
- **Abnormal bars:** one highlight family, cyan (`rgba(56,189,248,0.85)`). No red/green.
- **Bar height** is proportional to the bar's own raw volume on a shared 98th-percentile display
  ceiling; the highlight changes `fill` only, never geometry.
- **Forming bar:** real volume solid; the projected remainder is a faint, dashed extension that
  is never merged into the real bar.

### New in 0.1.7 — time-of-day-aware (session) baselines

The old baseline was a single trailing 20-bar window, so the first regular-session bars were
compared against thin pre-market bars and flagged as "heavy" **every morning** — noise, not an
event. The classifier now keeps a **separate trailing window per session phase**
(PRE_MARKET / REGULAR / AFTER_HOURS), so a regular bar is compared only against regular bars.

- A heavy regular open is **not** flagged against a thin pre-market.
- The opening minutes are **WARMUP** until `minSessionBars` (10) same-session bars exist — the
  classifier refuses rather than comparing against a handful of thin bars.
- A genuine intra-session spike is still flagged.
- Session baselines are **off by default** (backward compatible); the wiring turns them on.

Tests: `src/components/charts/__tests__/sessionVolumeBaseline.test.ts`.

---

## 4. VMOM — redesigned from a squiggle to a sustained-trend readout

### Why the old line was noisy

V1 was `ln(EMA_fast / EMA_slow)`. Smooth, but **not robust**: a single spike raises the slow EMA,
and once the fast EMA decays the ratio reads below 1 and the indicator calls a quiet tape
"FADING". It also updated every bar, so it squiggled.

### V2 design

- Compares the **MEDIAN** of a short recent window (6 bars) against the **MEDIAN** of a longer
  baseline window (20 bars). A median is unmoved by an outlier, so a single spike cannot flip it.
- Plotted value is `ln(ratio)` (symmetric around 0).
- **Persistence:** the committed state flips only after `persistBars` (3) consecutive candidate bars.
- **Hysteresis:** a flip additionally requires the ratio to clear `threshold + hysteresis`
  (12% + 6%), which stops the state flapping on a borderline ratio.
- **INSUFFICIENT** below `minBars` (20) — no fabricated verdict.
- The forming bar produces only a **provisional** endpoint and never rewrites confirmed history.

### It is now actually rendered

V2 was computed in 0.1.6 but the chart still drew V1. The chart now renders **V2** and labels the
**state** (`VMOM BUILDING` / `STABLE` / `FADING`) — the meaningful output — with restrained
state colours (cyan / muted / amber; the word is always present so colour is never the only
carrier).

Tests: `src/components/charts/__tests__/vmomV2.test.ts` — gradual rise → BUILDING; gradual fall →
FADING; **single spike does not flip**; flat → STABLE; insufficient → INSUFFICIENT; a noisy
series flips ≤4 times across 60 bars; hysteresis holds a borderline series.

---

## 5. RADAR — readability without wasting space

- **Ticker** 10.5px → **14px**; **LAST** 10.5px → **13px**; **STATE** 7px → **11px**;
  **LEVELS summary** 13px → **14px** (brighter); supporting text 10px → 11-12px.
- Row padding 3px/6px → **8px/10px**; header labels 7.5px → 10px, brighter.
- **DAY RANGE is unchanged and small** — still a 30px track, 4px tall, a 3px marker. It was
  deliberately *not* enlarged, widened, or carded.
- **ARMED is now the primary status** when a symbol has ≥1 armed key level, even when it is not
  manually tracked. The tracked / not-tracked distinction is preserved: it is still on the TRK
  checkbox and in the row tooltip, and the deprecated ticker-level `armed` flag still has zero
  effect.

Tests: `src/components/panels/__tests__/RadarPanel.test.ts` (ARMED primary; NOT tracked still
shows ARMED; TRACKED without armed levels still shows TRACKED; deprecated flag still ignored).

---

## 6. FULLSCREEN / F11 / ESCAPE

Behaviour (logic pinned by tests, native behaviour **UNVERIFIED**):

| Action | Result |
|--------|--------|
| F11 | toggles fullscreen |
| F11 again | exits |
| Escape | exits when fullscreen and nothing else consumed the key |
| Toolbar button | toggles, shares one code path with F11 |
| Escape in the ticker overlay | closes the overlay, does **not** leave fullscreen (defaultPrevented) |
| Focus in a text field | F11/Escape left alone |

Responsiveness fix in §1.3. Native timing/consistency needs the installed app.
**UNVERIFIED (needs the installed app).**

---

## 7. AUTOMATIC 1% RISK — strict cap fixed

The 0.1.6 rule was `Math.max(1, round(equity * 0.01))`, which spent **$1 on a $75 account** —
1.33% of equity, silently exceeding the intended budget.

**Fix:** `autoRiskBudgetForEquity(equity)` = exactly 1% of equity rounded to the nearest cent,
with a 1-cent floor only to avoid a non-positive risk. `$75 → $0.75`, `$50 → $0.50`.
This is now the single source of truth used by the engine AND the Paper panel label.

Existing positions are never resized: each lot captures its risk at ITS entry.

Tests: `src/paper/__tests__/autoRisk1pct.test.ts` (12 tests incl. strict-cap and sub-dollar).

---

## 8. PRESERVED FUNCTIONALITY

Three permanent charts, ticker entry, key-level create/edit/drag, ARM/DISARM, setup permissions,
paper execution, chart-draggable stops, 4R/10R management, EOD flatten, Level 2, T&S, Radar,
chart reset, hotkeys, workspace persistence, premarket monitoring — all covered by the existing
suite (1912 passing). Toolbar buttons H-LINE / RESET LAYOUT / FULLSCREEN / PAPER unchanged.

---

## 9. VALIDATION RESULTS

| Gate | Result |
|------|--------|
| `npx tsc --noEmit` | PASS |
| Focused tests (autoRisk, vmomV2, vmomV2 render, session baseline, drag perf, fullscreen) | PASS |
| Full Vitest | **1915 passed / 3 skipped / 0 failed** (104 files) |
| `cargo check` | PASS (warnings only) |
| `npm run build` | PASS |
| Icon SHA256 | `94264075d738586a13e39ef4f10e1fa357deb84edf1613339c75057f174c975f` ✓ |

---

## 10. RELEASE

- **Version:** 0.1.7 (package.json, tauri.conf.json, Cargo.toml)
- **Installer:** `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.7_x64-setup.exe`
  - Size 2,733,777 bytes · built 2026-10-10 15:31
  - SHA256 `7acfddfa517a9f89189201667fa25ec82d59a1f521396f70bfac21079c88b7a7`
- **Icon:** canonical `src-tauri/icons/icon.ico`, hash verified above.
- No secrets bundled; `.env` at `%APPDATA%\Dizer Trader\.env` untouched.
- Not installed automatically. No commit / push / reset / clean / stash. OpenD not restarted.

---

## 11. REMAINING NATIVE VERIFICATION

All of the following need the installed Windows app (no native runtime in this environment):

1. **Perceived responsiveness** of crosshair / key-level drag / paper-stop drag (the mechanism
   changed; the *feel* is unmeasured).
2. **F11 / Escape / toolbar fullscreen** timing and consistency.
3. **Window fill / resize / high-DPI**.
4. **Daily / 1m / 10m load** against a real provider, and live update latency.
5. **Raw volume vs an external reference** (TradingView / Thinkorswim).
6. **VMOM V2 / Better Volume** appearance on a live feed.
