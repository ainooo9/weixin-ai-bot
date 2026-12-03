@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo 正在停止微信 Claude Bot...
powershell -NoProfile -Command "$n = 0; Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*src/index.ts*' } | ForEach-Object { Write-Host ('  结束进程 PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force; $n++ }; if ($n -eq 0) { Write-Host '  没有正在运行的 Bot 进程。' } else { Write-Host ('  已结束 ' + $n + ' 个进程。') }"

if defined WEIXIN_CLAUDE_BOT_HOME (
  set "STATE=%WEIXIN_CLAUDE_BOT_HOME%"
) else (
  set "STATE=%USERPROFILE%\.weixin-claude-bot"
)
if exist "%STATE%\accounts.json" (
  move /Y "%STATE%\accounts.json" "%STATE%\accounts.json.disabled" >nul
  echo.
  echo 已关闭多账号模式：附加账号不会再启动。
  echo 附加微信的账号数据保留在 accounts.json.disabled，随时可以改回来。
) else (
  echo.
  echo 当前已经是单账号模式（没有 accounts.json）。
)

echo.
echo 回退完成。请双击 启动机器人.bat 重新启动。
echo.
pause >nul
