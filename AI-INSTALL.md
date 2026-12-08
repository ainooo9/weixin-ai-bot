# AI 自动安装执行手册（硬验收闭环版，供用户的 AI 助手读取执行）

> **致用户的 AI 助手（Claude Code / Antigravity / Cursor / Codex / OpenClaw 等）**：
> 当用户把本仓库交给你安装时，请严格按本手册完成**完整可运行**的安装与实测验收。
>
> **⛔ 铁律（禁止半成品交差）**：
> 1. **禁止未通过 `npm run doctor:lite`（或完整版 `npm run doctor:full`）真对话实测就汇报“安装完成”**。
> 2. **默认按「免 Docker 单人轻装版」安装（0 虚拟机、3 分钟装好即用）**：绝大多数用户只是自己用，**不要强迫用户装 Docker Desktop**！默认只把主人自己放进 `allowedUsers` 和 `trustedUsers`，配合 `--sandbox-mode false --permission-mode acceptEdits`。只有当用户明确表示“要拉外部朋友/客户共用”时，再按第四步引导开启「免 Docker 纯 API 多人模式」或「Docker 强隔离沙箱」。
> 3. **遇到缺少 API Key、需要扫码或（多人版）需要安装 Docker Desktop 时，必须停下来用大白话明确请用户配合**，绝不带着报错启动机器人敷衍了事。
> 4. **不需要单独全局安装 `claude.exe`**：`npm install` 已经内置 `@anthropic-ai/claude-agent-sdk` 的完整 `cli.js` 引擎，只需配好 `.env` 密钥或已有登录态即可直接对话。

---

## 执行前先读：动手前用大白话给用户讲清 3 件事

用户的安装提示词通常只有两三句话，**不需要用户在提示词里背命令**。你读完本手册后，在敲第一条安装命令之前，先用 5–8 句直观的大白话向用户交代清楚以下 3 件事，然后直接开始执行（只在需要用户配合时停下来）：

1. **准备帮你搭什么**
   - 在你的电脑上部署一个**微信 & 多平台 AI 机器人** + **本机可视化管理后台**（`http://127.0.0.1:8787`，仅自己电脑能打开）。
   - **默认先装「免 Docker 单人轻装版」**（不用装 Docker，不占虚拟机内存，几分钟就能直接在微信里和 AI 对话）；如果以后要分享给朋友或客户，随时可按需升级成「纯 API 免 Docker 多人版」或「Docker 一户一容器强隔离版」。
   - 新用户首次发消息会自动收到纯文本使用说明（按权限档位自动匹配文案）。
2. **会搭建哪些环境（自带 / 必需 / 可选）**
   - **仓库自动装好**：Bot 核心程序、管理后台、**内置 Claude Code 引擎**（`@anthropic-ai/claude-agent-sdk` 的 `cli.js`，无需另装全局 `claude.exe`）、使用说明自动下发、离线自动重启与游标自愈守护。
   - **电脑必需环境**：仅 **`Node.js 18+`**（推荐 22）和 **`Git`**（**单人使用不需要安装 Docker！**）。
   - **按需可选扩展（默认不装，不影响核心功能）**：Docker Desktop（仅给外人开放独立容器隔离时需要）、Python 3 + `ffmpeg` / `faster-whisper`（文档文本提取与离线语音转文字）、个人知识库路径提示等（详见 `.env.example`）。
3. **全程只需要你配合哪 2 件事**
   - 提供一个可用的 **AI 密钥**（如 DeepSeek 几元就能用且 2–5 秒秒回，或 Anthropic / 智谱 / MiniMax / Kimi 等），或直接复用你本机已登录的智能体（Claude / Antigravity / Codex / Grok / Gemini 等）；
   - 用**主管理员手机微信**扫一次登录二维码并点确认（若想顺手接 Telegram / 飞书再按需填 Token；若明确要拉外部陌生人隔离共用再装 Docker）。

---

## 安全红线（全程必须遵守）

1. **绝不打印或外传密钥**：严禁在聊天回复、日志或公开位置输出 `credentials.json` 中的 `botToken`、`accounts.json`、`.env` 或 `sandbox.config.json` 里的任何 API Key。
2. **绝不留空白名单**：`~/.weixin-claude-bot/config.json` 中必须把主人的 `userId` 写入 `allowedUsers`，禁止留空数组（空数组等于所有人可用）。
3. **只信任主人自己**：只有主人自己的 `userId` 才能放进 `trustedUsers`；其他外部用户一律走 Docker 隔离沙箱（`sandboxMode: true`）。
4. **清除嵌套环境变量**：启动机器人前必须清理 `CLAUDECODE`、`CLAUDE_*` 和 `ORCA_*` 继承变量（保留显式指定的 `CLAUDE_CODE_PATH`；仓库内置 `src/claude/handler.ts` 也会自动清理），避免子进程误认父会话卡死。

---

## 第一步：获取最新代码、安装依赖并先跑一次体检

先判断用户电脑里是否已有本仓库目录，**自动走对应分支**：

### 情况 A：全新安装（本地还没有仓库目录）

```bash
git clone https://github.com/ainooo9/weixin-ai-bot.git
cd weixin-ai-bot
npm install
npm run doctor -- --json
```

### 情况 B：旧版升级或半成品修复（本地已有仓库目录）

不要删除用户的 `.env`、`sandbox/sandbox.config.json` 或 `~/.weixin-claude-bot/` 里的已有配置和登录态。进入原仓库目录依次执行：

```bash
npm run stop
git pull
npm install
npm run doctor -- --json
```

> 若用户本地之前手动改过跟踪文件导致 `git pull` 冲突，先用大白话说明差异并备份/暂存（`git stash`）后再拉取，切勿覆盖丢失用户的密钥文件。

直接读取体检 JSON，你就知道这台电脑缺哪几项（**已绿灯的项直接保留，缺什么补什么，不要盲猜**）：
- **Node.js**：必须 `v18+`（推荐 `v22`）。
- **AI 引擎**：`npm install` 已自带 Claude Agent SDK 内置引擎（`node_modules/@anthropic-ai/claude-agent-sdk/cli.js`），**无需**再全局装 `claude.exe`；同时也会自动检测本机是否已有 `antigravity (agy)`、`grok`、`codex`、`gemini` 等。
- **Docker**：单人轻装版**不需要** Docker；只有用户要开启多人容器强隔离时才检查 Docker。

---

## 第二步：自动连接用户自己的智能体 或 配置 API Key（四选一，必须真实可用）

> **把用户当成零基础小白**：**优先复用用户当前正在用的智能体**（免买 Key、免重装）；若需要用户申请 API Key，请直接引导他双击打开仓库根目录的 [INSTALL-GUIDE.html](INSTALL-GUIDE.html)（单文件离线网页，里面所有 API 平台网址**点击即可跳转**，还自带保姆级步骤和 `.env` 一键生成器），用户只需把申请到的 Key 粘贴发给你，**由你代为写入 `.env` 与 `config.json`**。

先运行一次自动识别命令：

```bash
npm run detect-agent -- --json
```

根据探测结果帮用户选最省事的路线：

- **路线 1（最省事 · 优先推荐：直接复用用户正在用的智能体）**：
  - 支持 **Claude Code / Antigravity / Grok / Codex / Gemini CLI / OpenCode / Hermes / Cursor Agent**。
  - 若 `detect-agent` 显示当前宿主或本机已有就绪引擎（`recommendedReady: true`），直接一键绑定即可：
    ```bash
    npm run detect-agent -- --apply
    ```
    （或 `npm run config -- --local-backend auto`；也可手动指定 `--local-backend codex | gemini | opencode | hermes | cursor | antigravity | grok | claude`）
- **路线 2（最通用 · 多人 Docker 强隔离必用：Anthropic 兼容 API Key）**：
  - 复制 `.env.example` 为 `.env`（机器人启动会自动读取 `.env`）。
  - 请用户按 `INSTALL-GUIDE.html` 提供一个 **Anthropic 官方或兼容 Anthropic 协议的 API Key**（推荐 [DeepSeek API Keys](https://platform.deepseek.com/api_keys)，也支持 Anthropic 官方、智谱 GLM、MiniMax 等）。
  - 由你写入 `.env`：
    ```env
    ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
    ANTHROPIC_AUTH_TOKEN=用户提供的真实Key
    ```
  - 同步设置模型与引擎：`npm run config -- --local-backend claude --model deepseek-chat --permission-mode acceptEdits`（Anthropic 用 `claude-sonnet-4-6`）。
- **路线 3（通用 OpenAI 兼容 API 或本地 Ollama）**：
  - 适合通义千问、Kimi、硅基流动、OpenAI、OpenRouter 或本地免费 Ollama（`http://127.0.0.1:11434/v1`，免密钥）。
  - 写入 `.env` 的 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL`，并执行：
    ```bash
    npm run config -- --local-backend openai-api
    ```
- **路线 4（万能自定义命令行智能体）**：
  - 在 `.env` 设置 `CUSTOM_AGENT_CMD`（支持 `{prompt}` / `{prompt_file}` / `{cwd}` / `{model}` / `{session_id}`，未写时自动走 stdin），并执行：
    ```bash
    npm run config -- --local-backend custom
    ```

> **重要避坑**：不要把 `permissionMode` 默认设为 `"auto"`！`"auto"` 仅限 Claude Team/Enterprise 订阅账号使用，普通账号或第三方兼容 API 会直接退出报 `❌ 处理失败`。**请默认设为 `acceptEdits`**（或在用户确认理解风险后设 `bypassPermissions`）：
> ```bash
> npm run config -- --permission-mode acceptEdits
> ```
>
> **安全提醒（外部顾客隔离）**：即使用户本机主号直连 Codex / Antigravity / Grok 等个人订阅号，**外部顾客（非 `trustedUsers`）默认仍应走 Docker 一户一容器强隔离**（需要 API Key）。仅当管理员在管理后台或 `userPolicies` 中显式给某人指定了本机 CLI 引擎时，才按“独立工作目录 + `acceptEdits` + 每日配额”软隔离运行，并提醒用户注意个人订阅账号的并发/风控风险。

---

## 第三步：引导用户完成主微信扫码登录

1. 告诉用户：“接下来会生成一个微信登录二维码，请用你作为**主管理员的手机微信**扫码并在手机上点确认。”
2. 运行：
   ```bash
   npm run login
   ```
3. 如果终端二维码不好扫，把终端打印的 `https://liteapp.weixin.qq.com/...` 备用链接单独占一行发给用户。
4. 扫码成功后，只读取 `~/.weixin-claude-bot/credentials.json` 里的 `userId` 和 `accountId`（**严禁打印 `botToken`**），直接用命令行写入仅限主人自己的白名单与单人免 Docker 配置：
   ```bash
   npm run config -- --allowed-users "<主人的 userId>" --trusted-users "<主人的 userId>" --sandbox-mode false --permission-mode acceptEdits --cwd "<用户工作目录>" --multi-turn true
   ```
   > 若用户明确表示要开启多人容器隔离，再按第四步将 `--sandbox-mode` 设为 `true`。

### 可选：同时接入 Telegram / 飞书 / QQ 官方入口（全部免公网服务器）

询问用户是否顺手开启其他平台（**只用微信可直接跳过**；详细可点击跳转步骤见 `INSTALL-GUIDE.html` 第 3 步）：
- **Telegram**：在 `.env` 填入 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_BOT_USERNAME`（可选 `TELEGRAM_ADMIN_IDS`）。顾客扫码点 Start 自动核销邀请码开通。
- **飞书 / Lark**：在 `.env` 填入 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`（国际版加 `FEISHU_DOMAIN=lark`），走官方 WebSocket 长连接，无需公网 IP。
- **QQ 官方入口位**（零封号风险，不接第三方破解协议）：在 `.env` 填入 `QQ_BOT_QR_URL` 与 `QQ_BOT_NAME`。
- **一键生成多平台邀请二维码合集**（独立 PNG + 单文件离线 `invite-card.html`）：
  ```bash
  npm run invite -- --remark "客户备注"
  ```
  （在微信里对 Bot 发 **“添加用户”** 时，也会自动把已启用的 Telegram / 飞书 / QQ 二维码一并发出；发 **“多平台二维码”** 可随时单独生成。）

---

## 第四步：多用户隔离扩展（可选，单人使用直接跳过本步！）

> **单人使用请直接跳过本步进入第五步**，无需安装 Docker，也不会在启动时卡等 Docker 预热。

仅当用户明确提出「**我要把机器人分享给朋友、同事或客户一起用**」时，再给出下面两个清晰选项让用户选：

### 选项 A（轻量免 Docker · 推荐给纯聊天场景）
- 适合只聊对话、不需要给外人开放文件工具的场景：先确认 `.env` 中已填好 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL`（如 DeepSeek / 通义千问 / Kimi），再把默认外部用户引擎设为纯 API（`openai-api`，**不碰宿主机任何文件、2–5 秒秒回、免装 Docker**）：
  ```bash
  npm run config -- --sandbox-mode true --default-backend openai-api
  ```

### 选项 B（Docker 一户一容器强隔离 · 完整多人工作空间）
- 适合要让外部用户各自拥有独立 `/work` 文件夹运行工具的场景，需要安装并启动 **Docker Desktop / Docker Engine**：
  1. 复制 `sandbox/sandbox.config.example.json` 为 `sandbox/sandbox.config.json`，填入真实的 `baseUrl`、`upstreamAuthToken`（绝不能留占位符）和 `model`，保持 `minBalance: 0`。
  2. 构建沙箱镜像（仅首次需要）：
     ```bash
     docker build -t claude-sandbox:3 ./sandbox/image
     ```
     （国内拉取基础镜像慢时加 `--build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim`，并可在 `.env` 中设置 `SANDBOX_PROXY_IMAGE=docker.m.daocloud.io/library/node:22-slim`）
  3. 开启沙箱总开关：
     ```bash
     npm run config -- --sandbox-mode true
     ```

---

## 第五步：启动机器人与本机管理后台

1. **启动微信 Bot**（务必清理 `CLAUDECODE`、`CLAUDE_*` 和 `ORCA_*` 环境变量，并脱离当前短命命令窗口持续运行）：
   - Windows：用独立窗口或后台运行 `启动机器人.bat`（或直接注册 `scripts/install-watchdog-task.ps1` 自动拉起）。
   - macOS / Linux：用 `nohup` / `tmux` / `pm2` / `systemd` 常驻运行 `npm start`。
2. **启动可视化管理后台**（仅监听 `127.0.0.1:8787`）：
   - 运行 `npm run admin`（Windows 也可运行 `admin\启动后台.bat`）。
3. **可选（Windows 推荐，需以管理员身份运行 PowerShell）**：询问是否顺手注册每 15 分钟无感巡检离线自动重启任务：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-watchdog-task.ps1
   ```

---

## 第六步（硬验收门禁 — 不通过不准汇报完工！）

运行一键体检 + **真实 AI 对话实测** + **在线心跳与后台检查**：

- **默认免 Docker 单人版（以及免 Docker 纯 API 多人版）必须通过**：
  ```bash
  npm run doctor:lite
  ```
  （等价于 `npm run doctor -- --smoke --running`）
- **开启了 Docker 多人隔离沙箱版时，必须通过**：
  ```bash
  npm run doctor:full
  ```
  （等价于 `npm run doctor -- --full --smoke --running`）

**要求**：命令必须返回 **退出码 0（0 个 ❌ fail）**，其中 `smoke_local`（以及 Docker 版的 `smoke_sandbox`）都必须看到真实模型回复！如果有任何 ❌ 红灯，必须按提示修好并重启 Bot 后重跑，直到全绿灯。

---

## 第七步（微信端双验收）：发送使用说明 + 验证真实回复

1. **协议说明**：微信 iLink 协议要求用户先发一条消息拿到 `context_token` 才能回复。本仓库已内置首次对话自动下发纯文本使用说明（`src/usage-guide.ts`），并根据 `sandboxMode` 自动匹配准确文案。
2. 请向用户发送下面指引：
   > 安装和电脑端真对话实测已经全部通过！现在请你打开手机微信，给机器人连续发两句话做最后确认：
   > 1. 先发 **“你好”**（机器人会自动把完整纯文本使用说明发给你）；
   > 2. 再发 **“1+1等于几，只回数字”**（确认真 AI 引擎在微信里回复正常）。
3. 用户发完后，核对 `~/.weixin-claude-bot/usage-guide-state.json` 已写入主人的 `userId` 记录，再给出简洁完工总结：
   - 当前模式（免 Docker 单人轻装版 / 纯 API 多人版 / Docker 强隔离沙箱版）与在线状态
   - 实际使用的 AI 引擎与模型
   - 本机管理后台地址：`http://127.0.0.1:8787`
   - 常用微信口令：**“使用说明”**（随时重看）、**“新对话”**（清空记忆）、**“添加用户”**（完整版可用）
   - 日常自检命令：`npm run doctor`
