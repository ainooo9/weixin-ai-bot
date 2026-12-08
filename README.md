# WeChat & 多平台 AI Bot（全功能多智能体隔离版）

[![Clean Cloud VM Verify](https://github.com/ainooo9/weixin-ai-bot/actions/workflows/clean-vm-verify.yml/badge.svg)](https://github.com/ainooo9/weixin-ai-bot/actions/workflows/clean-vm-verify.yml)

基于腾讯 iLink 协议 + **Telegram / 飞书官方长连接** + **QQ 官方入口**的**全功能多平台 AI 机器人**（核心微信模块衍生自 MIT 开源项目 [`crazynomad/weixin-claude-bot`](https://github.com/crazynomad/weixin-claude-bot)）。

一台电脑即可同时托管**多个微信入口、Telegram 与飞书机器人**，支持**自动复用你当前正在用的 AI 智能体（10 种引擎）**、**Docker 一户一容器强隔离沙箱（外部顾客默认）**、**一键同时发出多平台二维码让顾客任选**、**可视化本机管理后台**以及**定时巡检自动恢复守护**。

> 📘 **新手小白安装前必读（双击浏览器离线秒开）**：[INSTALL-GUIDE.html](INSTALL-GUIDE.html)
> （内含一键复制提示词、**全部 API 平台 / 飞书 / Telegram / 软件下载可点击直达网址**、保姆级 API Key 获取与填写步骤、本地离线 `.env` 配置生成器与常见问题。）

```text
微信 / Telegram / 飞书 / QQ ──► 统一消息路由器（白名单 · 邀请码 · 配额 · 自动使用说明）
                                   ├─ trusted（管理员）──► 自动直连你自己的 Agent
                                   │                       (Claude / Antigravity / Grok / Codex /
                                   │                        Gemini CLI / OpenCode / Hermes / Cursor /
                                   │                        OpenAI 兼容 API / 自定义 CLI)
                                   └─ sandbox（外部用户）──► 默认 Docker 一次性容器 (/work 独立目录)
                                                               └─► agent-gateway（真密钥不进容器）
```

---

## 最省事的装法：把下面这几句话发给你的 AI

不想自己敲命令？把下面这段短提示词复制发给你常用的 AI 助手（**Claude Code / Antigravity / Codex / Grok / Gemini CLI / Cursor / OpenCode / Hermes** 等）即可——不管是全新安装还是升级修复旧版，它都会自己去读仓库手册，**优先识别并连接你当前正在用的智能体**，完成全套搭建与验收：

```text
请帮我安装并配置这个微信 & 多平台 AI Bot（如果我电脑里已有旧版，请直接升级修好）：
https://github.com/ainooo9/weixin-ai-bot

动手前先完整阅读仓库里的 AI-INSTALL.md，默认先按免 Docker 单人轻装版给我装好（除非我明确要给外人多人隔离共用，否则不要让我装 Docker），先用大白话告诉我准备做什么和需要我配合什么，再优先识别并复用我当前正在用的智能体（或帮我配置 API Key），完成全部搭建和验收。全程不用让我手动敲命令，需要我提供密钥、扫码或确认时再叫我。
```

> 📘 零基础新手先看离线图文页：[INSTALL-GUIDE.html](INSTALL-GUIDE.html)（含全部 API 申请直达超链接与 `.env` 生成器）
> 🤖 专供 AI 读取的完整手册：[AI-INSTALL.md](AI-INSTALL.md)（配有自动发现入口 [AGENTS.md](AGENTS.md) / [CLAUDE.md](CLAUDE.md) / [GEMINI.md](GEMINI.md)）

---

## 核心功能一览

| 模块 | 说明 |
|---|---|
| **单进程多微信账号** | 主号 + 任意数量附加号共用一个 Node 进程、各自独立轮询游标与会话记忆；管理员在微信里发 **“添加用户”** 即可自动出二维码、扫码后自动写入配置、问备注名并重启生效 |
| **微信内自动发使用说明** | 新用户首次发消息自动下发对应档位的纯文本使用说明（管理员版 / 联网版 / 隔离版，绝不暴露内部参数）；随时发 **“使用说明 / 帮助 / 怎么用”** 可重看 |
| **Docker 多用户强隔离沙箱** | 外部用户默认每条消息起一个**一次性容器**（`--rm`、`--cap-drop ALL`、`--no-new-privileges`、1GB 内存 / 1 CPU 上限），容器里只有该用户自己的 `/work`，看不到宿主机任何文件；内置 `agent-gateway` 反向代理，真实 API Key 仅留在网关，用户容器内无法获取 |
| **可视化本机管理后台** | 访问 `http://127.0.0.1:8787`（仅回环、零外部依赖）：查看消息量 / 活跃用户 / 成功率 / Token / 成本 / 24×7 活跃热力图；在线编辑用户白名单、权限档位、联网策略、每日次数/Token 配额、独立模型与备注标签，配置热加载免重启，带审计日志与原子备份 |
| **多 AI 智能体自动识别（10 种）** | 运行 `npm run detect-agent -- --apply`（或 `--local-backend auto`）自动认出你当前正在使用的 AI 并直连：支持 **Claude Code（内置 SDK）**、**Antigravity**、**Grok**、**Codex**、**Gemini CLI**、**OpenCode**、**Hermes**、**Cursor Agent**、**通用 OpenAI 兼容 API**（DeepSeek / 通义千问 / Kimi / 智谱 / 硅基流动 / OpenRouter / 本地 Ollama）与 **自定义 CLI 命令模板**；支持按人切换并内置模型身份隐藏 |
| **多平台渠道 &amp; 一键出多码** | 同时支持 **微信（iLink）** + **Telegram（官方免费长轮询，扫码点 Start 自动核销邀请码）** + **飞书/Lark（官方免费 WebSocket 长连接，免公网服务器）** + **QQ 官方机器人安全入口位**（不接易封号的第三方协议）。管理员发 **“添加用户”** / **“多平台二维码”** 或跑 `npm run invite`，自动一次发出所有已启用平台的二维码与单文件离线选择卡片 `invite-card.html`，让顾客任选平台 |
| **新手小白离线 HTML 指南** | 根目录自带单文件离线 [INSTALL-GUIDE.html](INSTALL-GUIDE.html)，内含全部 API / 平台 / 软件官网可点击直达超链接、保姆级密钥申请填写步骤与纯本地 `.env` 配置生成器 |
| **文件与音视频收发** | 支持微信图片、文件、语音、视频的加密下载与自动回传（单轮最多 5 个文件、单个 ≤50MB）；内置 Office/PDF 文本提取（`scripts/extract-text.py`）和可选本地离线音视频转写（`scripts/transcribe.py` + `faster-whisper`） |
| **定时巡检与自动重启守护** | `scripts/bot-watchdog.mjs` 定时校验进程存活、心跳新鲜度与每一个附加账号的轮询状态，自动区分“可重启恢复的断线”与“需重新扫码的登录过期”，离线自动后台无感重启并验证恢复 |
| **可选本机扩展（默认关闭）** | 支持按环境变量按需启用：个人知识库路径提示（`KNOWLEDGE_BASE_DIR`）、本机微信聊天记录只读查询（`WECHAT_QUERY_SCRIPT`）、抖音评论区导出 Excel（`MONID_BIN`） |

---

## 环境准备

| 依赖 | 最低版本 | 是否必需 | 说明 |
|---|---|---|---|
| **Node.js** | 18+（推荐 22） | 必需 | 运行 Bot 与管理后台 |
| **AI 密钥或登录态** | — | 必需 | `npm install` **已内置 Claude Code 引擎**（无需单独全局安装 `claude.exe`）；在 `.env` 填 Anthropic / DeepSeek 等兼容 API Key，或使用本机已有 Claude / Antigravity / Grok 即可 |
| **Docker Desktop / Docker Engine** | 任意稳定版 | **可选（单人免装）** | 单人使用或纯 API 多人聊天完全无需安装；仅在开放外部用户独立文件容器强隔离时需要 |
| **Python 3 + ffmpeg** | 3.10+ | 可选 | 文档文本提取（`openpyxl` / `python-docx` / `pypdf`）及本地离线语音转写（`faster-whisper`） |
| **手机微信** | 任意版本 | 必需 | 扫码登录与收发消息 |

---

## 五分钟快速上手

### 1. 克隆并安装依赖

```bash
git clone https://github.com/ainooo9/weixin-ai-bot.git
cd weixin-ai-bot
npm install
```

### 2. 扫码登录主微信账号

```bash
npm run login
```

终端会打印二维码（以及浏览器备用链接），用**主管理员微信**扫码并在手机上确认。凭证会以仅当前用户可读权限（`0600`）保存在 `~/.weixin-claude-bot/credentials.json`（可通过环境变量 `WEIXIN_CLAUDE_BOT_HOME` 修改目录）。

### 3. 连接 AI 引擎并配置单人免 Docker 模式（必做）

```bash
# 方式 A：自动复用你本机已登录的智能体（Claude / Antigravity / Grok / Codex / Gemini 等）
npm run detect-agent -- --apply

# 方式 B：使用 API Key（如 DeepSeek 2–5 秒秒回）：复制 .env.example 为 .env 并填入密钥，然后执行：
npm run config -- --local-backend claude --model deepseek-chat

# 必做：写入自己的微信 userId 白名单（见 ~/.weixin-claude-bot/credentials.json）并关闭单人无需使用的 Docker 预热
npm run config -- --allowed-users "<你的userId>" --trusted-users "<你的userId>" --sandbox-mode false --permission-mode acceptEdits

# 一键体检与真对话验收（推荐每次安装或改动后跑一遍）
npm run doctor
npm run doctor:lite   # 默认免 Docker 轻装版硬验收：真模型回复 + 心跳与后台在线
npm run doctor:full   # Docker 多人强隔离版硬验收：含 Docker 沙箱 + 真模型回复 + 在线检查
```

首次运行后会在 `~/.weixin-claude-bot/config.json` 生成配置文件。请务必把自己的微信 `userId` 加入 `allowedUsers` 和 `trustedUsers`，避免陌生人直接访问。

### 4. 启动机器人与管理后台

```bash
# 启动机器人（Windows 也可直接双击根目录「启动机器人.bat」）
npm start

# 另开终端启动可视化管理后台（Windows 也可双击「admin\启动后台.bat」）
npm run admin
```

浏览器打开 `http://127.0.0.1:8787` 即可看到实时监控与权限管理界面（仅监听本机回环地址，不对外暴露端口）。

---

## 开启 Docker 多用户隔离沙箱

如果要把机器人分享给同事、朋友或客户使用，强烈建议保持 `config.json` 中 `"sandboxMode": true`，让所有非 `trustedUsers` 账号运行在独立 Docker 容器中。

### 1. 准备沙箱配置

```bash
cp sandbox/sandbox.config.example.json sandbox/sandbox.config.json
```

编辑 `sandbox/sandbox.config.json`，填写你的模型服务地址、真实密钥和默认模型（支持 Anthropic 官方或任意兼容 Anthropic Messages 协议的模型接口）：

```json
{
  "image": "claude-sandbox:3",
  "memory": "1g",
  "cpus": "1",
  "pidsLimit": 256,
  "timeoutSec": 180,
  "baseUrl": "https://api.anthropic.com",
  "authToken": "sandbox-placeholder-token",
  "upstreamAuthToken": "填你的真实 API Key",
  "model": "claude-sonnet-4-6",
  "minBalance": 0,
  "defaultNetwork": "gateway"
}
```

> `sandbox/sandbox.config.json` 已被 `.gitignore` 忽略，切勿提交到公开仓库。

### 2. 构建沙箱镜像（只需执行一次）

```bash
docker build -t claude-sandbox:3 ./sandbox/image
```

如果拉取基础镜像较慢，可指定镜像源：

```bash
docker build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim -t claude-sandbox:3 ./sandbox/image
```

### 3. 测试沙箱是否畅通

```bash
node sandbox/launcher.mjs demo-user "在 /work 下写一个 hello.txt 并读出来"
```

### 4. 添加新微信用户（自动隔离）

满足 `sandboxMode: true` 后，任选一种方式：

- **微信里直接发起**（推荐）：用主管理员微信给 Bot 发 **“添加用户”**，Bot 会直接把新二维码发到聊天窗口；让新用户微信扫码确认后自动重启并询问备注名。
- **电脑端脚本**：运行 `npm run add-account`（Windows 可双击根目录 `添加微信用户.bat`）。

新用户默认自动进入隔离沙箱，拥有独立工作目录、独立记忆与每日配额（默认 100 次 / 50 万 token），与其他用户及宿主机互不可见。详细说明见 [docs/添加微信用户流程.md](docs/添加微信用户流程.md) 与 [docs/微信接入与多用户Docker隔离说明.md](docs/微信接入与多用户Docker隔离说明.md)。

---

## 定时巡检与自动恢复守护

如果你希望机器人 7×24 小时稳定在线、断线自动拉起：

```bash
# 手动巡检一次（只检查不重启）
npm run watchdog:check

# 手动巡检并在离线时自动重启
npm run watchdog
```

Windows 一键注册每 15 分钟无感后台巡检计划任务（不弹窗、不抢焦点）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-watchdog-task.ps1
```

---

## 可选功能与环境变量

所有可配置环境变量均整理在 [.env.example](.env.example) 中，按需设置即可（未配置的功能保持默认关闭，不会影响核心运行）：

- **本机知识库路径提示**：设置 `KNOWLEDGE_BASE_DIR`（仅对 `trusted` 直连账号生效，绝不注入沙箱用户）
- **Grok / Antigravity 引擎**：安装对应 CLI 后可通过 `GROK_CLI_PATH` / `GROK_HOME` / `ANTIGRAVITY_CLI_PATH` 覆盖路径，并在管理后台按用户选择引擎
- **本机离线音视频转文字**：本机安装 `ffmpeg` 和 Python `faster-whisper` 后，收到的 ≤5 分钟语音/视频会自动转成文字
- **本机微信聊天记录查询**：配置 `WECHAT_QUERY_SCRIPT` 并在 `config.json` 中启用 `chatQuery.enabled: true`（仅 `trusted` 直连账号可用）
- **抖音评论导出 Excel**：配置 `MONID_BIN` 并设 `ENABLE_DOUYIN_COMMENTS=1`

---

## 项目结构

```text
.
├── src/                        # Bot 核心源码（TypeScript）
│   ├── index.ts                # 主入口：多账号长轮询循环、并发排队、消息路由
│   ├── login.ts                # 主账号二维码扫码登录
│   ├── add-account.ts          # 附加账号扫码接入、写配置与自动重启
│   ├── add-user.ts             # 微信内“添加用户”状态机与备注确认
│   ├── usage-guide.ts          # 首次对话自动下发纯文本使用说明与口令重看
│   ├── env.ts                  # 自动加载 .env 环境变量（零依赖）
│   ├── config.ts               # CLI 配置工具
│   ├── store.ts                # 本地状态持久化（默认 ~/.weixin-claude-bot）
│   ├── media.ts                # 微信文件/图片/语音/视频加解密收发与 outbox 自动回传
│   ├── telemetry.ts            # 请求级事件账本与心跳（不记录聊天正文）
│   ├── chat-query.ts           # 可选：受控聊天查询文本解析与格式化
│   ├── douyin-quota.ts         # 可选：抖音评论抓取每日次数限额
│   ├── wechat-text.ts          # Markdown → 微信纯文本清洗与分段
│   ├── agents/                 # 可插拔多智能体层（10 种引擎 + 自动识别宿主 AI）
│   │   ├── registry.ts         # 引擎注册表与安全解析
│   │   ├── detect.ts           # 自动识别当前宿主智能体与本机已就绪引擎
│   │   ├── cli-adapters.ts     # Codex / Gemini CLI / OpenCode / Hermes / Cursor / 自定义 CLI
│   │   ├── openai-api.ts       # 零依赖通用 OpenAI 兼容 API（含本地多轮记忆）
│   │   └── dispatch.ts         # 统一引擎调度入口
│   ├── channels/               # 多平台渠道与一键多码邀请合集
│   │   ├── invites.ts          # 一次性邀请码生成、过期/撤销与自助白名单开通
│   │   ├── qr-bundle.ts        # 微信 / Telegram / 飞书 / QQ 独立 PNG + 离线 HTML 选择卡
│   │   ├── telegram.ts         # Telegram 官方长轮询适配器（免公网服务器）
│   │   ├── feishu.ts           # 飞书 / Lark 官方 WebSocket 长连接（免公网服务器）
│   │   └── runner.ts           # 外部渠道统一消息路由（复用白名单/沙箱/配额/使用说明）
│   └── claude/
│       ├── handler.ts          # 本机 Claude Agent SDK 调用
│       ├── sandbox.ts          # Docker 沙箱调用桥接与启动预热
│       ├── grok.ts             # 可选：Grok CLI 引擎集成
│       ├── antigravity.ts      # 可选：Antigravity CLI 引擎集成
│       └── concealment.ts      # 模型身份隐私保护提示词
├── sandbox/                    # Docker 多用户隔离沙箱模块
│   ├── image/Dockerfile        # 沙箱容器镜像定义
│   ├── launcher.mjs            # 一次性容器启动、资源限制、超时清理、多轮 resume
│   ├── gateway-proxy.mjs       # 模型网关反向代理（隔离真实 API Key）
│   ├── quota.mjs               # 每日配额账本与可选余额兜底
│   ├── sandbox.config.example.json
│   └── README.md
├── admin/                      # 本机可视化管理后台（零外部依赖，仅 127.0.0.1）
│   ├── server.mjs              # HTTP 服务与安全写接口（审计 + 原子写 + 备份）
│   ├── lib/                    # 指标聚合、策略读写、备注资料、安全删除用户
│   ├── public/                 # 前端页面与图表（纯原生 JS/SVG）
│   ├── scripts/seed-demo.mjs   # 演示数据生成器
│   └── README.md
├── scripts/                    # 运维与媒体辅助脚本
│   ├── detect-agent.ts         # 一键自动识别并绑定当前宿主智能体（npm run detect-agent）
│   ├── invite.ts               # 一键生成多平台邀请码与二维码合集（npm run invite）
│   ├── doctor.ts               # 一键环境体检与真对话硬验收门禁（npm run doctor）
│   ├── bot-watchdog.mjs        # 多账号离线巡检与自动重启守护
│   ├── install-watchdog-task.ps1 / run-watchdog-hidden.vbs
│   ├── stop-bot.mjs            # 按心跳 PID 精确停止 Bot
│   ├── extract-text.py         # Office / PDF 文档文本提取
│   ├── transcribe.py           # 本地离线音视频转写（faster-whisper）
│   ├── douyin-comments.py      # 可选：抖音评论并行抓取导出 Excel
│   └── send-wechat-file.mjs    # 命令行主动给指定微信用户发文件
├── docs/                       # 协议教学、架构设计与运维指南
├── INSTALL-GUIDE.html          # 新手小白「安装前必读」单文件离线指南（含可点击 API 链接与 .env 生成器）
├── AGENTS.md                   # 通用 AI 助手自动发现入口（Codex / Cursor / Grok 等）
├── CLAUDE.md                   # Claude Code 自动发现入口
├── GEMINI.md                   # Antigravity / Gemini CLI 自动发现入口
├── AI-INSTALL.md               # 专供用户 AI 助手读取执行的自动安装与升级验收手册
├── .env.example                # 环境变量配置示例
├── LICENSE                     # MIT License
└── package.json
```

---

## 隐私与安全边界

- **本地存储**：凭证、配置与事件均保存在本地 `~/.weixin-claude-bot/`，不上传第三方服务器；事件账本仅记录用量、耗时与错误分类，**不记录聊天正文**。
- **敏感文件保护**：`credentials.json`、`accounts.json`、`sandbox/sandbox.config.json` 与 `.env` 包含密钥或登录令牌，请妥善保管、切勿提交到 Git 或转发他人。
- **免责与风险提示**：
  - 腾讯 iLink Bot 协议并非官方公开稳定 API，接口行为可能随微信侧变更。
  - `trusted` 档位拥有本机文件读写与命令执行权限，**仅限自己完全信任的管理员微信号使用**；所有外部用户请务必使用 Docker `sandbox` 档位。
  - 标准 Docker 与宿主机共享内核；若面向陌生公网用户商业化部署，建议在 Linux 服务器上叠加 gVisor / Firecracker 内核隔离。

---

## 测试与开发

```bash
# TypeScript 类型检查与构建
npm run build

# 运行全量单元测试（覆盖消息处理、媒体加解密、多引擎、守护脚本、管理后台安全接口）
npm test
```

演示管理后台效果（不碰真实状态目录）：

```bash
node admin/scripts/seed-demo.mjs --days 30 --out admin/.demo-state
WEIXIN_CLAUDE_BOT_HOME="$PWD/admin/.demo-state" SANDBOX_DIR="$PWD/admin/.demo-state/sandbox" ADMIN_PORT=8791 node admin/server.mjs
```

---

## 致谢与开源协议

- 初始协议接入与基础架构源自 [`crazynomad/weixin-claude-bot`](https://github.com/crazynomad/weixin-claude-bot)（MIT License），iLink 协议封装使用 [`weixin-ilink`](https://github.com/crazynomad/weixin-ilink)（基于 `@tencent-weixin/openclaw-weixin`，MIT License）。
- 完整教学与协议原理文档保留在 [docs/](docs/00-overview.md)。
- 本项目基于 **MIT License** 开源，详见 [LICENSE](LICENSE)。
