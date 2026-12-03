@echo off
chcp 65001 >nul

echo 正在停止微信 Claude Bot...
powershell -NoProfile -Command "$n = 0; Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*src/index.ts*' } | ForEach-Object { Write-Host ('  结束进程 PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force; $n++ }; if ($n -eq 0) { Write-Host '  没有正在运行的 Bot 进程。' } else { Write-Host ('  已结束 ' + $n + ' 个进程。') }"

echo.
pause >nul
