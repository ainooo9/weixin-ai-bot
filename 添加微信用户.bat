@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 清掉从其他 Claude Code 会话继承的环境变量
for /f "tokens=1 delims==" %%v in ('set CLAUDE_ 2^>nul') do if /i not "%%v"=="CLAUDE_CODE_PATH" set "%%v="
for /f "tokens=1 delims==" %%v in ('set ORCA_ 2^>nul') do set "%%v="

echo ================================================
echo  添加一个新的微信用户（固定流程）
echo.
echo  也可以直接在微信里给 Bot 发“添加用户”，不用双击本文件。
echo.
echo  1. 下面会生成登录二维码，用【要添加的那个微信】扫码
echo  2. 在手机微信上点确认
echo  3. 扫码成功后，脚本会问你给这个用户起什么备注
echo  4. 脚本会写入账号并自动重启机器人
echo ================================================
echo.

node --import tsx src\add-account.ts

echo.
pause >nul
