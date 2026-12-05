@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Update-SakuraUpstream.ps1" %*
exit /b %errorlevel%
