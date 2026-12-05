# AI 自动安装执行手册（硬验收闭环版，供用户的 AI 助手读取执行）

> **致用户的 AI 助手（Claude Code / Antigravity / Cursor / Codex / OpenClaw 等）**：
> 当用户把本仓库交给你安装时，请严格按本手册完成**完整可运行**的安装与实测验收。
>
> **⛔ 铁律（禁止半成品交差）**：
> 1. **禁止未通过 `npm run doctor` 真对话实测就汇报“安装完成”**。
> 2. **默认必须按「全功能完整版（含 Docker 多用户隔离沙箱）」安装**；禁止未经用户明确同意就偷偷把 `sandboxMode` 设为 `false` 跳过 Docker（否则微信里发“添加用户”会被安全拦截）。
> 3. **遇到缺少 API Key、需要扫码或需要用户安装 Docker Desktop 时，必须停下来用大白话明确请用户配合**，绝不带着报错启动机器人敷衍了事。
> 4. **不需要单独全局安装 `claude.exe`**：`npm install` 已经内置 `@anthropic-ai/claude-agent-sdk` 的完整 `cli.js` 引擎，只需配好 `.env` 密钥或已有登录态即可直接对话。

---

## 执行前先读：动手前用大白话给用户讲清 3 件事

用户的安装提示词通常只有两三句话，**不需要用户在提示词里背命令**。你读完本手册后，在敲第一条安装命令之前，先用 5–8 句直观的大白话向用户交代清楚以下 3 件事，然后直接开始执行（只在需要用户配合时停下来）：

1. **准备帮你搭什么**
   - 在你的电脑上部署一个**全功能多用户隔离微信 AI 机器人** + **本机可视化管理后台**（`http://127.0.0.1:8787`，仅自己电脑能打开）。
   - 主人微信直连本机 AI 引擎；朋友或同事扫码接入后自动进入独立 Docker 隔离沙箱（每人独立 `/work` 空间，看不到宿主机文件，也拿不到真实 API Key）。
   - 新用户首次发消息会自动收到纯文本使用说明（按权限档位自动匹配文案）。
2. **会搭建哪些环境（自带 / 必需 / 可选）**
   - **仓库自动装好**：Bot 核心程序、管理后台、**内置 Claude Code 引擎**（`@anthropic-ai/claude-agent-sdk` 的 `cli.js`，无需另装全局 `claude.exe`）、使用说明自动下发、离线自动重启巡检脚本。
   - **电脑必需环境**：`Node.js 18+`（推荐 22）、`Git`；完整多人版还需要 **Docker Desktop / Docker Engine**（用来构建 `claude-sandbox:3` 隔离容器镜像）。
   - **可选扩展（默认关闭，不装不影响核心功能）**：Python 3 + `ffmpeg` / `faster-whisper`（文档文本提取与离线语音转文字）、个人知识库路径提示、本机微信聊天记录只读查询、抖音评论导出 Excel（详见 `.env.example`）。
3. **全程只需要你配合哪 3 件事**
   - 提供一个可用的 **AI 密钥**（Anthropic 官方，或 DeepSeek / 智谱 / MiniMax / Kimi 等兼容 API Key），或确认复用本机已登录的 Claude / Antigravity / Grok；
   - 用**主管理员手机微信**扫一次登录二维码并点确认；
   - 确认安装并启动 **Docker Desktop**（默认完整版支持微信内发“添加用户”；若明确只要自己单人使用，回复确认即可切换单人版）。

---

## 安全红线（全程必须遵守）

1. **绝不打印或外传密钥**：严禁在聊天回复、日志或公开位置输出 `credentials.json` 中的 `botToken`、`accounts.json`、`.env` 或 `sandbox.config.json` 里的任何 API Key。
2. **绝不留空白名单**：`~/.weixin-claude-bot/config.json` 中必须把主人的 `userId` 写入 `allowedUsers`，禁止留空数组（空数组等于所有人可用）。
3. **只信任主人自己**：只有主人自己的 `userId` 才能放进 `trustedUsers`；其他外部用户一律走 Docker 隔离沙箱（`sandboxMode: true`）。
4. **清除嵌套环境变量**：启动机器人前必须清理 `CLAUDE_*` 和 `ORCA_*` 继承变量（保留显式指定的 `CLAUDE_CODE_PATH`），避免子进程误认父会话卡死。

---

## 第一步：获取最新代码、安装依赖并先跑一次体检

先判断用户电脑里是否已有本仓库目录，**自动走对应分支**：

### 情况 A：全新安装（本地还没有仓库目录）

```bash
git clone https://github.com/ainooo9/weixin-ai-bot.git
cd weixin-ai-bot
npm install
npm run doctor -- --full --json
```

### 情况 B：旧版升级或半成品修复（本地已有仓库目录）

不要删除用户的 `.env`、`sandbox/sandbox.config.json` 或 `~/.weixin-claude-bot/` 里的已有配置和登录态。进入原仓库目录依次执行：

```bash
npm run stop
git pull
npm install
npm run doctor -- --full --json
```

> 若用户本地之前手动改过跟踪文件导致 `git pull` 冲突，先用大白话说明差异并备份/暂存（`git stash`）后再拉取，切勿覆盖丢失用户的密钥文件。

直接读取体检 JSON，你就知道这台电脑缺哪几项（**已绿灯的项直接保留，缺什么补什么，不要盲猜**）：
- **Node.js**：必须 `v18+`（推荐 `v22`）。
- **AI 引擎**：`npm install` 已自带 Claude Agent SDK 内置引擎（`node_modules/@anthropic-ai/claude-agent-sdk/cli.js`），**无需**再全局装 `claude.exe`；同时也会自动检测本机是否已有 `antigravity (agy)` 或 `grok`。
- **Docker**：默认完整版必需；如未安装或未启动，提示用户先打开/安装 Docker Desktop（见第四步）。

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
  - 请用户按 `INSTALL-GUIDE.html` 提供一个 **Anthropic 官方或兼容 Anthropic 协议的 API Key**（推荐 DeepSeek：`https://platform.deepseek.com/api_keys`，也支持 Anthropic 官方、智谱 GLM、MiniMax 等）。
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
4. 扫码成功后，只读取 `~/.weixin-claude-bot/credentials.json` 里的 `userId` 和 `accountId`（**严禁打印 `botToken`**），直接用命令行写入白名单与管理员（或写 `config.json`）：
   ```bash
   npm run config -- --allowed-users "<主人的 userId>" --trusted-users "<主人的 userId>" --cwd "<用户工作目录>" --multi-turn true
   ```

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

## 第四步：配置 Docker 多用户隔离沙箱（默认必做）

**默认必须完成本步，以保证微信内“添加用户”与多人强隔离全功能可用**：

1. 若 `docker info` 失败，请停下来用大白话给用户提供两个清晰选择：
   - **（推荐）装好并启动 Docker Desktop 后继续**：装完后拥有完整全功能（支持在微信里发“添加用户”拉朋友/同事扫码，每人独立容器互不可见）。
   - **明确只要单人版（不装 Docker）**：仅当用户**明确回复选择单人版**时，才允许运行 `npm run config -- --sandbox-mode false`，并提前告知用户“以后微信里发‘添加用户’会处于关闭状态，等以后装了 Docker 再开启”。
2. Docker 运行正常后：
   - 复制 `sandbox/sandbox.config.example.json` 为 `sandbox/sandbox.config.json`。
   - 填入真实的 `baseUrl`、`upstreamAuthToken`（绝不能留 `REPLACE_WITH_...` 占位符；可复用第二步的兼容 API Key）和 `model`，保持 `minBalance: 0`。
   - 构建沙箱镜像（仅首次需要）：
     ```bash
     docker build -t claude-sandbox:3 ./sandbox/image
     ```
     （国内拉取基础镜像慢时加 `--build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim`，并可在 `.env` 中设置 `SANDBOX_PROXY_IMAGE=docker.m.daocloud.io/library/node:22-slim` 让网关容器也走同一镜像源）
   - 开启沙箱总开关：
     ```bash
     npm run config -- --sandbox-mode true
     ```

---

## 第五步：启动机器人与本机管理后台

1. **启动微信 Bot**（务必清理 `CLAUDE_*` 和 `ORCA_*` 环境变量，并脱离当前短命命令窗口持续运行）：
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

- **全功能完整版（默认）必须通过**：
  ```bash
  npm run doctor:full
  ```
  （等价于 `npm run doctor -- --full --smoke --running`）
- **仅当用户明确选择了单人无 Docker 版时，必须通过**：
  ```bash
  npm run doctor -- --smoke --running
  ```

**要求**：命令必须返回 **退出码 0（0 个 ❌ fail）**，其中 `smoke_local`（以及完整版的 `smoke_sandbox`）都必须看到真实模型回复！如果有任何 ❌ 红灯，必须按提示修好并重启 Bot 后重跑，直到全绿灯。

---

## 第七步（微信端双验收）：发送使用说明 + 验证真实回复

1. **协议说明**：微信 iLink 协议要求用户先发一条消息拿到 `context_token` 才能回复。本仓库已内置首次对话自动下发纯文本使用说明（`src/usage-guide.ts`），并根据 `sandboxMode` 自动匹配准确文案。
2. 请向用户发送下面指引：
   > 安装和电脑端真对话实测已经全部通过！现在请你打开手机微信，给机器人连续发两句话做最后确认：
   > 1. 先发 **“你好”**（机器人会自动把完整纯文本使用说明发给你）；
   > 2. 再发 **“1+1等于几，只回数字”**（确认真 AI 引擎在微信里回复正常）。
3. 用户发完后，核对 `~/.weixin-claude-bot/usage-guide-state.json` 已写入主人的 `userId` 记录，再给出简洁完工总结：
   - 当前模式（全功能 Docker 沙箱版 / 单人简化版）与在线状态
   - 实际使用的 AI 引擎与模型
   - 本机管理后台地址：`http://127.0.0.1:8787`
   - 常用微信口令：**“使用说明”**（随时重看）、**“新对话”**（清空记忆）、**“添加用户”**（完整版可用）
   - 日常自检命令：`npm run doctor`
