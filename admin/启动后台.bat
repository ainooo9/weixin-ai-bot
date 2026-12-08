@echo off
setlocal
cd /d "%~dp0.."

if defined WEIXIN_CLAUDE_BOT_HOME (
  set "STATE_DIR=%WEIXIN_CLAUDE_BOT_HOME%"
) else (
  set "STATE_DIR=%USERPROFILE%\.weixin-claude-bot"
)
set "LOG=%STATE_DIR%\admin.log"
if not exist "%STATE_DIR%" mkdir "%STATE_DIR%"

netstat -ano | findstr /r /c:":8787 .*LISTENING" >nul
if not errorlevel 1 (
  echo Admin is already running. Opening http://127.0.0.1:8787/
  start "" "http://127.0.0.1:8787/"
  exit /b 0
)

if not exist "%LOG%" type nul > "%LOG%"
echo. >> "%LOG%"
echo [%date% %time%] admin starting >> "%LOG%"

schtasks /Query /TN "WeChatBotAdmin" >nul 2>&1
if not errorlevel 1 (
  schtasks /Change /TN "WeChatBotAdmin" /ENABLE >nul 2>&1
  schtasks /Run /TN "WeChatBotAdmin" >nul 2>&1
) else (
  start "WeChat Bot Admin" /min cmd /c "node admin\server.mjs >> "%LOG%" 2>&1"
)

powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 20;$i++){ try{ $c=[System.Net.Sockets.TcpClient]::new('127.0.0.1',8787); $c.Close(); $ok=$true; break }catch{ Start-Sleep -Milliseconds 500 } }; if(-not $ok){ exit 1 }"
if errorlevel 1 (
  echo Admin failed to start. Check log: %LOG%
  pause
  exit /b 1
)

start "" "http://127.0.0.1:8787/"
echo Admin started.
echo It runs as the hidden scheduled task WeChatBotAdmin.
echo To stop the admin, run the Stop script.
ping -n 3 127.0.0.1 >nul
exit /b 0
