# BETA 0.1.16 — BUILD REPORT (single authorized detached build)

Status: **installer produced and verified.** One (and only one) real NSIS build was
launched, detached, using `scripts/build-control.ps1`. No source was edited, no
OpenD was restarted, no cache was cleaned, no credentials were touched, and nothing
was committed/pushed/reset/stashed.

> Honesty note: the orchestrator's `build_status.json` records `FAILED_TAURI_BUILD`
> (exit 1). **That is a false failure caused by a bug in the build orchestration's
> exit-code wrapper — not a build error.** The Tauri bundler completed and wrote the
> 0.1.16 installer; see §3–§4. Section 5 documents the wrapper bug and its fix.

---

## 1. The installer (verified artifact)

| Field | Value |
| --- | --- |
| Path | `C:\Users\jesse\OneDrive\Documenten\Paper Party\src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.16_x64-setup.exe` |
| Size | **2,742,975 bytes** |
| SHA256 | **`3043966F53C1D6B4C3D288E3660F3A229BB134F99AB5BE150064FA96232F761C`** |
| ProductVersion | 0.1.16 |
| FileVersion | 0.1.16 |
| Written at | 2026-10-13T14:04:18.6071160+08:00 (during the run) |

Version fields were set before the build in `src-tauri/tauri.conf.json`,
`package.json`, and `src-tauri/Cargo.toml` (all read `0.1.16` at launch).

## 2. Launch evidence (detached, restart-survivable)

| Item | Value |
| --- | --- |
| Launch requested | 2026-10-13T13:41:50.6337063+08:00 |
| Mechanism | WMI `Win32_Process.Create` (`returnValue=0`) |
| Orchestrator PID | **34800** |
| Process creation time | 2026-10-13T13:41:52.3568810+08:00 |
| **Parent process** | **`WmiPrvSE.exe`** (WMI provider host) — *not* an OpenCode shell |
| Run startTime | 2026-10-13T13:41:54.3201979+08:00 |
| Child build processes | `cmd.exe` 25528 → `cargo.exe` 34488 |
| Stale lock reclaimed | archived `build.lock` (dead PID 39544) → `build.lock.stale.20261013134152` |
| Pre-launch evidence copy | `src-tauri\target\build_runner\evidence_prelaunch_0.1.16_20261013_134142\` |

Because the parent is `WmiPrvSE.exe`, the runner is outside the launching shell's
job/console tree: it keeps running when the initiating shell exits and when OpenCode
disconnects/restarts. No duplicate launch occurred.

## 3. Build timeline (from `phase2_tauri_build.log`, the 0.1.16 run)

```
line 312  Compiling dizer-trader v0.1.16 (…\src-tauri)
line 367      Finished `release` profile [optimized] target(s) in 19m 50s
line 368         Built application at: …\src-tauri\target\release\dizer-trader.exe
line 369          Info Patching …\dizer-trader.exe with bundle type information: nsis
line 371     Running makensis to produce …\Dizer Trader_0.1.16_x64-setup.exe
line 372    Finished 1 bundle at:
line 373        C:\…\Dizer Trader_0.1.16_x64-setup.exe
line 376  === [2026-10-13T14:04:20.9582491+08:00] EXIT 1 ===
```

- Phase 1 `cargo check --release --bin dizer-trader` passed (reached phase 2).
- Phase 2 compiled the release binary and produced **exactly one** NSIS bundle.
- A scan of the full phase-2 log for hard errors (`error[E…]`, `error:`, `panicked`,
  `thread … panic`) returned **none**. The only messages are non-fatal
  `unused variable` / `dead_code` warnings.

## 4. Why the recorded exit code is wrong (false failure)

The orchestrator launches each phase through a generated `.cmd` wrapper that captures
the real exit code, because `Start-Process -PassThru` does not populate `ExitCode`
reliably in this environment. During this run the wrapper invoked:

```
npm run tauri build -- --bundles nsis     ← NOT prefixed with `call`
```

`npm` resolves to **`npm.cmd`**. In a batch file, invoking another `.cmd`/`.bat`
**without `call`** does not return to the caller — the outer wrapper ends at that
point, so `set RC=%ERRORLEVEL%` and the rc-file write never execute. The rc file was
never created, so the orchestrator fell back to an empty `$proc.ExitCode` and
defaulted to **1**, writing `phase=FAILED_TAURI_BUILD`, `exitCode=1`.

This was proven empirically with harmless shims:

| Wrapper form | Command | rc file written |
| --- | --- | --- |
| no `call` | `shim.cmd` (`exit /b 7`) | **missing** → orchestrator defaults to 1 |
| `call` | `shim.cmd` (`exit /b 7`) | `7` |
| `call` | `ping …` (external `.exe`) | `0` |

Phase 1 (`cargo`, an `.exe`) was unaffected; only phase 2 (`npm`, a `.cmd`) was hit.

**Net effect:** the build *succeeded*; the harness *reported* failure. The true `npm`
exit code was not captured (the rc file was never written), but the bundler's
`Finished 1 bundle at:` line plus the valid, correctly-versioned installer written to
disk at 14:04:18 are the success signature — Tauri prints that line only after
`makensis` succeeds.

## 5. Orchestration fix (build tooling only — no application source)

- `scripts/build-orchestrator.ps1`: the phase wrapper now runs `call <command>`, so
  `.cmd`/`.bat` shims (`npm`) return and their real exit code is captured. External
  `.exe` phases (`cargo`) are unaffected.
- `scripts/build-orchestrator.ps1` / `scripts/build-control.ps1`: added a
  `-SimulateCommand` hook so the test harness can exercise a real `.cmd` shim.
- `scripts/build-orchestration-test.ps1`: added **T8** — a `.cmd` shim must round-trip
  its exit code (success → `COMPLETED` exit `0`; `exit /b 7` → `FAILED` exit `7`).
  This closes the coverage gap that let the bug through (the old harness only used
  `ping`, an `.exe`).

See `docs/dev-reports/BUILD_ORCHESTRATION.md` for the full change log and the updated
test results.

## 6. Preservation (nothing destroyed)

- All prior installers intact: `0.1.11`–`0.1.15` in
  `src-tauri\target\release\bundle\nsis\`.
- Stale-lock evidence preserved by archiving (not deleting):
  `build.lock.stale.20261013134152`.
- Pre-launch status/lock/logs copied to
  `src-tauri\target\build_runner\evidence_prelaunch_0.1.16_20261013_134142\`.
- Full phase logs retained: `phase1_cargo_check.log`, `phase2_tauri_build.log`
  (all earlier runs of 0.1.14/0.1.15 are appended and preserved).
- `build_status.json` was **left exactly as the orchestrator wrote it** (the false
  `FAILED` record) rather than rewritten, so the run's raw evidence is intact.

## 7. What was NOT done

- No second/duplicate build was started (the task authorized exactly one).
- No automatic retry after the misreported failure.
- No application source, credentials, OpenD, or caches were modified.
- No commit / push / reset / stash.

## 8. Native acceptance (still required — not claimed)

Installing and exercising the app is a user step. Follow
`docs/dev-reports/NATIVE_ACCEPTANCE_PROCEDURE_0.1.16.md`. The first gate is that
Settings → VERSION reads **0.1.16**. The Phase-2 drag fix and Phase-3 freshness items
remain **unverified** until native evidence (Copy Report) is returned.

---

**Bottom line:** the single authorized Beta 0.1.16 build **completed and produced**
`Dizer Trader_0.1.16_x64-setup.exe` (2,742,975 bytes, SHA256 `3043966F…F761C`,
version 0.1.16). The runner's `FAILED` label was a bug in its own exit-code wrapper
(now fixed and regression-tested), not a build failure.
