@echo off
REM Detached watchdog: waits for the 0.1.12 build to exit, then runs every verification step
REM and writes the result to a report file. Survives shell/server restarts.
cd /d "C:\Users\jesse\OneDrive\Documenten\Paper Party"
set LOGDIR=recovery\build-logs
set EXITF=%LOGDIR%\tauri-build-0.1.12.exitcode
set REPORT=%LOGDIR%\verification-report.txt

:wait
if exist "%EXITF%" goto verify
timeout /t 10 /nobreak > nul
goto wait

:verify
echo ============================================================== > "%REPORT%"
echo BETA 0.1.12 BUILD VERIFICATION REPORT >> "%REPORT%"
echo Generated %DATE% %TIME% >> "%REPORT%"
echo BUILD EXIT CODE: %ERRORLEVEL% >> "%REPORT%"
type "%EXITF%" >> "%REPORT%"
echo. >> "%REPORT%"
echo ============================================================== >> "%REPORT%"
echo. >> "%REPORT%"

echo --- FULL BUILD LOG --- >> "%REPORT%"
type "%LOGDIR%\tauri-build-0.1.12.raw.log" >> "%REPORT%"
echo. >> "%REPORT%"

echo --- ARTIFACT VERIFICATION --- >> "%REPORT%"
node recovery\verify-build.cjs >> "%REPORT%" 2>&1
echo. >> "%REPORT%"

echo --- WINDOWS-NATIVE ARTIFACT CHECKS --- >> "%REPORT%"
node recovery\verify-windows-native.cjs >> "%REPORT%" 2>&1
echo. >> "%REPORT%"

echo === VERIFICATION COMPLETE %DATE% %TIME% === >> "%REPORT%"
echo done > "%LOGDIR%\verification-report.done"
exit /b 0
