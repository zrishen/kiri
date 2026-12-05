@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Set-ProxyMode.ps1" -Mode Off %*
exit /b %errorlevel%
