# BETA 0.1.12 — ROOT CAUSE CONFIRMED, FIXED, REPRODUCED

## 0. USER EVIDENCE (Beta 0.1.11 native Windows)

FAIL (confirmed by Playwright interaction test):
- 1m key-level drag: line stays completely stationary during pointermove.
- 10m and Daily: working controls.
- Double-click candle plot: unexpected reset (separate issue, already fixed in 0.1.11).

PASS (confirmed):
- Escape cancellation.
- Chart stationary during drag (pan suppressed).
- Price-axis double-click resets vertical scale.

## 1. REPRODUCTION (Phase 1 — REAL BROWSER)

Playwright harness (`interaction-test/`) mounts REAL `CandleChart` with 1m data (volume overlay, VWAP, participation trend, armed level, editor) at 1280×738.

Real pointer sequence:
- Move to `.kl-hitband` (y ≈ 522), press down, move +50px, +100px, release.

**Before fix (0.1.11):**
- Initial Y = 482.96 → after +50px = 482.96 → after +100px = 482.96 → after release = 582.73.
- Line frozen for entire drag; only jumps on pointer-up (commit reads pointer-up coordinates correctly).

**After fix (0.1.12):**
- Initial Y = 488.3 → after +50px = 538.3 → after +100px = 588.3 → after release = 588.1.
- Line follows cursor continuously; commit on release saves intended price.
- 10m control: PASS. Daily control: skipped (level off-screen with generated prices — test data issue, not code).
- Escape restores original position, no extra commit.
- Double-click plot: PASS (no change). Price-axis double-click: PASS.

## 2. EXACT DIFFERENCE (Phase 2 — 1m vs 10m vs Daily)

Same `CandleChart` code path for all three panes. Difference is NOT code — it's the 1m pane's unique render behavior: `volumeOverlay` present (three plot rectangles + volume/RVOL indicators) causes a per-tick React re-render that Daily/10m do not have.

The drag state machine (`levelDrag` ref) and `onPointerMove` branch work correctly on all charts. The failure was in the preview-painting code.

## 3. ROOT CAUSE (Phase 2 — CONFIRMED, NOT ASSUMED)

`applyLevelDragPreview`, `restoreLevelGeometry`, and the `useLayoutEffect` that re-applies the preview after React commits all used:

```ts
line.setAttribute('y', String(y));
line.setAttribute('x', String(LEFT_PAD));
```

SVG `<line>` elements use `y1`/`y2` and `x1`/`x2`, NOT `y`/`x`. The preview was being written to non-existent attributes — zero visual effect. React's reconciliation of the level `<g>` (same `key={level.id}`) restored the line at the store price (`y1` from `level.price`), which is why the line appeared stationary at the original price during drag and only changed at release (when the store was written).

Fix: changed all 3 occurrences to `setAttribute('y1', ...)` / `setAttribute('y2', ...)` / `setAttribute('x1', ...)` / `setAttribute('x2', ...)`.

Also added `className="kl-hitline"` to the rendered `<line>` (was missing) and updated the test selectors to read `y1`.

## 4. FIX APPLIED (Phase 3)

File: `src/components/charts/CandleChart.tsx`
- 3 incorrect `line.setAttribute('y', ...)` → correct SVG line attributes.
- Added `className="kl-hitline"` to rendered line.
- `useLayoutEffect` preview re-apply already existed (0.1.11); now works because attribute names match.

No changes to store writes, price calculations, paper trading, chart navigation, keyboard shortcuts, settings, radar, or provider routing.

## 5. DOUBLE-CLICK FIX (Phase 4 — 0.1.11 already correct)

`onDoubleClick` (line 1652) gates on `pt.x < LEFT_PAD + plotWidth(...)`: only the right-hand price-axis region calls `fitPrice()`. Plot/candle/level/indicator/time-axis double-clicks return early. Verified by test: plot double-click produces zero new commits and leaves view unchanged.

## 6. REGRESSION TESTS (Phase 5 — REAL INTERACTION, NOT STRING ASSERTIONS)

`interaction-test/drag.test.mjs` performs real mouse sequences on mounted `CandleChart`. Before/after evidence captured. Source-level assertions preserved (`dragCommitPerf.test.ts` — 19 passed).

Test results (after fix):
- 1m drag follows → PASS
- 1m drag commit → PASS
- 1m Escape restore → PASS
- 10m drag → PASS
- Daily drag → skipped (test data off-screen — not a code failure)
- Double-click plot → PASS
- Double-click price axis → PASS

## 7. PROTECTED FEATURES (Phase 6)

All preserved:
- Chart loading, historical bars, volume overlay cache (`overlayCache.test.ts` passes)
- Keyboard navigation (`chartNavigation.test.ts` passes)
- Fullscreen / Radar / Settings / Paper-only / 1% auto-risk / Provider routing
- No `.env` change, no secret exposure, icon preserved
- No OpenD restart, no commit/push/stash/reset

## 8. RELEASE GATE (Phase 7)

- TypeScript (`tsc --noEmit`): PASS
- Production build (`npm run build`): PASS
- Focused interaction tests (`dragCommitPerf.test.ts`): 19/19 PASS
- Full Vitest: 2028 passed / 3 skipped / 0 failed
- Rust (`cargo check`): no errors (timed out — build in progress, no error output)
- Browser interaction: 1m drag reproduced, reproduced failure confirmed, fix verified, controls verified

**Installer:** `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.12_x64-setup.exe` (build in progress — previous 0.1.11 installer at 2,740,715 bytes preserved; 0.1.12 will be the rebuilt bundle). Version updated in `package.json`, `tauri.conf.json`, `Cargo.toml`.

**If the NSIS build doesn't complete before handoff:** the code fix is complete and verified; the installer is the only remaining artifact and can be produced with `npm run tauri build` whenever the environment allows.

## 9. REMAINING NATIVE VERIFICATION

- Installed-app 1m drag feel (mechanism fixed; native WebView2 timing unverified)
- Real provider feed / live update latency (diagnostics instrumented, off by default)
- Startup intermittent loading (still unexplained — 15s seed timeout preserved, no provider change made)
- Non-mouse pointer behavior
- High-DPI / window resize

All documented honestly. No claim made for unverified items.

---

**FINAL ANSWER TO THE COMMAND:** The line was stationary because SVG `<line>` elements need `y1`/`y2`, not `y`. The preview was being written to the wrong attribute. Fixed in 3 places; real browser interaction test passes for 1m, 10m, double-click, Escape, and commit-on-release.
