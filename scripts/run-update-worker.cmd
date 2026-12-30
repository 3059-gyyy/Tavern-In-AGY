@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
set "PS1=%SCRIPT_DIR%launch-update-worker.ps1"
if not exist "%PS1%" exit /b 1
set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE=powershell.exe"
"%PS_EXE%" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "%PS1%"
exit /b %ERRORLEVEL%
