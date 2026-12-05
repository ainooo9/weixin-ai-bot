@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo 检查是否有残留的 Bot 进程...
node "%~dp0scripts\stop-bot.mjs"
if errorlevel 1 echo 停止旧 Bot 失败，请检查上面的报错；如果继续启动，可能有两个 Bot 同时收消息。

rem 清掉可能从其他 Claude Code 会话继承的环境变量，
rem 否则 bot 调起来的 claude.exe 会认错父会话，卡住不返回。
set "CLAUDECODE="
for /f "tokens=1 delims==" %%v in ('set CLAUDE_ 2^>nul') do if /i not "%%v"=="CLAUDE_CODE_PATH" set "%%v="
for /f "tokens=1 delims==" %%v in ('set ORCA_ 2^>nul') do set "%%v="

echo.
echo 正在启动微信 Claude Bot...
echo 关闭此窗口即停止（或运行 停止机器人.bat）。
echo.
node --import tsx src/index.ts

echo.
echo Bot 已退出，按任意键关闭窗口。
pause >nul
