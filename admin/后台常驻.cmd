@echo off
setlocal
cd /d "%~dp0.."

set "NODE=node"

if defined WEIXIN_CLAUDE_BOT_HOME (
  set "STATE_DIR=%WEIXIN_CLAUDE_BOT_HOME%"
) else (
  set "STATE_DIR=%USERPROFILE%\.weixin-claude-bot"
)
if not exist "%STATE_DIR%" mkdir "%STATE_DIR%"
"%NODE%" admin\server.mjs >> "%STATE_DIR%\admin.log" 2>&1
