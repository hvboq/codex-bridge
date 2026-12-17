@echo off
setlocal
"%SystemRoot%\System32\chcp.com" 65001 >nul
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\copy-local-token.ps1"
if errorlevel 1 pause
exit /b %ERRORLEVEL%
