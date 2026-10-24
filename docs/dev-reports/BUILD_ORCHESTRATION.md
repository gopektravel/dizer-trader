# Build Orchestration — Robust Long-Running Builds (survives OpenCode restarts)

Status: **implemented and tested** (see Test Results at the end). No application
source was changed; this is build tooling only.

## Root cause (the Beta 0.1.16 build that died)

The Beta 0.1.16 NSIS build (`scripts/build-tauri-0.1.16.ps1`, runner PID 39544,
started 2026-10-13 12:30:04 +08:00) was launched **from an OpenCode shell**. It
therefore lived inside OpenCode's process job/console tree:

```
OpenCode shell
  └─ powershell.exe 39544 (runner)
       └─ cmd.exe 35340 → node.exe 39612 → cmd.exe 22252 → node.exe 28916 (tauri/vite)
            └─ cargo.exe 25712 → rustc.exe ×5   (release codegen)
```

When the OpenCode server/desktop restarted, the entire job tree was terminated
mid-compile (last object file written 12:59:58). Because the kill was abrupt:

- the runner never reached its `catch`/`finally`;
- **no `FAILED_*` marker was written** — `build_status.json` stayed at
  `phase: "STARTED"` and `build.lock` still held the dead PID 39544 (**stale lock**);
- no installer was produced (0.1.11–0.1.15 installers untouched).

Every "long shell wait" (`Wait-Process -Timeout 3000`, blocking reads) was also
doomed: OpenCode cancels the shell on restart, so any monitor that depended on the
shell staying connected died with it. The build itself must not depend on the
shell at all.

## What changed

Kept the proven phase logic (cargo check → tauri NSIS build) and added a
restart-survivable lifecycle:

| File | Purpose |
| --- | --- |
| `scripts/build-orchestrator.ps1` | The detached runner. Same phases as `build-tauri-<ver>.ps1`, plus exclusive lock (PID **and** process creation time), atomic status writes, heartbeat, bounded polling, installer version/size/SHA256 verification. |
| `scripts/build-control.ps1` | Fast CLI: `status` / `launch` / `wait` / `logs` / `clear-stale`. Launch uses the **WMI `Win32_Process` provider**, so the runner is created outside the caller's job object and does not depend on the launching shell. |
| `scripts/build-orchestration-test.ps1` | Self-test harness using harmless simulated processes (never a real build). |

### Why WMI launch survives restarts

`[WMIClass]'Win32_Process'.Create(...)` is serviced by the WMI provider host
(`WmiPrvSE.exe`), not by the OpenCode shell. The new process:

- is **not a member of OpenCode's job object** (so a job-tree kill does not reach it);
- has **no inherited console** from the caller;
- keeps running after the launching shell exits.

### No long blocking waits

- The orchestrator polls `$proc.HasExited` in 2-second steps and refreshes an
  atomic heartbeat — it never blocks for the whole build.
- `build-control.ps1 status` is read-only and returns in well under 5 seconds.
- `build-control.ps1 wait` is **bounded** (default 30 s) and returns as soon as the
  state is not `RUNNING`. Callers repeat it; nothing blocks for the whole build.
- `Start-Process -Wait` is never used for the whole build; no bare `Wait-Process`
  without a short timeout anywhere.

### Atomic status, full logs

- Status/lock files are written to a temp file and `Move-Item`-d over the target
  (same volume) — a killed writer can never leave a half-written status file.
- Full phase logs are preserved: `phase1_cargo_check.log`, `phase2_tauri_build.log`,
  `simulate.log`, plus `orchestrator.log` and `build_output.log`.

## Status semantics

`powershell -File scripts/build-control.ps1 status` prints one line per field and a
`STATE=` line:

| STATE | Meaning |
| --- | --- |
| `RUNNING` | Lock owner PID is alive **and its process creation time matches the lock**, and the heartbeat is fresh (≤ 120 s). |
| `COMPLETED` | Terminal phase `COMPLETED` recorded; installer path/size/SHA256 recorded. Persists with no live lock. |
| `FAILED` | Terminal `FAILED_*` phase with `exitCode`. Persists with no live lock. |
| `STALE` | Lock exists but the owner is dead / creation time mismatched (PID reused), a `STARTED`-style phase with no live lock, or a live owner whose heartbeat is > 120 s old (hung). |
| `UNKNOWN` | No lock and no recognizable status. |

### Stale-lock rule (PID + creation time)

A lock is considered live only if the recorded PID exists **and** its actual
creation time matches the recorded creation time within 3 seconds. This defeats
PID reuse: a dead build's lock can never be mistaken for a live one merely because
its number was recycled.

`launch` and the orchestrator both reclaim a stale lock by **archiving** it to
`build.lock.stale.<timestamp>` (never a silent delete), then proceeding. A
cancelled status check cannot kill a build: `status`/`wait`/`logs` never signal
any process.

## How future builds should be launched and monitored

Launch (detached; returns immediately):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-control.ps1 launch
# version is auto-detected from src-tauri/tauri.conf.json; override with -Version x.y.z
```

Monitor (short, repeatable, safe to cancel):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-control.ps1 status
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-control.ps1 wait -Timeout 30
```

- `status` exits 0 always; read `STATE=`.
- `wait` exits 0 = COMPLETED, 20 = FAILED, 30 = STALE, 2 = still RUNNING (call again),
  40 = UNKNOWN.
- `logs` shows the tail of the phase logs.
- `clear-stale` archives a stale lock only (never touches a live build).

Reconnect after an OpenCode restart: just run `status` again — state is derived
from the lock + status files and a live process query, so monitoring resumes with
no in-memory state. If the runner itself was killed by an OS-level event, `status`
now reports `STALE` instead of a misleading `STARTED`, and `launch` will safely
reclaim the lock.

## Safety

- No application source, credentials, OpenD, or caches are touched.
- Existing installers are never deleted; the orchestrator only reads the target
  installer to hash it.
- Duplicate launches are rejected by the authoritative lock inside the
  orchestrator (and fast-failed in `launch`).
- The test harness uses only simulated `ping` processes in
  `src-tauri/target/build_sim` and cannot build or install anything.

## Implementation notes (environment edge cases found and fixed)

All four were found by (or confirmed with) the test harness and fixed; they matter
because the repository lives under **OneDrive**, which briefly locks files while
syncing.

1. **`Start-Process -PassThru` does not populate `ExitCode`** for a redirected,
   hidden process in this environment. Fixed by running each phase through a
   generated `.cmd` wrapper that writes `%ERRORLEVEL%` to a temp file; the wrapper
   is the authoritative exit-code source (with `$proc.ExitCode` only as fallback).
2. **Launch confirmation could read a previous run's status.** `launch` now waits
   for the *new* run (status `startTime` changed) or `RUNNING`, so a lingering
   `COMPLETED` status can never make a real launch look failed.
3. **Transient OneDrive sharing violations on log/status writes.** Log appends
   (`Add-Log`), atomic status writes (`Write-JsonAtomic`) and stale-lock archiving
   (`Move-WithRetry`) all retry; a status-write failure logs a warning instead of
   aborting the build. Without this, a sync lock on a log file aborted a phase.
4. **A `.cmd` phase command must be invoked with `call`.** Phase 2 runs `npm`, which
   resolves to `npm.cmd`. In a batch wrapper, invoking another `.cmd` **without
   `call`** does not return to the caller: `set RC=%ERRORLEVEL%` and the rc-file write
   never ran, the rc file was missing, and the orchestrator defaulted the exit code
   to **1** — reporting `FAILED_TAURI_BUILD` for the Beta 0.1.16 build even though
   Tauri had written the installer. Fixed by prefixing the wrapper command with
   `call` (external `.exe` phases such as `cargo` were never affected). The
   `-SimulateCommand` hook and check **T8** pin the fix.

## Test Results

Filled from `src-tauri/target/build_sim/RESULTS.txt` (run of the detached
`scripts/build-orchestration-test.ps1`). Final run: **PASS=17, FAIL=0** (77.2 s),
using simulated `ping` and harmless `.cmd` shims — no Tauri build was run.

| Check | Requirement | Result |
| --- | --- | --- |
| T1_launch_starts_build | a launch starts a real detached build | PASS (RUNNING, launch exit 0) |
| T1_survives_launching_shell_exit | launch survives the initiating shell exiting | PASS (RUNNING after the launcher process exited) |
| T3_reconnect_finds_same_pid | reconnecting finds the existing process | PASS (same PID + creation time across independent checks) |
| T2_monitoring_readonly_never_kills | monitoring survives cancellation | PASS (3/3 read-only checks, build still RUNNING) |
| T2_build_still_running_after_checks | a cancelled status check never kills the build | PASS |
| T4_duplicate_rejected | duplicate launch is rejected | PASS (`BUILD ALREADY RUNNING … Duplicate launch rejected`, exit 1) |
| T5_completed_state | completed status is recorded | PASS (COMPLETED) |
| T5_completed_persists | completed status persists | PASS (COMPLETED with no live lock) |
| T6_failed_launch_started | the failing run actually starts | PASS (RUNNING, launch exit 0) |
| T6_failed_state | failed status is recorded | PASS (FAILED) |
| T6_failed_exit_code_42 | the real exit code is preserved | PASS (exitCode=42) |
| T6_failed_persists | failed status persists | PASS |
| T7_stale_detected | stale locks are detected safely | PASS (STALE for a fake lock with PID 999999) |
| T7_stale_reclaimed_and_ran | a stale lock is reclaimed and the build runs | PASS (RUNNING → COMPLETED) |
| T7_stale_lock_archived | the stale lock is archived, not lost | PASS (archived to `build.lock.stale.*`) |
| T8_cmd_shim_success | a `.cmd` phase returns its exit code (the `npm`/`.cmd` regression) | PASS (shim exit 0 → COMPLETED, exitCode 0) |
| T8_cmd_shim_failure_exit7 | a failing `.cmd` phase preserves its real exit code | PASS (shim exit 7 → FAILED, exitCode 7) |

The failing-sim exit code (42) was also confirmed independently by running the
orchestrator directly: exit 42, phase `FAILED_TAURI_BUILD`, `exitCode: 42`.

### Real Beta 0.1.16 run (2026-10-13)

The single authorized real build was launched with this tooling and produced
`Dizer Trader_0.1.16_x64-setup.exe` (2,742,975 bytes; SHA256
`3043966F53C1D6B4C3D288E3660F3A229BB134F99AB5BE150064FA96232F761C`). The run tripped
implementation note 4 (the `npm`/`.cmd` wrapper bug), so its `build_status.json`
wrongly reads `FAILED_TAURI_BUILD`; the installer itself was verified and the bug is
fixed and now covered by T8. Full details in
`docs/dev-reports/BETA_0.1.16_REPORT.md`.
