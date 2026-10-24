# BETA 0.1.17 — BUILD REPORT (single authorized detached build)

Status: **installer produced and verified end-to-end.** Exactly one real NSIS build was
launched, detached, through `scripts/build-control.ps1`. The orchestrator reported
`COMPLETED` with `exitCode=0` and `message=verified` — the false-failure wrapper bug of
0.1.16 is gone. No OpenD restart, no credential change, no cache clean, no
commit/push/reset/stash.

Build scope this session (reviewed — item 1):

- Version sync of the four required manifests (plus `Cargo.lock`).
- Tests: radar-removal + persistence, rtLog diagnostics gate, Copy Report evidence.
- One small, behaviour-preserving refactor: the inline COPY REPORT object in
  `SettingsPanel.tsx` was extracted to a pure exported `buildDiagnosticsReport(...)` so
  it can be unit-tested. No other behaviour changed.

---

## 1. The installer (verified artifact)

| Field | Value |
| --- | --- |
| Path | `C:\Users\jesse\OneDrive\Documenten\Paper Party\src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.17_x64-setup.exe` |
| Size | **2,743,939 bytes** |
| SHA256 | **`9EBA75C2BB860DE2036E65A29773F0BE9ED700CCE0A2E76295069ADB162BA38B`** |
| FileVersion | 0.1.17 |
| ProductVersion | 0.1.17 |
| FileDescription | Dizer Trader |
| Written at | 2026-10-13T16:39:06 +08:00 (Windows file mtime) |

The orchestrator's `build_status.json` (values it wrote itself: `message = "verified"`,
`installerVersion = "0.1.17"`, `installerSize = 2743939`,
`installerSha256 = "9EBA75C2…A38B"`) independently matches the SHA256 and size computed
here with `Get-FileHash` / `Get-Item`. The version fields were all already `0.1.17`
before the run (see §2).

## 2. Version synchronization (item 6)

Before this task `package-lock.json` was **stale at `0.1.11`/old project name** while
`package.json`/`tauri.conf.json`/`Cargo.toml` read `0.1.16`. All are now `0.1.17`:

| File | Value |
| --- | --- |
| `package.json` | `0.1.17` |
| `package-lock.json` (top level + `packages.""`) | `0.1.17` |
| `src-tauri/tauri.conf.json` | `0.1.17` |
| `src-tauri/Cargo.toml` | `0.1.17` |
| `src-tauri/Cargo.lock` (`dizer-trader`) | `0.1.17` |

`npm run build` injects the version from `package.json` as the compile-time
`__APP_VERSION__` (`vite.config.ts`), and `appVersion.test.ts` pins it; both now read
`0.1.17`. A scan for the previous literal returned **no residue** in the four version
files.

## 3. Fix review and targeted verification (items 1–5)

The three defect fixes were reviewed and are covered by passing tests. No unrelated
source change was introduced by this build task.

| Item | What was verified | Evidence |
| --- | --- | --- |
| **2. Radar removal + persistence** | `applyRadarRemove` disarms the ticker's levels, drops radar-day membership, and only untracks if the ticker was actually tracked. A new cross-reload test rebuilds every store from the **same persisted bytes** and asserts the symbol is gone from universe and radar while the drawn level survives **disarmed**. | `src/components/panels/__tests__/RadarPanel.test.ts`, `src/universe/__tests__/{persistenceStorage,radarDay,TickerUniverseStore}.test.ts` — 114 passed |
| **3. Diagnostics OFF ⇒ no backend forwarding** | `rtLog`'s Tauri `emit` (the `debug_log` IPC sink) now requires `liveDiagnosticsEnabled()`; while OFF **no** `invoke` is issued. | `src/market-data/__tests__/rtLog.test.ts` — asserts `invoke` not called |
| **4. Diagnostics ON ⇒ useful Copy Report** | COPY REPORT is built by the pure `buildDiagnosticsReport(...)`: always carries `version`, `buildVersion`, `runtime`, `selectedTicker`; adds `live`/`drag`/`tape`/`pipeline` only while that toggle is on — never a fabricated reading, never a credential. | `SettingsPanel.test.ts` — asserts `live` is a populated string when ON and `null` when OFF; no secret tokens in the JSON |
| **5. Gate cannot cause a backlog** | The gate simply **skips forwarding nothing is queued**. A new test floods **500** lines while OFF (zero invokes), then turns ON and asserts the suppressed flood is **not replayed** — the next low-frequency line forwards exactly once. | `src/market-data/__tests__/rtLog.test.ts` |

Note (item 3/4): the unconditional `console.log` audit trail is unchanged, so the
diagnostics the tests and the historic audit rely on still exist when OFF; only the
expensive backend IPC is suppressed.

## 4. Verification results (item 7)

| Check | Command | Result |
| --- | --- | --- |
| Unit/integration tests | `npx vitest run` | **2095 passed**, 0 test failures, 3 skipped |
| — pre-existing file-level failures | — | 5, all `interaction-test/*.mjs` (Playwright/browser scripts, not vitest suites): `candle.tns.symbolswitch.mock`, `drag.5x.cancel.mock`, `drag`, `freshness.mock`, `paper.orders.mock`. Zero real assertion failures. |
| TypeScript | `npx tsc --noEmit` | exit **0** |
| Frontend build | `npm run build` | exit **0** (Vite) |
| Rust check | `cargo check --release --bin dizer-trader` | exit **0**, warnings only |

## 5. Launch evidence (detached, restart-survivable)

| Item | Value |
| --- | --- |
| Mechanism | WMI `Win32_Process.Create` — `build-control.ps1 launch -Version 0.1.17` |
| Launch result | `LAUNCHED via wmi-classic: returnValue=0 pid=36652` |
| Orchestrator PID | **36652** |
| Process creation time | 2026-10-13T16:14:06.6263710+08:00 |
| Run startTime | 2026-10-13T16:14:08.4077412+08:00 |
| finishTime / exitCode | 2026-10-13T16:39:10.0769636+08:00 / **0** |
| Run message | **`verified`** |
| Status file | `src-tauri/target/build_runner/build_status.json` (`phase=COMPLETED`) |

Launched through the WMI provider host, so the runner is outside the invoking shell's
job/console tree and survives an OpenCode disconnect/restart. No second build was
started (the task authorized exactly one).

## 6. Build timeline (from the phase logs)

```
phase1  cargo check --release --bin dizer-trader (… --message-format=json)
        16:14:08 COMMAND  …  16:14:41  EXIT 0
phase2  npm run tauri build -- --bundles nsis
        16:14:41 COMMAND  (log line 377)
            Compiling dizer-trader v0.1.17 (…\src-tauri)
                Finished `release` profile [optimized] target(s) in 23m 19s
                Built application at: …\src-tauri\target\release\dizer-trader.exe
                    Info Patching …dizer-trader.exe with bundle type information: nsis
         Info Target: x64
            Running makensis to produce …\Dizer Trader_0.1.17_x64-setup.exe
                Finished 1 bundle at:
            C:\…\src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.17_x64-setup.exe
        16:39:07 EXIT 0  (log line 472)
```

The phase-2 log contains `Finished 1 bundle at:` for 0.1.17 and **EXIT 0**; the only
remaining messages are non-fatal `unused variable`/`dead_code` warnings in the
*tool* binaries (`bars_benchmark`, `bars_scheduler_conformance`), not the app.

## 7. Preservation (nothing destroyed)

- All prior installers intact in `…\bundle\nsis\`: **0.1.11, 0.1.12, 0.1.13, 0.1.14,
  0.1.15, 0.1.16** — plus the new **0.1.17**.
- Logs are **appended**, not truncated: `phase1_cargo_check.log`, `phase2_tauri_build.log`
  retain the earlier 0.1.16 run as well.
- The earlier stale lock remains archived: `build.lock.stale.20261013134152`.
- The previously reported 0.1.16 false failure and its evidence are preserved.
- Paper-only: no live/broker write path was touched.

## 8. What was NOT done

- No second/duplicate build; no automatic retry.
- No credentials, OpenD, or caches modified.
- No commit / push / reset / stash — the working tree stays as-is.
- No prior installer deleted or overwritten by hand.

## 9. Native acceptance (still required — NOT claimed)

Installing and exercising the app is a user step; the drag and freshness items remain
**unverified** until native Copy Report evidence is returned.

### Setup
1. Install `Dizer Trader_0.1.17_x64-setup.exe` (path/size/SHA256 in §1). Preserve the
   0.1.16 installer; do not uninstall anything.
2. Launch from Start Menu / desktop (**not** from source).
3. Settings → confirm **VERSION** reads **0.1.17**. This is the first acceptance gate; if
   it reads anything else, stop and report a stale install.
4. Settings → **ADVANCED DIAGNOSTICS** → switch diagnostics **ON** only while collecting
   evidence (default OFF; leave OFF in normal use).

### Drag test (5 drags)
5. Select a ticker with visible movement; open the 1m chart.
6. Double-click the plot to reset; create one horizontal level.
7. Drag the **same** level 5 consecutive times (press band, move ~50px, release). Each
   release must commit (level label price updates).
8. After drag 5, press **Escape**; confirm no stuck overlay/selection.
9. Click **COPY REPORT**; save the clipboard text.
   Pass = 5/5 commits. Fail = note which drag failed and whether the level froze.

### Candle + Time & Sales freshness (run while the US session is OPEN)
10. Watch **Time & Sales** for 60s and the 1m forming candle for tick movement.
11. **COPY REPORT** and compare:
    - `pipeline.providerEventMs` vs `storeUpdateMs` vs `chartUpdateMs` — provider
      advancing while store/chart stall ⇒ rows die in routing/admission; nothing
      advancing ⇒ provider side (or a closed market — check session first).
    - `tape.incoming` vs `accepted` vs `rejected` — always `incoming == accepted + rejected`.
    - Per-capability ages in MARKET DATA: quotes fresh + bars/trades stale ⇒ admission
      starvation, not market closure (a closed market reads CACHED, never LIVE).
12. Save the report unedited as `DIZER_NATIVE_0.1.17_EVIDENCE_<ticker>_<date>.txt`.

### Expected Copy Report shape
13. The report must contain `live`, `drag`, `tape`, `pipeline`, `selectedTicker`,
    `version`, `buildVersion`, `runtime`. With diagnostics ON the gauges populate;
    `version` and `buildVersion` must both read `0.1.17` (and `runtime` = `tauri`). If
    `version` ≠ `buildVersion`, a stale executable is running — reinstall from the §1
    artifact.

### Share
14. Send the evidence file(s) plus: Windows version, install path, VERSION row value,
    drag 1–5 results, and T&S observation.

---

**Bottom line:** exactly one detached build produced
`Dizer Trader_0.1.17_x64-setup.exe` — **2,743,939 bytes**, SHA256
`9EBA75C2BB860DE2036E65A29773F0BE9ED700CCE0A2E76295069ADB162BA38B`, version **0.1.17**,
with phase-1 and phase-2 both exiting **0** and the orchestrator reporting
`phase=COMPLETED`, `message=verified`. All tests (2095), `tsc`, the Vite build and the
Rust check pass; prior installers and logs are preserved. Native acceptance remains a
user step.
