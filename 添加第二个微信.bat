@echo off
chcp 65001 >nul
rem 兼容旧入口：现在统一走 添加微信用户.bat（固定流程）
call "%~dp0添加微信用户.bat"
