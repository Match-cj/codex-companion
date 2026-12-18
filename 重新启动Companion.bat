@echo off
set "PS=%WINDIR%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "LAUNCHER=%LOCALAPPDATA%\Programs\CodexCompanion\Start Codex Companion.ps1"
if not exist "%LAUNCHER%" (
  echo Launcher not found: %LAUNCHER%
  pause
  exit /b 1
)
"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%LAUNCHER%" -Resume -NoBrowser
echo.
echo Codex Companion restarted.
timeout /t 3 >nul
