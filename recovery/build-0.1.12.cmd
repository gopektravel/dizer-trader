@echo off
REM Fully-detached Beta 0.1.12 Windows packaging run.
REM Writes the real process exit code to a sentinel file so it survives any shell restart.
cd /d "C:\Users\jesse\OneDrive\Documenten\Paper Party"
set LOGDIR=recovery\build-logs
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
set RAW=%LOGDIR%\tauri-build-0.1.12.raw.log
set EXITF=%LOGDIR%\tauri-build-0.1.12.exitcode
if exist "%EXITF%" del "%EXITF%"
echo === BUILD START %DATE% %TIME% ===> "%RAW%"
call npm run tauri build >> "%RAW%" 2>&1
set RC=%ERRORLEVEL%
echo %RC%> "%EXITF%"
echo === BUILD END %DATE% %TIME% RC=%RC% ===>> "%RAW%"
exit /b %RC%
