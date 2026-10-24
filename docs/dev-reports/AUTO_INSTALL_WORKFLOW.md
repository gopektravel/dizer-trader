# Auto-Install & Launch Workflow

**Version:** Beta 0.1.19
**Status:** active by default after every verified NSIS build.

This document describes the `BUILD → INSTALL → LAUNCH` chain, how to run each
stage on its own, and how to disable auto-install.

---

## What it does

After a **successful and verified** NSIS build, the workflow:

1. re-checks the installer exists and its SHA256 matches the value recorded by the
   build's own verification step;
2. gracefully closes the running Dizer Trader (and only Dizer Trader);
3. runs the NSIS installer silently (`/S`), without bypassing Windows security or
   elevation;
4. waits for the installer to exit and checks its exit code;
5. **verifies the installed executable** reports the expected version;
6. launches it and confirms the process is alive with a visible main window;
7. reports `BUILD`, `INSTALL` and `LAUNCH` as three separate phases.

Nothing is deleted. It does not uninstall, wipe settings, touch key levels,
paper-trading data, credentials or `.env`, and it never restarts OpenD.

---

## Files

| File | Role |
| --- | --- |
| `scripts/auto-install.ps1` | The install + launch module. Standalone; safe to re-run. |
| `scripts/build-orchestrator.ps1` | Calls it automatically after `COMPLETED`, unless disabled. |
| `scripts/build-control.ps1` | `launch -NoAutoInstall` forwards the opt-out. |
| `src-tauri/target/build_runner/auto_install_status.json` | Per-stage outcome of the last auto-install. |

---

## Usage

### Default (automatic)

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-control.ps1 launch -Version 0.1.20
```

A verified build ends in one of these phases:

| Phase | Meaning |
| --- | --- |
| `COMPLETED_INSTALLED` | Build verified, installed, and launched. |
| `COMPLETED_INSTALL_SKIPPED` | Build verified; auto-install disabled. |
| `COMPLETED_INSTALL_FAILED` | Build verified, but install/launch failed — check `auto_install_status.json`. |

The build still exits `0` in all three cases, because a failed *install* never
means a failed *build*. The installer stays on disk either way.

### Manually, on an existing verified installer

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-install.ps1 -Version 0.1.19
```

Useful switches:

| Switch | Effect |
| --- | --- |
| `-NoLaunch` | Install and verify only; do not start the app. |
| `-WhatIf` | Dry run: performs the checks and closes the app, but **does not** install. |
| `-ExpectedSha256 <hex>` | Require an exact installer hash (highest assurance). Default: cross-checks `build_status.json`. |
| `-SkipInstallCheck` | Skip the SHA cross-check against `build_status.json`. |
| `-Force` | Install even if `build_status.json` does not show a verified build. |
| `-CloseWaitSeconds n` | How long to wait for a graceful close before aborting (default 20). |
| `-InstallWaitSeconds n` | How long to wait for the installer itself (default 300). |

---

## Disabling auto-install

Three ways, all non-destructive:

1. **Per build** — pass the flag through the launcher:
   ```
   scripts/build-control.ps1 launch -Version 0.1.20 -NoAutoInstall
   ```
2. **Environment variable** — for a terminal or a scheduled job:
   ```
   $env:DIZER_AUTO_INSTALL = '0'
   ```
3. **Never call it** — the module is standalone; if `build-control.ps1` is never
   used, nothing changes.

`-WhatIf` is the safe way to see what *would* happen without installing.

---

## Safety guarantees

| Guarantee | How it is enforced |
| --- | --- |
| Never installs an unverified build | Refuses unless `build_status.json` shows `phase=COMPLETED`, `exitCode=0`, a matching version, and an `installerPath` equal to the file on disk. `-Force` overrides. |
| Never installs a tampered/wrong installer | SHA256 must match either `-ExpectedSha256` or the value the build recorded. Mismatch aborts. |
| Never installs the wrong version | The installer's own `FileVersion`/`ProductVersion` must contain `-Version`. Mismatch aborts. |
| Never runs two installs at once | An exclusive `auto_install.lock` whose owner PID is re-checked; a lock held by a live process aborts. Stale locks from dead processes are archived, not trusted. |
| Never force-kills the app | Sends `CloseMainWindow()` and waits. If the app has not closed in time it **aborts and reports**, because a force-kill can lose unsaved work. |
| Closes only Dizer Trader | Matches by process name *and* executable path (`*\Dizer Trader\*`), excluding `uninstall.exe`. |
| Never wipes user data | Deletes nothing; no uninstall, no data-directory writes. |
| Never restarts OpenD, never touches credentials | No such code path exists in the script. `.env` and `opend_path.txt` are never read or written. |
| Paper-only trading | Unchanged; the app's own `[PAPER]` protections are not modified here. |
| Previous installers preserved | Only reads from `bundle/nsis/`; never deletes. |
| No git mutations | Never commits, pushes, resets, stashes or cleans. |

---

## Reporting

`auto_install_status.json` records the final state of the last run:

```json
{
    "version":  "0.1.19",
    "phase":    "LAUNCHED",
    "ok":       true,
    "pid":      15176,
    "at":       "2026-10-14T…",
    "detail":   "installed 0.1.19 and launched (pid 15176)",
    "installedExe":     "C:\\Users\\jesse\\AppData\\Local\\Dizer Trader\\dizer-trader.exe",
    "installedVersion": "0.1.19",
    "launchedPid":      15176
}
```

`phase` is one of `LAUNCHED`, `INSTALLED` (used with `-NoLaunch`), `WHATIF`,
or a `FAILED_*` value naming the exact gate that stopped it.

---

## Verified during 0.1.19

| Test | Result |
| --- | --- |
| Default run on the verified 0.1.19 installer | `BUILD verified → INSTALL exit 0 → installed 0.1.19 → LAUNCHED pid 35956` |
| Run with the app already running (graceful close path) | Found pid 31908 → asked to close → confirmed closed → installed → relaunched pid 26608 |
| Wrong `-ExpectedSha256` | Refused, exit 1 |
| Version mismatch (`-Version 0.1.99`) | Refused, exit 1 |
| `-WhatIf` dry run | Closed the app, **did not** install (exe mtime unchanged), exit 0 |
| Re-run idempotency | Repeated runs install and relaunch cleanly |

---

## Known limitation

The installer binary is named `dizer-trader.exe` while the app's product name is
`Dizer Trader`. `auto-install.ps1` probes several candidate paths
(`%LOCALAPPDATA%\Dizer Trader\…`, `%ProgramFiles%\Dizer Trader\…`) and matches on
whichever exists, so this is handled — but if the install location ever changes,
add the new path to `$candidates` near the bottom of the script.
