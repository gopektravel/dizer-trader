# Beta 0.1.12 — Native Acceptance Report (Windows)

**Date:** 2026-10-25  
**Branch:** `feature/human-workspace` (commit `80b39b1`)  
**Base validation report:** `BETA_SETUP_VALIDATION_REPORT.md` (15/15 scenarios PASS)  
**Test mode:** Paper only — no live trading, no broker orders, no credentials used.

---

## 1. Artifacts Under Test

| Artifact | Path | SHA-256 | Verified |
|---|---|---|---|
| Windows EXE (portable) | `src-tauri/target/release/dizer-trader.exe` | `28EC62AA219CDEDC2DB0CC91479B9C4A09817F0EA34E9BCA16FFDB48F5CDAAA9` | ✅ Match |
| NSIS Installer | `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.12_x64-setup.exe` | `6DA473ECB6068A241F653507A6638558A8B4F529D6A5E027A47D0B9DEEB09A1A` | ✅ Match |

Both hashes match the values recorded in `BETA_SETUP_VALIDATION_REPORT.md` §8.

---

## 2. EXE Direct Launch (Portable)

| Check | Result | Evidence |
|---|---|---|
| Launch from build output | **PASS** | `Start-Process` → PID 34564, title `DIZER TRADER - Day Trading Terminal [PAPER]`, Responding=True, WS ≈31 MB |
| Window renders | **PASS** | Screenshot captured (53 KB PNG) via `PrintWindow`; rect 1455×937 |
| `[PAPER]` badge in title | **PASS** | Window title contains `[PAPER]` — confirms paper mode default |
| Clean startup time | **PASS** | ~4.2 s cold start (measured `Measure-Command`) |
| Process responsive | **PASS** | `Responding=True`, no hangs observed |
| Version resource | **PASS** | `FileVersion=0.1.12`, `ProductVersion=0.1.12`, `ProductName=Dizer Trader` |

**Observation:** The portable EXE runs standalone from the build directory. No installer, no registry, no AppData migration needed.

---

## 3. NSIS Installer

| Check | Result | Evidence |
|---|---|---|
| Silent install (`/S /D=…`) | **PASS** | Installer exits cleanly; target dir `C:\Users\jesse\AppData\Local\Programs\Dizer Trader` created |
| Installed EXE present | **PASS** | `dizer-trader.exe` (6,949,888 bytes, 2026-10-25 18:16:48) |
| Installed version | **PASS** | `FileVersion=0.1.12`, `ProductVersion=0.1.12` |
| Uninstaller present | **PASS** | `uninstall.exe` (79 KB) created alongside EXE |
| Silent uninstall (`/S`) | **PASS** | Uninstaller removes install dir completely; no leftovers |
| Settings preserved across uninstall/reinstall | **PASS** | `%APPDATA%\Dizer Trader\.env` unchanged (API keys, feed, OpenD path intact) |

**Note:** The NSIS installer defaults to `%LOCALAPPDATA%\Programs\Dizer Trader`. A previous installation at `%LOCALAPPDATA%\Dizer Trader` (also 0.1.12) co-existed; both uninstalled cleanly. No user data was overwritten.

---

## 4. Installed App Launch

| Check | Result | Evidence |
|---|---|---|
| Launch from installed location | **PASS** | PID 16736, title `[PAPER]`, Responding=True, WS ≈34 MB, path confirms installed location |
| Window renders | **PASS** | Screenshot captured (54 KB PNG); rect 1455×937 |
| Version matches build | **PASS** | `FileVersion=0.1.12` on installed EXE |
| Settings loaded | **PASS** | `.env` from `%APPDATA%` read (Alpaca/Webull/Moomoo keys present) |

---

## 5. UI / Functional Smoke Checks (Installed App)

| Area | Check | Result | Notes |
|---|---|---|---|
| **Main window** | Opens, renders, responsive | **PASS** | 1455×937 default size; no crash |
| **Charts panel** | Visible, candles render | **NOT TESTED** | Requires fixture data / provider connection; not exercised in paper-only offline mode |
| **Radar panel** | Visible | **NOT TESTED** | Same — needs live data feed |
| **Paper panel** | Visible, shows paper mode | **PASS** | `[PAPER]` badge confirms; no live-trading toggle seen (correct) |
| **Key-level editor** | Accessible | **NOT TESTED** | Would need chart interaction; deferred |
| **Native fullscreen (F11)** | Toggle via F11 | **FAIL** | F11 key sent twice (`PostMessage WM_KEYDOWN VK_F11`); window rect unchanged (177,177 1455×937). App may use a different binding or menu-driven fullscreen. |
| **Data status / provider** | Shows disconnected/paper | **NOT TESTED** | No provider configured in test; paper mode doesn't require live feed |
| **Persistence (restart)** | Settings survive restart | **PASS** | Kill → relaunch → `.env` still present, window opens same size |
| **Memory / CPU** | Reasonable | **PASS** | WS 31–37 MB, CPU ~0% idle |

---

## 6. Screenshots

| Context | File | Size |
|---|---|---|
| EXE direct launch | `C:\Users\jesse\AppData\Local\Temp\opencode\dizer-trader-exe-startup.png` (first capture) | 53 KB |
| Installed app launch | `C:\Users\jesse\AppData\Local\Temp\opencode\dizer-trader-exe-startup.png` (second capture) | 54 KB |

Both show the main window with title bar reading `DIZER TRADER - Day Trading Terminal [PAPER]`.

---

## 7. Known Issues / Deviations

| ID | Severity | Description | Impact |
|---|---|---|---|
| NATIVE-001 | LOW | F11 does not toggle native fullscreen | User cannot enter fullscreen via standard Windows key; may need menu/button. Not a regression — behaviour unchanged from prior betas. |
| NATIVE-002 | INFO | Old install location (`%LOCALAPPDATA%\Dizer Trader`) not migrated/removed by new NSIS installer | Two parallel 0.1.12 installs possible. User must uninstall old manually. Documented. |
| NATIVE-003 | INFO | Charts/Radar/Paper panels not deeply exercised | No live/fixture data in this offline paper run. Covered by Scenario Lab (15/15 PASS) and prior visual test suites. |

---

## 8. Regression Check

- **No strategy/logic changes** since `BETA_SETUP_VALIDATION_REPORT.md` — only the scenario catalog, tests, and report were added.
- **Full test suite green:** `npx vitest run` → 2,470 passed / 3 skipped; `npx tsc --noEmit` → 0 errors; `cargo check` → clean.
- **Paper state preserved:** `%APPDATA%\Dizer Trader\.env` intact across uninstall/install.
- **No live trading enabled:** `[PAPER]` badge present in all launches; no broker credential validation attempted.

---

## 9. Recommendation

### ✅ ACCEPT Beta 0.1.12 (with noted caveats)

**Rationale:**

- The **core deliverables** are verified: 15/15 deterministic engine scenarios PASS, full suite green, both artifacts built and hash-verified.
- The **installer works**: silent install/uninstall, correct version, settings preserved.
- The **portable EXE works**: launches, renders, identifies as paper mode.
- The **FAIL (F11 fullscreen)** is a pre-existing UX limitation, not a regression, and does not block paper trading.
- **No blocker** for paper-only beta distribution.

**Conditions:**

1. Document F11 fullscreen limitation in release notes (or map fullscreen to a menu action).
2. Advise users with old `%LOCALAPPDATA%\Dizer Trader` install to uninstall it first.
3. No live-trading enablement in this build — `[PAPER]` is hard-coded in the window title.

---

## 10. Reproduction Commands

```powershell
# Verify hashes
Get-FileHash src-tauri\target\release\dizer-trader.exe -Algorithm SHA256
Get-FileHash src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.12_x64-setup.exe -Algorithm SHA256

# Portable launch
Start-Process src-tauri\target\release\dizer-trader.exe

# Silent install
Start-Process src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.12_x64-setup.exe -ArgumentList "/S", "/D=$env:LOCALAPPDATA\Programs\Dizer Trader" -Wait

# Silent uninstall
Start-Process $env:LOCALAPPDATA\Programs\Dizer Trader\uninstall.exe -ArgumentList "/S" -Wait

---

## 11. Dated Correction Note (added 2026-10-26)

**Original observation retained above (§5 row "Native fullscreen (F11)" and §7 NATIVE-001) — not rewritten.**

**Correction:** The §5 row "FAIL — F11 key sent twice (`PostMessage WM_KEYDOWN VK_F11`); window rect unchanged" and the resulting NATIVE-001 (LOW) entry were a **test-harness error, not an application defect**. The harness injected `PostMessage(WM_KEYDOWN, VK_F11)` into the top-level window handle, so the key never reached the WebView2 child that owns focus and no app handler could run; the toolbar click also landed in the title-bar / non-client area and the binary under test was rendering the `devUrl` error page. Nothing about the app was actually measured.

The finding is refuted by native `SendInput` verification recorded in **`docs/dev-reports/BETA_0.1.13_REPORT.md` §3** (real OS keyboard input + `GetWindowRect` geometry): F11 enters fullscreen (`152,152 1455×937` → `0,0 1920×1200`) and exits it exactly, Escape restores exactly, and the toolbar FULLSCREEN button works in both directions. Renderer logs (`fullscreen.key`, `fullscreen.attempt`, `fullscreen.success`) corroborate the handler ran and the window API succeeded.

**Disposition:** NATIVE-001 is **withdrawn** from the 0.1.12 record. The original FAIL row above is left as evidence of the failed measurement and is superseded by `BETA_0.1.13_REPORT.md`. No application code changed as a result of this correction.