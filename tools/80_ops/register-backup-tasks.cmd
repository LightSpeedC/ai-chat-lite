@echo off
echo äJén: %date% %time:~0,8%
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0register-backup-tasks.ps1"
echo.
echo èIóπ: %date% %time:~0,8%
pause
