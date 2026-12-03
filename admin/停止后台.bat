@echo off
setlocal enabledelayedexpansion
set "PORT=8787"
set "TASK=WeChatBotAdmin"
set "FOUND="

schtasks /End /TN "%TASK%" >nul 2>&1

for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  set "FOUND=1"
  echo Stopping admin process PID %%P ...
  taskkill /PID %%P /F >nul 2>&1
)

if not defined FOUND echo No process is listening on port %PORT%.
pause
