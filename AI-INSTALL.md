# AI 自动安装执行手册（供用户的 AI 助手读取执行）

> **致用户的 AI 助手（Claude Code / Antigravity / Cursor / Codex / OpenClaw 等）**：
> 当用户把本仓库交给你安装时，请严格按本手册自动完成环境排查、下载安装、引导扫码、安全配置、启动服务、验证心跳，并完成最后一步——**在微信 Bot 中向用户发送使用说明**。
> 全程请用直观的大白话与用户沟通，能自己查和自己执行的步骤不要抛给用户手动敲命令。

---

## 安全红线（执行全程必须遵守）

1. **绝不打印或外传密钥**：严禁在回复、日志或公开位置输出 `credentials.json` 中的 `botToken`、`accounts.json` 或任何模型 API Key。
2. **绝不留空白名单**：写入 `~/.weixin-claude-bot/config.json` 时，必须把主人的微信 `userId` 写进 `allowedUsers`，禁止让 `allowedUsers` 保持空数组（空数组等于所有人可用）。
3. **只信任主人自己**：只有主人自己的微信 `userId` 才能放进 `trustedUsers`；任何其他外部用户必须走 Docker 隔离沙箱（`sandboxMode: true`）。
4. **清除嵌套环境变量**：启动 `npm start` 或 `src/index.ts` 前，务必清理当前进程继承的 `CLAUDE_*` 和 `ORCA_*` 环境变量，避免子进程 Claude Code 误认父会话导致卡死。

---

## 第一步：自动排查本机环境（AI 自行检测）

依次检测以下依赖，并记录结果：

1. **Node.js**：运行 `node -v`，需要 `v18+`（推荐 `v22`）。未安装或版本过低时，先帮用户安装或给出官方下载指引。
2. **Git**：运行 `git --version`（若无 git，也可引导下载 ZIP 解压）。
3. **AI 执行引擎（至少具备其一）**：
   - 检查本机 Claude Code：`claude --version`（如未安装且用户希望使用本机 Claude Code，引导运行 `npm install -g @anthropic-ai/claude-code` 并完成登录）。
   - 或检查用户是否打算使用 Docker 沙箱（只需要兼容 Anthropic 协议的 API Key） / Grok CLI / Antigravity CLI。
4. **Docker（可选，多用户共享必选）**：运行 `docker info --format "{{.ServerVersion}}"` 检测 Docker 是否已装并运行。
5. **Python 3 与 ffmpeg（可选）**：检测 `python --version` / `python3 --version` 与 `ffmpeg -version`（用于 Office/PDF 文本提取及 5 分钟内音视频本地离线转文字，不装不影响核心文字与文件收发）。

---

## 第二步：克隆仓库与安装依赖

如当前还不在本仓库目录中，先选择一个干净目录克隆并安装依赖：

```bash
git clone https://github.com/ainooo9/weixin-ai-bot.git
cd weixin-ai-bot
npm install
```

可选运行一次 `npm run build` 验证环境无编译报错。

---

## 第三步：引导用户完成主微信扫码登录

1. 告诉用户：“接下来会生成一个微信登录二维码，请用你作为**主管理员的手机微信**扫码并在手机上点击确认。”
2. 执行：

```bash
npm run login
```

3. 如果终端二维码不好扫，直接把终端输出的 `https://liteapp.weixin.qq.com/...` 备用链接单独占一行发给用户，让用户用微信扫浏览器打开的二维码。
4. 扫码确认后，检查状态目录（默认 `~/.weixin-claude-bot`，或环境变量 `WEIXIN_CLAUDE_BOT_HOME`）：
   - 确认 `credentials.json` 已生成。
   - **只读取其中的 `userId` 和 `accountId`**（切勿打印 `botToken`）。

---

## 第四步：确认使用模式并写入安全配置

用一句大白话向用户确认（如用户前面已说明则直接按其意图配置）：

- **模式 A（只给自己一个人用，最省事，无需 Docker）**：
  - 写入 `~/.weixin-claude-bot/config.json`：
    - `allowedUsers`: `["<主人的 userId>"]`
    - `trustedUsers`: `["<主人的 userId>"]`
    - `sandboxMode`: `false`
    - `permissionMode`: `"auto"`（若用户不是 Claude Team/Enterprise 账号，可在用户同意后改为 `"acceptEdits"` 或 `"bypassPermissions"`）
    - `cwd`: 指定一个用户常用的工作目录
    - `multiTurn`: `true`
  - 提醒用户：当前为单人本机模式，以后如果想让朋友/同事共用，再开启 Docker 沙箱即可。

- **模式 B（多人共享 + Docker 一户一容器隔离，推荐对外分享）**：
  - 确认 Docker 已运行。
  - 复制 `sandbox/sandbox.config.example.json` 为 `sandbox/sandbox.config.json`，请用户提供模型 API 地址（`baseUrl`）、真实 API Key（`upstreamAuthToken`）和默认模型名（`model`），写入后确保该文件不被提交到 Git。
  - 构建沙箱镜像（仅首次需要）：
    ```bash
    docker build -t claude-sandbox:3 ./sandbox/image
    ```
    （国内网络慢时加 `--build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim`）
  - 跑一次沙箱连通性测试：
    ```bash
    node sandbox/launcher.mjs demo-user "回复：沙箱已就绪"
    ```
  - 写入 `~/.weixin-claude-bot/config.json`：
    - `allowedUsers`: `["<主人的 userId>"]`
    - `trustedUsers`: `["<主人的 userId>"]`
    - `sandboxMode`: `true`
    - `defaultPolicy`: `{ "tier": "sandbox", "network": "gateway", "dailyReplies": 100, "dailyTokens": 500000 }`

---

## 第五步：启动机器人与本机管理后台，并验证在线

1. **启动微信 Bot**（注意必须清除 `CLAUDE_*` 和 `ORCA_*` 环境变量，并确保脱离当前短命命令窗口持续在后台运行）：
   - Windows：推荐用独立窗口或后台运行 `启动机器人.bat`，或用 Node 独立启动 `node --import tsx src/index.ts`。
   - macOS / Linux：使用 `nohup` / `tmux` / `pm2` / `systemd` 常驻运行 `npm start`。
2. **启动可视化管理后台**（监听 `http://127.0.0.1:8787`，仅本机可访问）：
   - 运行 `npm run admin`（Windows 也可运行 `admin\启动后台.bat`）。
3. **验证上线（必须检查）**：
   - 等待 5–15 秒，检查 `~/.weixin-claude-bot/telemetry/heartbeat.json` 是否存在且时间戳是最新、`accounts >= 1`、PID 存活。
   - 检查 `http://127.0.0.1:8787/` 返回 HTTP 200。
4. **可选（Windows 长期挂机推荐）**：询问用户是否需要顺手注册每 15 分钟无感巡检离线自动重启任务：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-watchdog-task.ps1
   ```

---

## 第六步（必做）：在微信 Bot 中向用户发送使用说明

> **协议说明**：微信 iLink 协议要求用户先向机器人发一条消息，机器人拿到该会话的 `context_token` 后才能回复消息。
> **本仓库已内置自动发送使用说明功能**（`src/usage-guide.ts`）：
> - 任何新用户**第一次**给机器人发消息时，机器人会**自动**在微信里发送一份对应权限档位的纯文本使用说明（管理员会收到全功能版，含“添加用户”口令和管理后台地址；普通沙箱用户会收到极简安全版）。
> - 如果首条消息只是打招呼（如“你好 / 在吗 / 测试”），机器人会直接发完整使用说明，不额外消耗模型额度。
> - 以后任何时候发 **“使用说明”**、**“帮助”** 或 **“怎么用”**，都可以随时再看一遍。

**AI 必须执行的验收动作**：

1. 向用户发一句清晰指引：
   > 安装已经全部完成，机器人和管理后台都已正常运行！
   > 现在请你打开手机微信，给刚刚绑定的机器人发一句 **“你好”**（或 **“使用说明”**），机器人会立刻在微信聊天窗口里把完整的使用说明书发给你。发完告诉我一声，我帮你确认是否送达成功。
2. 用户发送后，检查 `~/.weixin-claude-bot/usage-guide-state.json`：
   - 确认 `sent["<主人的 userId>"]` 已经写入记录，表示使用说明已通过微信成功送达！
3. 最后给用户一份简洁直观的完工汇总：
   - 机器人运行状态（在线账号数、工作模式）
   - 管理后台地址：`http://127.0.0.1:8787`
   - 常用微信口令：**“使用说明”**（重看手册）、**“新对话”**（清空上下文）、**“添加用户”**（开启 Docker 沙箱后，在微信里直接发二维码拉新用户）
   - 启动 / 停止方式与状态文件位置（`~/.weixin-claude-bot`）
