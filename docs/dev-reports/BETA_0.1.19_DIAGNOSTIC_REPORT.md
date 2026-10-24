# Dizer Trader — Beta 0.1.19 Diagnostic Release

**Purpose:** package the confirmed pointer-capture and inspector-clipping fixes
together with native diagnostics, so the remaining 1-minute dragging and Daily
candle freshness issues can be investigated from real evidence instead of guesswork.

**Built:** one authorized detached NSIS build via
`scripts/build-control.ps1 launch -Version 0.1.19`, pid 16992,
`COMPLETED` / exit 0, all installer metadata correctly recorded.

> **This is a DIAGNOSTIC release, not a fixed release.** The two packaging fixes
> are proven in a browser harness that mirrors the real workspace. The two open
> native defects are NOT fixed. Nothing below is claimed native-verified until
> the user installs 0.1.19 and follows the acceptance checklist.

---

## 1. Installer

| Field | Value |
| --- | --- |
| Path | `C:\Users\jesse\OneDrive\Documenten\Paper Party\src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.19_x64-setup.exe` |
| Size | **2 744 893 bytes** |
| SHA256 | **B3F9A0BBFEB4335A69963BB1D4CEEB129B5F8E919458FBDEC356F70E84A1EA07** |
| FileVersion | **0.1.19** |
| ProductVersion | **0.1.19** |
| Version in `build_status.json` | 0.1.19 (path, size, sha256, version all populated) |
| Phase 1 — `cargo check --release --bin dizer-trader` | **EXIT 0** |
| Phase 2 — `npm run tauri build -- --bundles nsis` | **EXIT 0** |
| Orchestrator verdict | `phase=COMPLETED exitCode=0 message=verified` |

Artifact verified twice: from the status file **and** independently from the file
itself (length, SHA256, and both Windows version resources). The status file's
`installerPath` was compared to the real `FullName` — identical.

All nine installers 0.1.11 → 0.1.19 are preserved in the NSIS bundle directory.

## 2. Version synchronisation (0.1.19)

| Manifest | Value |
| --- | --- |
| `package.json` | 0.1.19 |
| `package-lock.json` (root + `packages[""]`) | 0.1.19 |
| `src-tauri/tauri.conf.json` | 0.1.19 |
| `src-tauri/Cargo.toml` | 0.1.19 |
| `src-tauri/Cargo.lock` (`dizer-trader`) | 0.1.19 |
| `src/lib/__tests__/appVersion.test.ts` | pinned 0.1.19 |
| `src/components/workspace/__tests__/SettingsPanel.test.ts` | pinned 0.1.19 |

---

## PHASE 1 — Fixes verified

### 1.1 Pointer-capture fix

**Defect.** The level inspector is an HTML child of the chart container, so a
press on its controls bubbles to the container's `onPointerDown`, which called
`setPointerCapture`. Pointer capture retargets the following `click` to the
capturing element — so the control's own `onClick` never fired. This made DELETE,
ARM, DISARM, CLOSE, the PRICE/LABEL inputs and the STRATEGY buttons dead, on every
chart, not only Daily.

**Fix** (`src/components/charts/CandleChart.tsx`, `onPointerDown`): return early,
before any capture or state change, for a press on a floating control.

```ts
const onFloatingControl =
  e.target instanceof Element &&
  !!e.target.closest('.kl-inspector, .chart-indicator-menu, .chart-candle-inspect');
if (onFloatingControl) { …recordDragEvent('pointerdown-ignored-overlay'…); return; }
```

Verified in the browser harness: `remove(<id>) -> {"ok":true}` is now reached and
the store drops the level; ARM/DISARM arm and disarm the correct level; the close
button and both inputs work.

`setActiveChart(chartOwner)` was deliberately kept **above** the guard, so pressing
an inspector control still marks that chart active — verified locally, and pinned
by `inspectorPointerEvents.test.ts`.

### 1.2 Dragging through non-interactive inspector areas still works

The inspector root is `pointerEvents: 'none'` and only real controls opt back in
(`.kl-inspector button/input/select/textarea { pointer-events: auto }`). A press on
the inspector's padding or its rows falls through to the chart.

Verified: the harness grabs a level at x ≈ 126 (10% in from the left, i.e. inside
the inspector's 152px box) five consecutive times on the 1m chart — all five move
and commit. `hitOwnerAt` reports `cls: 'kl-hitband'` for the level centre, i.e. the
pointer reaches the chart's own geometry, not the overlay.

### 1.3 Controls usable in a 120px panel

Dockview allows a 120px panel minimum, and the inspector is ~162-191px tall, so its
bottom row (ARM/DISARM + DELETE) was clipped out of the visible plot — unreachable,
not dimmed or disabled. `.chart-svg-wrap` is `overflow: hidden`, which is what cut
it off.

**Fix** (`src/styles/terminal.css`):

```css
.kl-inspector { max-height: calc(100% - 8px); overflow-y: auto; overscroll-behavior: contain; }
```

Verified on a 120px panel after the fix:

```
inspectorBottom=147  wrapBottom=151  inspectorHeight=112
maxHeight="calc(100% - 8px)"  overflowY="auto"
DELETE: bottom=146 hitIsDelete=true insideWrap=true
```

### 1.4 Paper-trading safety preserved

Paper-trading rules live entirely in `src/paper/` (`entriesEnabled` master switch,
`timeRules.ts`), which **was not touched**. The only behaviour change is that a
press originating on an inspector control no longer claims the chart's pointer —
paper stop legs are SVG `<line>` elements outside the inspector and are unaffected.
`KeyLevelStore` arming/removal semantics are unchanged. No credentials, OpenD,
market-data routing or live-trading behaviour was modified. The app remains
paper-only.

---

## PHASE 2 — Native diagnostics

### 2.1 Recorded lifecycle

`src/components/charts/dragDiagnostics.ts` gained a **bounded ordered event log**
(80 entries, newest last) alongside the existing summary counters. The counters
answer "how many"; only an order answers "did the press become a start, did the
start become a commit, did the DELETE become a store call".

| Kind | Recorded where |
| --- | --- |
| `pointerdown` | `onPointerDown`, after the hit test — carries hit level id and coordinates |
| `pointerdown-ignored-overlay` | `onPointerDown` guard branch — proves the press was deliberately not claimed |
| `capture-acquired` | `onPointerDown`, with pointer id and box |
| `pointermove` | `onPointerMove`, once per gesture, on the first real move |
| `drag-start` | `onPointerDown` level/paper-stop branch |
| `drag-preview` | `onPointerMove`, with the preview price and pointer Y |
| `pointerup` | `onPointerUp`, with state, level, moved flag, pointer id, Y |
| `drag-commit` | `onPointerUp`, `original -> final` |
| `drag-cancel` / `capture-lost` | `cancelLevelDrag` (escape / pointercancel / lostcapture) |
| `select` | `onPointerUp` click branch — the **selected level id** and owning chart |
| `delete-click` | `deleteLevel`, **before** calling `onDeleteLevel` |
| `daily-bar` | bars-array identity change per chart |
| `chart-render` | the render effect, with window/start/pinned |
| `chart-mount` / `chart-unmount` | instance lifetime, plus always-on counters |

Verified end-to-end in the browser harness (diagnostics toggled ON): a
drag → select → delete sequence produced `pointerdown`, `capture-acquired`,
`drag-start`, `pointermove`, `drag-commit`, `pointerup`, `select`,
`delete-click`, and `mounts=9 unmounts=6 events=15`. The selected level id and the
delete result both carry the real level id.

### 2.2 Daily diagnostics distinguish three failure modes

The single old `daily-bar` line could not tell "no data arrived" from "data arrived
but was never mutated" from "data mutated but never painted". It is now split:

| Symptom | What the log shows |
| --- | --- |
| Provider never delivered | **no** `daily-bar` line for the DAILY box at all |
| Data arrived, series never mutated | `daily-bar: DAILY … lastClose=X` lines with a **stable** `lastClose` while the quote panel moves |
| Data mutated, chart never painted | `daily-bar` lines with a **changing** `lastClose` but a missing/stale `chart-render` |

The `daily-bar` event is keyed on the **bars array identity** (length + first ts +
last ts + last close), so a provider tick that replaces the array fires a line even
when the window config is unchanged — that is exactly what the 1-second tick does
and what previously hid case 2.

Verified: after a harness daily tick, the DAILY box logs its own `daily-bar` line
with a changed `lastClose`, and a matching `chart-render` line.

### 2.3 Bounded, OFF by default, credential-free

Default is OFF (verified: `diagnostics off by default — none` before any toggle).
The log is capped at 80 events and the counters are two integers; `pointermove`
records only the per-gesture first move, so a full second of 1-minute ticks cannot
inflate it. The Copy Report scan for `apikey`/`api_key`/`secret`/`password`/`token`
over the emitted log found nothing (verified in the browser suite).

### 2.4 Copy Report

`buildDiagnosticsReport()` already carries `version`, `buildVersion`, `runtime`,
`selectedTicker`, and the `drag` snapshot — which now includes `events`,
`chartMounts`, `chartUnmounts`, `chartLabel` and the press log. No new plumbing was
needed. Each recorder still contributes only while its own toggle is on.

### 2.5 Build-report metadata bug — found and fixed

**`installerPath`/`installerSize`/`installerSha256`/`installerVersion` were empty in
`build_status.json` on every finished build, including 0.1.18.** Root cause
(`scripts/build-orchestrator.ps1`, `Write-Status`):

```powershell
foreach ($k in $Extra.PSObject.Properties.Name) { … }   # $Extra is [ordered]@{}
```

`.PSObject.Properties` on an `OrderedDictionary` does not enumerate its keys — it
exposes the **IDictionary adapter** properties (`Count`, `IsReadOnly`, `Keys`,
`Values`, `IsFixedSize`, `SyncRoot`, `IsSynchronized`). So the loop wrote
`Status['Count'] = 4`, `Status['Keys'] = …` into the status object and never touched
`installerPath`. Reproduced in isolation in
`tools/probe-installer-metadata.ps1`, which printed the polluted JSON verbatim —
`Count`, `Keys`, `Values` and the other six adapter names appearing as status
fields while `"installerPath": ""`.

**Fix:** enumerate the dictionary's own `Keys` (with a property-list fallback for a
plain object), then assign through the indexer. The probe now asserts all four
fields populate, no adapter keys leak, and the key count is exactly the 14 declared
fields — **8/8 assertions pass**, using the real 0.1.18 installer as the payload.

The previously written status file was also repaired (adapter keys removed, 14
clean keys, original preserved at `build_status.json.bak-before-0.1.19-fix`), and
`build-control.ps1 status` was re-run to confirm the reader still parses it.

**The 0.1.19 build then recorded all four fields correctly** — the fix is proven
against a real build, not just the probe.

---

## PHASE 3 — Regression tests

| Check | Result |
| --- | --- |
| `interaction-test/native-keylevel.test.mjs` (real `TfChartPane` ×3, production CSS) | **44/44 PASS** |
| `interaction-test/keylevel-interaction.test.mjs` (single chart, production CSS) | **ALL PASS** |
| `npx vitest run` | **2110 passed / 0 failed** (3 skipped) |
| `npx tsc --noEmit` | clean |
| `npm run build` | success, 2 006 modules |
| `cargo check --release --bin dizer-trader` | finished |
| `tools/probe-installer-metadata.ps1` | 8/8 assertions pass |

The browser suite covers: DAILY delete reaching the store, deletion surviving a
symbol remount, five consecutive 1m drags, drag across a live 1m tick, ARM →
DISARM → drag, narrow-panel (120px) control reachability, DAILY and 10-minute
drags, DAILY candle repaint on new data, and the diagnostics lifecycle.

No required check failed. Pre-existing and unrelated, left untouched: the 6
`interaction-test/*.mjs` Node/`node:test` scripts that vitest mis-collects as
suites (now 8, counting this session's two new browser tests), the
`candle.tns.symbolswitch.mock.test.mjs` subscription-recovery assertion, and the
off-screen-level / overlay-visibility failures in `drag.test.mjs`.

---

## NATIVE ACCEPTANCE TARGETS

Install `Dizer Trader_0.1.19_x64-setup.exe` from the path in §1, then work through
this list **in order**. Steps 4-6 and 9 are the ones this release exists for.

**Version gate**
1. Settings → VERSION reads `0.1.19`.
2. COPY REPORT shows `version` **and** `buildVersion` both `0.1.19`
   (`runtime=tauri`). If they disagree, the running executable is stale — quit and
   relaunch from the Start menu entry, not a pinned old process.

**Pointer capture / inspector**
3. On the **Daily** chart, draw a key level, click it, and press DELETE.
   The line must vanish and the radar summary must drop it.
4. **Quit and relaunch the app.** Level 3 must still be gone. *(Primary target:
   deletion persists across restart.)*
5. Shrink the **Daily** panel to its minimum height and repeat a delete and an
   ARM/DISARM. The inspector scrolls; both controls must stay reachable.
6. **ARM then DISARM a level in that narrow panel.** Both must work and the radar
   summary must track them.

**Repeated dragging**
7. On the **1-minute** chart, drag the same level **five consecutive times**,
   alternating direction, without reselecting. Every drag must follow the cursor
   and every release must commit.
8. While the chart is receiving live ticks, drag the same level again and confirm
   it follows the cursor continuously and commits on release. *(Primary target:
   drag during live incoming ticks.)*

**Daily freshness (market hours only)**
9. During a US market-open session, with Advanced Diagnostics **ON**, watch the
   **Daily** chart for 60 seconds and note whether the forming candle moves.
   *(Primary target: Daily candle freshness diagnostics.)*

**Diagnostics — after ANY failure**
10. Leave Advanced Diagnostics ON and press **COPY REPORT** immediately after a
    failure. Save it as `DIZER_NATIVE_0.1.19_EVIDENCE_<ticker>_<date>.txt`.

How to read that report:

- A missing `drag-select`/`delete-click` line means the click never reached the
  handler (pointer capture still stealing it).
- A `chart-unmount` appearing inside a gesture means the chart instance was
  recreated mid-drag (`PaneBody` returned a StateOverlay or the symbol changed) —
  this resets every drag ref and drops pointer capture.
- A `capture-lost` between `drag-start` and `drag-commit` means the browser
  reclaimed the pointer.
- For the Daily issue: **no** `daily-bar` line for the DAILY box means the provider
  never delivered; a `daily-bar` line with a **stable** `lastClose` while the quote
  panel moves means the series was served but never mutated; a changing `lastClose`
  with a missing `chart-render` means the chart never painted.

**Return**
11. Send back: which of 1-9 passed/failed, your Windows version, the install path,
    and the saved COPY REPORT file(s).

---

## Files changed this session

- `src/components/charts/CandleChart.tsx` — press guard before pointer capture;
  `setActiveChart` moved above the guard; inspector scroll cap; `pointerup` /
  `pointermove` / `drag-preview` / `chart-mount` / `chart-unmount` / `daily-bar`
  / `chart-render` diagnostics.
- `src/components/charts/dragDiagnostics.ts` — bounded ordered event log,
  always-on mount counters, `chart-render` kind.
- `src/styles/terminal.css` — inspector `max-height` / `overflow-y`; controls-only
  pointer-events opt-in.
- `scripts/build-orchestrator.ps1` — `Write-Status` `-Extra` merge fixed.
- `interaction-test/nativeHarness.tsx`, `interaction-test/native.html` (new) —
  real-workspace-mirroring harness with diagnostics toggle.
- `interaction-test/native-keylevel.test.mjs` (new) — 44-check regression suite.
- `tools/probe-installer-metadata.ps1` (new) — runnable proof of the reporting fix.
- Version bumps: `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`,
  `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, plus two pinned version tests.

No commits, pushes, resets, stashes or cleaning were performed. All uncommitted
work from earlier sessions is preserved. No credentials were changed, OpenD was not
restarted, and no unrelated feature was modified.
