# Dizer Trader — Beta 0.1.18

**Theme:** key-level interaction fixes (Beta 0.1.17) packaged as a release build.

**Build state:** ONE authorized detached NSIS build for 0.1.18, launched via
`scripts/build-control.ps1 launch -Version 0.1.18` (pid 19116),
orchestrator `COMPLETED` / exit 0.

> **Native dragging and arming are NOT yet confirmed fixed.** Everything below is
> automated, headless-browser and compile-level evidence. The native acceptance
> checklist at the end must be run by the user on the installed application
> before this release can be called verified.

---

## 1. Inspector pointer-events fix review

### What changed

`src/components/charts/CandleChart.tsx` — the `.kl-inspector` root element had
five blanket handlers that swallowed every pointer event landing inside the
floating editor's box:

```jsx
onPointerDown={(e) => e.stopPropagation()}
onPointerUp={(e) => e.stopPropagation()}
onPointerMove={(e) => e.stopPropagation()}
onDoubleClick={(e) => e.stopPropagation()}
onWheel={(e) => e.stopPropagation()}
```

Because the inspector is a sibling of the chart SVG with `position: absolute;
top: 4px; left: 4px; width: 152px; z-index: 5`, and key-level hitbands span the
full plot width, a level line passing under that box could never start a drag
when grabbed on its left side.

The handlers are gone. The inspector root now carries
`style={{ pointerEvents: 'none' }}`, and `src/styles/terminal.css` re-enables
events on the actual controls only:

```css
.kl-inspector button,
.kl-inspector input,
.kl-inspector select,
.kl-inspector textarea {
  pointer-events: auto;
}
```

Rows, labels and the title deliberately stay `pointer-events: none` (the initial
`.kl-inspector > *` rule I first wrote was removed — it re-swallowed clicks on
wrapper divs).

### Controls verified clickable

`interaction-test/keylevel-interaction.test.mjs` TEST F audits every control
inside the inspector with `document.elementFromPoint` at its own centre — the
strongest available non-native check, because it proves the browser really routes
the pointer to that element rather than trusting a computed style:

| Control | tag | pointer-events | cursor | disabled | hitAtCentre |
| --- | --- | --- | --- | --- | --- |
| close `✕` | button | auto | pointer | false | true |
| PRICE | input | auto | text | false | true |
| LABEL `note` | input | auto | text | false | true |
| HAMMER | button | auto | pointer | false | true |
| VOLCANO | button | auto | pointer | false | true |
| FLOOR | button | auto | pointer | false | true |
| DISARM | button | auto | pointer | false | true |
| DELETE | button | auto | pointer | false | true |

**8/8 controls clickable — PASS** (`All inspector controls clickable: PASS`).

Test G additionally proves the passthrough: the inspector root computes to
`pointer-events: none`, and the element under a probe in its padding area is
`svg.` — i.e. the chart itself, not the inspector.

Production CSS is genuinely loaded in the harness (see §3).

## 2. ARM button visibility + store enforcement

### UI

`src/components/charts/CandleChart.tsx` — the ARM button was rendering with
`disabled`, `opacity: 0.5` and `cursor: not-allowed` whenever `setupPermission`
was empty, which is the state of every freshly drawn level until the user picks
a strategy. It looked and behaved like a dead control — the reported "ARM button
disappears".

All three are removed. The button is always visible and clickable; the setup
requirement is now expressed by colour plus a `title` tooltip
("Select a strategy first (HAMMER/VOLCANO/FLOOR), then ARM").

### Store enforcement retained

`src/universe/keyLevels.ts` `setKeyLevelArmed` is untouched. The guard still
refuses to arm a level with no permitted setup:

```ts
if (armed && (level.setupPermission?.length ?? ALL_KEY_LEVEL_SETUPS.length) === 0) {
  return { ok: false, reason: 'INVALID_SETUP_PERMISSION' };
}
```

So the UI now invites the click and the store still owns the rule. Same
`monitoring` coupling (`armed` ⇒ `monitoring`) as before. Unit tests
`keyLevelArming.test.ts` and `keyLevelSetupPermission.test.ts`: **68 passed**.

No credentials, market-data routing, OpenD, or live-trading behaviour were
touched. Paper-only protections unchanged.

## 3. Real-browser interaction tests with production CSS

`interaction-test/harness.tsx` was previously rendering with **no CSS at all** —
it imported the components but not the stylesheets. `.kl-inspector` therefore had
no `position`/`top`/`left`/`width`/`z-index`, so the overlay-swallow bug was
literally untestable and the old "5 drags pass" result was meaningless.

The harness now imports `terminal.css`, `polish.css` and `dockview.css`, and a
third level `kl-top` at price 480.0 was added so it renders above every candle —
under the inspector. Test output confirms production styling is live:

```
Production CSS evidence: {
  "position":"absolute", "top":"4px", "left":"4px", "width":"152px",
  "zIndex":"5", "pointerEvents":"none", "sheetCount":4, "terminalLoaded":true
}
```

### Results

| Test | Result |
| --- | --- |
| A1 — 5 consecutive drags, mid-chart level | **ALL PASS** |
| A2 — 5 consecutive drags, level *under* the inspector (click x≈126, left side) | **ALL PASS** |
| B — click-to-select → inspector + ARM/DISARM | **PASS** |
| F — every inspector control clickable (8/8) | **PASS** |
| G — inspector background passthrough | **PASS** |
| ARM → DISARM toggle | **PASS** |
| C — drag same level after arming | **PASS** |
| E — cross-timeframe, 1m | **PASS** |

### Reproduction proof (before → after)

TEST A2 grabs the level at 10% from the left edge, i.e. inside the inspector's
152px box:

- **before fix:** all 5 drags reported `yAfter === initialY` — the gesture never
  started, not once.
- **after fix:** all 5 drags moved the level by ~30px.

## 4. Automated checks

| Check | Result |
| --- | --- |
| `interaction-test/keylevel-interaction.test.mjs` | **ALL PASS** |
| `npx vitest run` | **2095 passed / 0 failed** (3 skipped) |
| `appVersion.test.ts` (version pinned to 0.1.18) | 4 passed |
| `dragOverlaySwallow`, `dragCommitPerf`, `chartInteraction`, `levelEditorOwnership` | 40 passed |
| `keyLevelArming`, `keyLevelSetupPermission` | 68 passed |
| `npx tsc --noEmit` | clean |
| `npm run build` | success, 2 006 modules |
| `cargo check --release --bin dizer-trader` | finished, `Compiling dizer-trader v0.1.18` |

Pre-existing failures left untouched and unrelated to this work: the 5
`interaction-test/*.mjs` Node/Playwright files that vitest mis-collects as
suites, and `candle.tns.symbolswitch.mock.test.mjs`'s subscription-recovery
assertion. `drag.test.mjs` still has its pre-existing off-screen-level and
overlay-visibility failures.

## 5. Version synchronisation (0.1.18)

| Manifest | Value |
| --- | --- |
| `package.json` | `0.1.18` |
| `package-lock.json` (root + `packages[""]`) | `0.1.18` |
| `src-tauri/tauri.conf.json` | `0.1.18` |
| `src-tauri/Cargo.toml` | `0.1.18` |
| `src-tauri/Cargo.lock` (`dizer-trader`) | `0.1.18` |
| `src/lib/__tests__/appVersion.test.ts` | pinned `0.1.18` |

`__APP_VERSION__` is injected by Vite from `package.json`, and the COPY REPORT
build version derives from it — so all three version sources agree.

## 6. Installer verification

| Field | Value |
| --- | --- |
| Path | `src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.18_x64-setup.exe` |
| Size | **2 743 805 bytes** |
| SHA256 | **31C5BE2753C1C72492C95A4527F51E56D1C2C07D821CE23B4AA2E8CEDD7FB7F4** |
| FileVersion | **0.1.18** |
| ProductVersion | **0.1.18** |
| Build log | `Finished 1 bundle at: …\Dizer Trader_0.1.18_x64-setup.exe` / `EXIT 0` |

Prior installers preserved: 0.1.11, 0.1.12, 0.1.13, 0.1.14, 0.1.15, 0.1.16,
0.1.17 — all seven still present in the NSIS bundle directory.

Note: the orchestrator wrote `installerPath/Size/Sha256/Version` as empty in
`build_status.json` despite a clean phase exit, so the artifact evidence above
was gathered directly from the file, its SHA256, and its Windows version
resource rather than from the status file.

---

## NATIVE ACCEPTANCE CHECKLIST

Install `Dizer Trader_0.1.18_x64-setup.exe` and confirm the following. Nothing
below has been verified on a real desktop session.

**Version (gate 1)**
1. Settings → VERSION reads `0.1.18`.
2. COPY REPORT shows `version` **and** `buildVersion` both `0.1.18`
   (with `runtime=tauri` under the installed app). Any disagreement means a
   stale executable is still running.

**BUG 1 — dragging (gate 2, 1-minute chart)**
3. Draw or select a yellow key level whose line sits near the TOP of the chart,
   within roughly the top 190px and the left ~152px — i.e. directly under the
   floating inspector.
4. Select it with a click so the inspector opens, then grab the level on its
   LEFT portion and drag. It must follow the cursor.
5. **Five consecutive drags of the SAME level**, alternating directions, all
   follow the cursor and all commit.
6. No reselection, no restart, no "grab the middle of the line to make it work".
7. Press Escape mid-drag on at least one attempt: the level returns to its
   original price and no commit is recorded.
8. Repeat steps 3-5 on the 10-minute and Daily charts.
9. While the inspector is open, confirm typing in the PRICE and LABEL inputs,
   the HAMMER/VOLCANO/FLOOR buttons, DELETE and the close `✕` all still work and
   do not also start a chart drag.

**BUG 2 — ARM control (gate 3, 1-minute chart)**
10. Draw a NEW key level (no strategy chosen yet). Click it to select. The ARM
    button must be plainly visible — not greyed to invisibility, no
    not-allowed cursor.
11. Click ARM with no strategy selected. Expect the store to reject the arm
    (level stays unarmed); confirm the app surfaces this rather than silently
    doing nothing.
12. Select a strategy (e.g. HAMMER), then ARM. The button flips to DISARM and
    the radar/summary shows the level as ARMED.
13. After arming, drag the same level again. Dragging must still work, and the
    drag must not change the armed state.
14. Click DISARM and confirm the level disarms.

**Immediate post-install watch (gate 4)**
15. With Advanced Diagnostics ON, watch that key-level interaction still causes
    no UI stalls over a couple of minutes of 1-second ticks.

**Return**
16. Report back: steps 1-15 pass/fail, Windows version, install path, and a
    COPY REPORT saved as `DIZER_NATIVE_0.1.18_EVIDENCE_<ticker>_<date>.txt`.

---

## Files changed (all uncommitted)

- `src/components/charts/CandleChart.tsx` — inspector no longer swallows chart
  pointer events; ARM button always enabled.
- `src/styles/terminal.css` — inspector background `pointer-events: none`,
  controls opt in.
- `interaction-test/harness.tsx` — import app stylesheets; add top-of-chart
  level `kl-top`.
- `interaction-test/keylevel-interaction.test.mjs` — real-browser regression
  suite (new).
- `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`,
  `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`,
  `src/lib/__tests__/appVersion.test.ts` — version 0.1.18.
- `docs/dev-reports/KEY_LEVEL_INTERACTION_FIX_0.1.17.md` — defect/fix findings.

No commits, pushes, resets, stashes or cleaning were performed. No credentials,
OpenD configuration, market-data routing or live-trading behaviour was modified.
