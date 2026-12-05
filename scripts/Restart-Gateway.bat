@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Restart-Gateway.ps1" %*
exit /b %errorlevel%
