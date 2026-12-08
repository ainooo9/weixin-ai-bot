# AI 助手自动入口指引

本仓库是**全功能多用户隔离微信 AI Bot**（基于腾讯 iLink 协议，支持单进程多微信账号、Docker 一户一容器隔离沙箱与本机可视化管理后台 `http://127.0.0.1:8787`）。

> **强制要求**：在执行任何安装、升级、修复、配置或启动命令之前，**必须先完整阅读并严格遵循根目录的 [AI-INSTALL.md](AI-INSTALL.md)**。

## 关键摘要（完整步骤与命令以 `AI-INSTALL.md` 为准）

1. **动手前先解释**：先用大白话向用户说明项目用途、会自动装哪些东西，以及整个过程只需用户配合的 2 件事（AI 密钥或复用本机已有智能体 + 手机微信扫码；单人默认免装 Docker）。
2. **新装与旧版修复共用流程**：若用户电脑已有旧目录或半成品安装，按 `AI-INSTALL.md` 第一步的「情况 B：旧版升级与修复」执行（先停旧进程再拉代码、装依赖、跑体检），保留原有配置与登录态。
3. **核心防坑约定**：
   - `npm install` 已内置 Claude Agent SDK 完整引擎，**无需**单独全局安装 `claude.exe`。
   - `permissionMode` 默认设为 `acceptEdits`，**不要**设为 `auto`（仅 Claude Team/Enterprise 订阅可用）。
   - 默认按**免 Docker 单人轻装版**安装（`--sandbox-mode false`，白名单仅放主人自己），绝不强迫单人用户装 Docker；仅当用户明确要分享给外部陌生人时，再按需启用免 Docker 纯 API 多人模式或 Docker 强隔离沙箱。
4. **硬验收与安全红线**：
   - 默认单人版必须通过 `npm run doctor:lite`（退出码 `0`）；开启 Docker 多人沙箱版时必须通过 `npm run doctor:full`，再完成微信端双验收，否则禁止汇报完工。
   - 严禁在聊天或日志中打印任何 Token / API Key；`allowedUsers` 禁止留空数组；只有主人自己的 `userId` 可写入 `trustedUsers`。

## 仓库核心参考文件

- [INSTALL-GUIDE.html](INSTALL-GUIDE.html)：面向零基础小白的单文件离线「安装前必读」指南（含全部 API / 平台可点击跳转网址与 `.env` 生成器）
- [AI-INSTALL.md](AI-INSTALL.md)：AI 自动安装、智能体自动识别（`npm run detect-agent -- --apply`）、多平台配置与硬验收完整手册（唯一执行准绳）
- [README.md](README.md)：项目功能总览、架构说明与手动命令参考
- [.env.example](.env.example)：全部可配置环境变量说明（未配置的可选扩展默认关闭）
- [sandbox/sandbox.config.example.json](sandbox/sandbox.config.example.json)：Docker 多用户隔离沙箱配置模板
