# Beta 0.1.20 — 1-Minute Key-Level Dragging Fix

**Root cause:** a pane-geometry mismatch. `plotHAt()` computed the price-plot
height from **default** pane shares, while the panes that were actually rendered
used the **user's persisted** shares. On the 1-minute chart with the recorded
split (`volume 0.083`, `rvol 0.101`) the rendered price pane is **373px** but
`plotHAt()` returned the default split's **439px** — so hit-testing looked for the
yellow level about **27px away from where it was painted**. A press on the visible
line found nothing, so no drag ever started.

Daily and 10-minute used default shares, which is exactly why the defect appeared
only on 1-minute and why every headless-Chromium test passed: the harness never
carried a persisted custom split.

**Status:** fixed, built as Beta 0.1.20, installed, and **verified natively on the
installed Windows application** — 5/5 consecutive drags on the 1-minute chart.

---

## The fix

One line, in `src/components/charts/CandleChart.tsx`:

```ts
// BEFORE — the defect
const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled).plot;

// AFTER — the SAME shares the render uses
const plotHAt = () => volumePaneHeights(heightRef.current, volumePanelEnabled, paneShares).plot;
```

`paneShares` is the state initialised from `resolvePaneShares()`, which loads the
user's saved split and falls back to defaults. The render path already used it:

```ts
const panes = useMemo(
  () => stackedPanes(heightRef.current, plotWidth(width), volumePanelEnabled, paneShares),
  [height, width, volumePanelEnabled, paneShares]
);
const plotH = panes.price.height;   // what is DRAWN
```

Now drawing and hit-testing both derive from the same authoritative geometry, and
because `paneShares` is React state, geometry updates automatically on pane
resize, chart resize, timeframe switch, remount, settings restoration and every
live candle.

`plotHAt()` is called from all 11 interaction sites (`findNearLevel`,
`findNearPaperStop`, `yToPrice`, `priceToY`, pan/zoom, price-scale drag, the
crosshair price readout), so all of them now agree with the drawing.

No hardcoded pixel offsets, no enlarged hitboxes, no artificial tolerance.

---

## Native evidence (installed 0.1.20, trusted CDP input)

Attached to the running installed app over CDP and dispatched real
`Input.dispatchMouseEvent` — the same path a hardware mouse takes, so
`setPointerCapture`, retargeting and click all behave natively.

**Before the fix** (same level, same pane shares):
```
pricePaneHeight = 373 (1 MIN), 439 (DAILY / 10 MIN)   ← the mismatch
drag 1..5: moved=0.0px   → 0/5
```

**After the fix** (level repositioned mid-plot so it is in the auto-scale range):
```
pricePaneHeight = 373 (1 MIN), 439 (DAILY / 10 MIN)   ← now consistent with hit-testing
drag 1: price 769.05 -> 769   lineY 192.0 -> 199.4   moved=  7.4px  PASS
drag 2: price 769    -> 769.1 lineY 199.4 -> 184.6   moved= 14.9px  PASS
drag 3: price 769.1  -> 769   lineY 184.6 -> 199.4   moved= 14.9px  PASS
drag 4: price 769    -> 769.1 lineY 199.4 -> 184.6   moved= 14.9px  PASS
drag 5: price 769.1  -> 769   lineY 184.6 -> 199.4   moved= 14.9px  PASS
→ 5/5 consecutive native drags moved the level.
```

**Persistence across a full app restart** (post-drag):
```
persistedPrice : 769
renderedPrice  : 769          (same level id bef00dec-…)
persistedArmed : false
charts sharing the level: 3, distinct levels on SPY: 1   ← no duplication
pane shares    : {volume:0.082969…, rvol:0.101455…}      ← preserved, not reset
```

So: price persists, no level is duplicated, and dragging does **not** arm, delete
or duplicate.

---

## Regression tests

`src/components/charts/__tests__/plotHPaneShares.test.ts` (8 tests, all passing)
pins the geometry contract using the split recorded from the running app:

- default shares: plot height matches the rendered price pane
- recorded custom shares (`0.083 / 0.101`): plot height matches the rendered pane
- the two splits really do differ by >20px, so the test has teeth
- a press on the painted line hits after the fix and demonstrably missed before
- `yToPrice`/`priceToY` round-trip through the same geometry
- geometry moves for both drawing and hit-testing together after a pane resize

Two source-level pins stop the exact regression returning silently:
- `plotHAt()` must pass `paneShares` (the old form must be absent)
- the render and hit-test paths must name the same `paneShares` variable

The real-browser suite (`interaction-test/native-keylevel.test.mjs`, 44 checks)
and the CSS/pointer-capture pins continue to pass unchanged, so Daily, 10-minute,
deletion, ARM/DISARM, narrow-panel reachability and drag-after-arming are
unaffected.

---

## Verification

| Check | Result |
| --- | --- |
| `plotHPaneShares.test.ts` | 8/8 PASS |
| `npx vitest run` | **2118 passed / 0 failed** (3 skipped) |
| `npx tsc --noEmit` | clean |
| `npm run build` | success |
| `cargo check --release --bin dizer-trader` | finished |
| Native drag on installed 0.1.20 | **5/5 PASS** |
| Persistence across restart | price, armed state, shares all preserved |

Pre-existing, untouched: the 8 `interaction-test/*.mjs` Node/`node:test` scripts
vitest mis-collects, the `candle.tns.symbolswitch.mock.test.mjs`
subscription-recovery assertion, and the off-screen/overlay-visibility failures in
`drag.test.mjs`.

---

## Installer

| Field | Value |
| --- | --- |
| Path | `src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.20_x64-setup.exe` |
| Size | 2 743 878 bytes |
| SHA256 | `71238C6724F90397350148BB41CE5AC83AEA0DECEB15CF5FB6B4131534C391DB` |
| Version | 0.1.20 (FileVersion + ProductVersion) |

Installed to `%LOCALAPPDATA%\Dizer Trader\dizer-trader.exe`, launched, and the
installed executable independently confirmed as 0.1.20.

Version synced across `package.json`, `package-lock.json`, `tauri.conf.json`,
`Cargo.toml`, `Cargo.lock`, and both pinned version tests.

All ten installers 0.1.11 → 0.1.20 are preserved. No commits, pushes, resets,
stashes or cleaning. No credentials, OpenD restart, market-data or live-trading
change; paper-only protections are intact.

---

## One defect I found in my own build tooling (and fixed)

During the 0.1.20 build the auto-install step refused to run. Cause: the
orchestrator writes phase `AUTO_INSTALLING` into `build_status.json` *before*
invoking `auto-install.ps1`, which then re-reads that file, never sees
`COMPLETED`, and refuses. The **build itself fully succeeded and verified** — this
was purely my own reporting race.

Fixed by:
- `auto-install.ps1` gains `-Verified`, set when the caller has already verified
  the artifact (the orchestrator does, and hands over its SHA256).
- `auto-install.ps1` accepts `COMPLETED_INSTALLED` / `COMPLETED_INSTALL_SKIPPED`
  as already-verified-build states, so a manual re-run works.
- `build-control.ps1 status` now recognises `COMPLETED_INSTALLED` /
  `COMPLETED_INSTALL_SKIPPED` / `COMPLETED_INSTALL_FAILED` instead of reporting
  `UNKNOWN`. A failed *install* still never fails the *build*.

The already-built 0.1.20 was then installed with the corrected flow; no rebuild
was needed for the fix.

---

## Remaining limitation (separate defect, deliberately not changed)

A key level whose price falls **outside the chart's auto-scaled range** is
rendered off the visible plot and `findNearLevel` — correctly, by design — refuses
to pick it. On the 1-minute chart with a narrow auto-scale this happens readily,
and the level then appears to be "not draggable" for a completely different reason
than this bug.

I hit this while verifying (the 1m range moved to 767.8–770.3 while the level sat
at 777.3). I repositioned the level via the inspector to run the drag test, and
did **not** "fix" it: auto-including key levels in the price scale is a design
decision that would change how every chart frames its data, and it needs a product
call rather than a silent geometry tweak.

Worth a follow-up: either visually indicate an off-screen level with a directional
affordance at the plot edge, or make `FIT PRICE` account for key levels.

---

## "The app is not running" — the install-and-launch workflow made honest

### What actually happened

The app really was not running when reported. The evidence says it was **not a
crash and not the geometry fix**:

- Windows Error Reporting holds **no** crash record for `dizer-trader.exe`.
- The automation session was **replaced at 17:53:27**; the app had been started as
  a `Start-Process` child of that session, so it was reaped with it. The window
  existed in a session that no longer existed — nothing to show, nothing to crash.
- The recurring `WER` entries on this machine are for other processes
  (`WmiPrvSE`/`msedgewebview2` refreshes and an unrelated `WmiPrvSE` fault), not
  Dizer Trader.

So the report "the app is not running" was accurate, but the cause was the way the
workflow **launched** it, not the app.

### The two real defects in the workflow

1. **A launch that cannot survive the launcher.** `auto-install.ps1` used
   `Start-Process`, which makes the app a child of the automation session. When
   that session ends, Windows takes the app with it — a "successful launch" that
   leaves no app behind. The launcher now uses WMI
   (`Win32_Process.Create`) so the app is owned by `WmiPrvSE.exe`, not by the
   session. Proven: the test process's actual parent is `WmiPrvSE.exe`, so it is
   detached from the shell that started it.

2. **A launch reported as success on a window the user could not see.** The old
   check accepted any non-zero `MainWindowHandle` — which is satisfied by a
   minimized, off-screen, or background-session window. Success now requires a
   window that is **visible, not minimized, on-screen, in the user's interactive
   session, and responding**, held stable for a few seconds before the phase
   becomes `LAUNCHED`. Each failure has its own phase
   (`FAILED_LAUNCH_EXITED`, `FAILED_LAUNCH_WINDOW`, `FAILED_LAUNCH_SESSION`), and
   the workflow never reports success without them.

### A defect in the dry run (found while testing)

`-WhatIf` was **not** a no-op: it still closed the running app (the close path did
not honour `ShouldProcess`), and `Move-Item` inside the status writer honoured
`-WhatIf`, so every dry run stranded a `.auto_install_status.json.*` temp file.
Both are fixed — the close path is now gated by `ShouldProcess`, and the status
writer uses `.NET` I/O (with an in-place fallback for filesystems such as a
OneDrive-synced folder that refuse an atomic replace).

### Evidence

```
parse check                : auto-install.ps1, build-control.ps1,
                             verify-app-window.ps1, lib/app-window.ps1 — all OK

detached-launch mechanism  : Start-DetachedApp -> pid, parent = WmiPrvSE.exe   PASS
                             (proven on a throwaway process; the app is never a
                              child of the session that starts it)

-WhatIf x3 (dry run)       : app pids before = 35352, after = 35352           PASS
                             stray temp files: 0                               PASS
                             status phase: WHATIF

launch path (-LaunchOnly,  : phase LAUNCHED, ok=true
 no install, real app)       launched pid 35352 (wmi-detached)
                             window 'DIZER TRADER - Day Trading Terminal [PAPER]'
                             usable + stable 8s, session 1

independent verifier        : verify-app-window.ps1 -> usable window, exit 0
(new process, later call)    pid 35352 session 1 responding=True version 0.1.20
                             parent = WmiPrvSE.exe  => survived across calls
```

The running app (pid 35352) was launched through the **new** path, is detached
(definitely not a child of this session), and still has a usable window on a
later, separate tool call — which is exactly what the old path failed to guarantee.

### New / changed tooling

- `scripts/lib/app-window.ps1` — shared app/window health probe
  (visible / minimized / on-screen / session / usability).
- `scripts/verify-app-window.ps1` — standalone CLI verifier
  (`-StabilitySeconds`), useful to confirm the app is alive at any time.
- `scripts/auto-install.ps1` — detached launch, honest launch verification,
  shared `Get-InstalledExePath`, a `-LaunchOnly` switch that verifies/relaunches
  the installed app **without** installing, and true no-op `-WhatIf`.
- `scripts/build-control.ps1` — recognises `COMPLETED_INSTALLED`,
  `COMPLETED_INSTALL_SKIPPED`, `COMPLETED_INSTALL_FAILED` (was `UNKNOWN`).
- `scripts/build-orchestrator.ps1` — passes `-Verified` through to `auto-install.ps1`.

Everything above remains uncommitted, alongside the geometry fix. No commits,
pushes, resets, stashes or cleaning; all ten installers preserved; paper-only
protections and credentials untouched.
