---
title: 微信接入 AI：二维码、多用户与 Docker 隔离
created: 2026-11-20
applies_to: weixin-claude-bot
---

# 微信接入 AI：二维码、多用户与 Docker 隔离

> 本文基于仓库实际代码整理。涉及路径、端口、配额均以当前代码和 `config.json` 为准。

## 0. 一句话总览

微信用户发消息 → iLink 协议 → `weixin-claude-bot`（Node.js 常驻进程）→ 分档执行：

- **trusted 用户**：直接调用本机 Claude Code，可读写整台电脑；
- **sandbox 用户**（默认）：每次消息起一个一次性 Docker 容器，容器里只有该用户自己的 `/work` 和记忆目录，看不到宿主机文件。

结果原路发回微信。

```mermaid
graph LR
    U["微信用户"] <-->|iLink HTTP| B["weixin-claude-bot<br/>Node.js 进程"]
    B -->|trusted| C["本机 Claude Code"]
    B -->|sandbox| D["一次性 Docker 容器<br/>claude-sandbox:3"]
    D -->|只挂载 users/&lt;id&gt;| W["/work"]
    D -->|模型请求| G["agent-gateway:3425"]
    G -->|真实密钥| M["模型 API"]
```

---

## 1. 首次接入（单账号）

### 1.1 前置条件

| 依赖 | 要求 |
|---|---|
| 系统 | Windows / macOS / Linux（默认状态目录 `~/.weixin-claude-bot`，可用 `WEIXIN_CLAUDE_BOT_HOME` 覆盖） |
| Node.js | 18+（建议 22） |
| Docker Desktop / Docker Engine | 沙箱模式必需；trusted 模式可不依赖 |
| Claude Code | 已安装并登录，Claude Agent SDK 通过子进程调用它 |
| 微信 | 手机端，能扫码 |

### 1.2 安装与登录

```bash
npm install
npm run login
```

`npm run login` 会：

1. 调 iLink 的 `get_bot_qrcode?bot_type=3` 获取二维码；
2. 在终端用 `qrcode-terminal` 画出二维码，并打印浏览器备用链接；
3. 轮询 `get_qrcode_status`，你扫码并在手机上确认后，拿到 `bot_token`、`accountId`、`baseUrl`、`userId`；
4. 把凭证写入状态目录，文件权限 `0o600`（仅当前用户可读写）。

**默认状态目录**：`~/.weixin-claude-bot`（`src/store.ts`；可通过环境变量 `WEIXIN_CLAUDE_BOT_HOME` 自定义）。

登录成功后启动：

```bash
npm start
```

Windows 用户也可直接双击根目录下的 `启动机器人.bat`。

然后用自己的微信给 Bot 发一条“你好”验证。

### 1.3 关键配置文件

`~/.weixin-claude-bot/config.json` 主要字段：

| 字段 | 作用 |
|---|---|
| `sandboxMode` | `true` = 新用户默认进 Docker 沙箱；`false` = 所有人本机直连（危险） |
| `allowedUsers` | 允许使用的微信号列表；为空表示不限制 |
| `trustedUsers` | 直连本机的受信任账号，无视沙箱 |
| `defaultPolicy` | 新用户默认档位：`tier`、`network`、`dailyReplies`、`dailyTokens` |
| `userPolicies` | 按用户覆盖默认档位 |
| `identityAliases` | 把附加账号映射到主身份（配合 `--share`） |
| `model` / `permissionMode` / `maxTurns` / `multiTurn` | Claude Code 调用参数 |

当前本机 `defaultPolicy` 为：`tier=sandbox`、`network=gateway`、每日 100 条对话、50 万 token。

---

## 2. 二维码是怎么生成的

### 2.1 协议流程

```mermaid
sequenceDiagram
    participant B as Bot
    participant S as iLink 服务器
    participant W as 微信 App

    B->>S: GET /ilink/bot/get_bot_qrcode?bot_type=3
    S-->>B: { qrcode, qrcode_img_content }
    Note over B: 终端渲染二维码
    B->>S: GET /ilink/bot/get_qrcode_status?qrcode=...（long-poll 35s）
    W->>S: 扫码
    S-->>B: status = scaned
    W->>S: 确认
    S-->>B: status = confirmed + bot_token 等
    Note over B: 保存 credentials.json
```

两个字段别混：

- `qrcode`：服务端轮询用的状态标识，不是给用户扫的；
- `qrcode_img_content`：真正编码进二维码的 URL，终端渲染和浏览器打开都用它。

### 2.2 终端显示与备用链接

```ts
const qrterm = await import("qrcode-terminal");
qrterm.default.generate(url, { small: true });
console.log(`如无法显示，请在浏览器打开: ${url}`);
```

终端字号太小扫不出来时，直接打开打印的链接，用微信扫浏览器里的图。

### 2.3 有效期与刷新

- 二维码总有效期 480 秒（8 分钟）；
- 过期自动重新获取，最多刷新 3 次；
- 状态：`wait`（等待）、`scaned`（已扫待确认）、`confirmed`（成功）、`expired`（过期）；
- 凭证过期时 `getupdates` 返回 `errcode=-14`，Bot 会暂停 1 小时后重试，或需要重新扫码登录。

### 2.4 添加用户时的二维码

`src/add-account.ts` 走同样的协议，但面向“新增一个微信”：

- 生成二维码 PNG：`~/.weixin-claude-bot/add-account-qr.png`；
- 从微信里发起时，图片直接发到当前聊天，不用碰电脑；
- 整个流程 8 分钟截止（`DEADLINE_MS = 8 * 60 * 1000`）；
- 流程结束（成功/取消/超时/报错）后 PNG 会被删除；
- `--quiet` 模式不打印二维码明文，只发图。

---

## 3. 怎么接入多个用户

### 3.1 三种触发方式

1. **微信里发起**（推荐）：用主号给 Bot 发“添加用户”“添加一个用户”“添加微信用户”“加一个微信”，或自然说法“生成一个添加微信bot新用户的二维码”“我需要添加一个附加账号”。只限 `trustedUsers` 里的账号；命中后直接进入固定流程，不经过模型。
2. **双击脚本或命令行**：双击根目录 `添加微信用户.bat`，或运行 `npm run add-account`。
3. **让 Claude 执行**：直接说“添加一个用户”。

### 3.2 前提

- 主机器人已登录，`credentials.json` 存在；
- `config.json` 的 `sandboxMode` 必须是 `true`。否则流程在扫码前就停止，返回 `config-unsafe`，避免新用户被当成直连账号拿到本机权限。

### 3.3 完整流程

```mermaid
flowchart TD
    A[发起添加] --> B{主号已登录?<br/>sandboxMode=true?}
    B -- 否 --> X[停止并提示 config-unsafe]
    B -- 是 --> C[生成新二维码]
    C --> D[用新微信扫码确认]
    D --> E[写入 accounts.json]
    E --> F[加入 allowedUsers]
    F --> G[确保是隔离档<br/>不进 trustedUsers/userPolicies]
    G --> H[询问备注名]
    H --> I[确认后写入 user-profiles.json]
    I --> J[按心跳 PID 停旧 Bot]
    J --> K[重启，一个进程服务所有账号]
    K --> L[新微信发“你好”验证]
```

具体动作：

1. 生成二维码并发给主号聊天（或写 PNG 并打开）；
2. **用要添加的那个微信**扫码，手机确认；不要用主号扫，不要把码转发别人；
3. 新账号写入 `~/.weixin-claude-bot/accounts.json`，**不动** `credentials.json`；
4. 微信号加入 `config.json` 的 `allowedUsers`；
5. 程序确保它是隔离档：不在 `trustedUsers`、没有 `userPolicies`、没有 `identityAliases`；
6. 微信里问备注名 → 回复名字 → 再确认“是”才写入 `user-profiles.json` 的 `displayName`；回“跳过/取消”则不设；
7. 停旧 Bot 只按心跳里的 PID 精确停止，再重新启动新 Bot 进程；
8. 看到 `✅ 机器人已重启并开始收消息（PID …，当前账号数 …）` 即成功；
9. 新微信发“你好”，有回复就完成。

流程进行中可发“重发二维码”“重新生成”“取消添加”；扫码成功但还没填备注时，先回备注名或“跳过”。

### 3.4 多账号是怎么在一个进程里跑的

- `credentials.json`：主账号凭证；
- `accounts.json`：附加账号数组；不存在就是单账号模式；
- 启动时 `loadAccounts()` 把主账号 + 附加账号拼成一个列表，一个 Node 进程为每个账号维护独立的收消息游标（`sync-buf-<id>.txt`）和回复通道；
- 每个账号有自己的 `context-tokens.json` 会话令牌和 `session-ids.json` 多轮会话；
- `identityAliases` 可把某个附加账号映射到主身份，共用同一套 Claude 会话/目录/配额——只建议给自己的第二个号用。

### 3.5 用户分档与配额

| 档位 | 执行位置 | 能力 | 默认配额 |
|---|---|---|---|
| `trusted` | 本机 Claude Code | 整台电脑、知识库、本机工具 | 由 `userPolicies` 覆盖，可 0=不限 |
| `sandbox` | Docker 容器 | 只有 `/work` 和自身记忆 | `defaultPolicy`：100 条/天、50 万 token/天 |

每人还可覆盖：

- `network`：`gateway`（只能访问模型网关，默认）或 `open`（可出公网）；
- `dailyReplies` / `dailyTokens`：0 或省略 = 不限；
- `model`：该用户单独使用的模型；
- 抖音评论抓取等附加权限单独开关。

### 3.6 添加自己的第二个号并共用记忆

```bat
npm run add-account -- --share
```

只限自己的第二个号，不要给外部用户用；它会把新号映射到主身份，共用同一会话、目录和配额。

### 3.7 删除用户（回退）

1. 双击 `停止机器人.bat`；
2. 从 `accounts.json` 删除该账号条目；
3. 从 `config.json` 的 `allowedUsers` 删除该微信号；
4. 重新双击 `启动机器人.bat`。

不要删 `credentials.json`，那是主账号凭证。

### 3.8 验证与排错

| 检查项 | 文件/位置 | 正常表现 |
|---|---|---|
| 账号数 | `~/.weixin-claude-bot/telemetry/heartbeat.json` | `accounts` 比添加前多 1 |
| 添加结果 | `~/.weixin-claude-bot/add-account-result.json` | `"status":"added"`、`"restarted":true` |
| 待备注 | `~/.weixin-claude-bot/pending-user-remark.json` | 设置成功后消失 |
| 添加日志 | `~/.weixin-claude-bot/logs/add-user-*.log` | 只有步骤和错误，不记录二维码内容 |

常见状态：

- `config-unsafe`：`sandboxMode` 没开，扫码前停止；
- `config-unreadable`：`config.json` 缺失或损坏，停止以避免覆盖原权限；
- `binded_redirect`：该微信之前绑定过机器人，不会重复新增；
- `need_verifycode`：微信风控要验证码，换时间再试；
- 二维码过期：自动刷新最多 3 次，仍失败就重发“添加用户”。

---

## 4. Docker 隔离是怎么做的

### 4.1 组成

| 组件 | 路径 | 作用 |
|---|---|---|
| 启动器 | `sandbox/launcher.mjs` | 起容器、限资源、超时清理、多轮 resume |
| 镜像定义 | `sandbox/image/Dockerfile` | `node:22-slim` + Claude Code + git/ripgrep/curl/python3/ffmpeg |
| 运行配置 | `sandbox/sandbox.config.json` | 镜像 `claude-sandbox:3`、内存 1g、CPU 1、pids 256、超时 180s |
| 配额账本 | `sandbox/quota.mjs` | 每日次数/token、可选余额兜底 |
| 模型网关 | `sandbox/gateway-proxy.mjs` | 容器唯一可访问的模型出口 |

### 4.2 一条消息的生命周期

1. Bot 收到微信消息，解析 `from_user_id`、文本、`context_token`；
2. 按 `trustedUsers` / `userPolicies` / `defaultPolicy` 算出档位；
3. sandbox 用户得到稳定目录 ID：`wx_` + `sha1(微信ID)` 前 16 位，映射写入 `user-map.json`；
4. 先查模型余额（`checkBalance`），再查个人每日配额（`checkQuota`）；
5. 起一次性容器：

```text
docker run --rm \
  --name claude-u-<sandboxId>-<时间戳> \
  --memory 1g --cpus 1 --pids-limit 256 \
  --security-opt no-new-privileges --cap-drop ALL \
  --network agent-net \
  -v <repo>/sandbox/users/<id>:/work \
  -v <repo>/sandbox/users/.homes/<id>:/home/agent/.claude \
  -w /work \
  claude-sandbox:3 --print --output-format json \
  --permission-mode bypassPermissions --append-system-prompt ...
```

6. 容器内以非 root 用户 `agent`（uid 10001）运行 Claude Code，只能看到 `/work`；
7. 多轮对话用 `--resume <sessionId>` 接续；resume 失效会自动重开新会话；
8. 超过 180 秒 `docker kill`，`--rm` 自动销毁；
9. 写出结果，`recordUsage` 记账到 `usage/<id>.json`；
10. 通过 iLink `sendmessage` 带缓存的 `context_token` 发回微信，长文按 ≤4000 字符分段。

### 4.3 隔离与防护清单

| 维度 | 做法 |
|---|---|
| 文件系统 | 每用户只挂两个目录：`users/<id> → /work`、`users/.homes/<id> → /home/agent/.claude`；宿主机 C/F 盘在容器里路径不存在 |
| 用户 ID | 先哈希再当目录名；白名单字符校验，防 `../` 穿越 |
| 进程权限 | 非 root（uid 10001）、`--cap-drop ALL`、`--no-new-privileges` |
| 资源 | `--memory 1g --cpus 1 --pids-limit 256`，单用户拖不垮机器 |
| 生命周期 | `--rm` 一次性；超时 `docker kill`，不留残骸 |
| 网络 | 默认只接 `agent-net` 内网，只能访问 `agent-gateway:3425`；出不了公网、摸不到宿主其他端口 |
| 密钥 | 真实模型密钥只在网关容器；用户容器里是假 token |
| 配额 | 每人每天对话次数/token 上限；超了友好拒答；全站余额不足时暂停 |
| 并发 | 全局最多 4 个任务并行，同一用户串行 |
| 会话指针 | 存在 `users/.sessions/<id>.json`，不进 `/work`，用户看不到也改不了 |

### 4.4 镜像里有什么

当前 Dockerfile（2026-11-20 版）安装：

- `@anthropic-ai/claude-code`；
- git、ripgrep、curl、less、python3、ffmpeg；
- Python 库：`openpyxl`、`python-docx`、`reportlab`、`pypdf`；
- `yt-dlp` + `curl_cffi` + `yt-dlp-ejs`（YouTube 下载/签名解析）；
- 默认 `--impersonate chrome`、`--merge-output-format mp4`。

> 注意：`docs/新用户使用说明.md` 是更早的草案，里面写“没有 ffmpeg/yt-dlp/Office 库”，与当前镜像不一致。以 Dockerfile 和实际镜像 `claude-sandbox:3` 为准。

### 4.5 还达不到的边界

- **共享内核**：容器和宿主机共用 Linux 内核，存在内核逃逸风险。面向陌生付费客户前应上 gVisor / Firecracker。
- **网络档位可放宽**：`userPolicies` 里给某人设 `network: "open"` 后，他的容器可出公网，不再是纯内网。
- **不做图片识别**：当前沙箱模型是文本模型，图片只能接收/转存。
- **冷启动延迟**：Docker 和网关有启动开销；启动器有 `warmupSandbox()` 预热，历史记录显示重启后约 0.9 秒就绪，但仍受 Docker 状态影响。

### 4.6 trusted 与 sandbox 对比

| | trusted | sandbox |
|---|---|---|
| 执行位置 | 本机 Claude Code 子进程 | Docker 容器 |
| 可见文件 | 整台电脑 | 只有 `/work` + 自身记忆 |
| 网络 | 本机网络 | 默认只有模型网关 |
| 权限模式 | 由 `config.json` 决定（推荐 `auto`） | 容器内 `bypassPermissions`（靠容器隔离兜底） |
| 适合 | 自己/管理员 | 外部用户 |

---

## 5. 日常运维

| 操作 | 方式 |
|---|---|
| 启动 | 双击 `启动机器人.bat` 或运行 `npm start` |
| 停止 | 双击 `停止机器人.bat` 或运行 `node scripts/stop-bot.mjs`（按心跳 PID 精确停止） |
| 添加用户 | 微信发“添加用户”或双击 `添加微信用户.bat` / 运行 `npm run add-account` |
| 管理后台 | `npm run admin`（监听 `http://127.0.0.1:8787/`，仅回环） |
| 开机自启 / 巡检 | 可选注册 `scripts/install-watchdog-task.ps1`（每 15 分钟无感巡检离线自动重启） |
| 日志 | `~/.weixin-claude-bot/logs` |

**需要备份的状态文件**（都在 `~/.weixin-claude-bot`，或 `$WEIXIN_CLAUDE_BOT_HOME`）：

- `credentials.json`（主账号凭证）
- `accounts.json`（附加账号）
- `config.json`（权限与配额）
- `user-profiles.json`（备注名）
- `user-map.json`（微信 ID → 沙箱目录）
- `usage/`（配额账本，在 `sandbox/usage`）

**安全注意**：

- 二维码等同登录授权，不要转发、不要截图外发；
- `credentials.json` 权限 0600，不要提交到 git、不要贴聊天；
- 添加用户必须用要添加的那个微信扫码，不能复用旧码；
- 删除用户先停 Bot，再改 `accounts.json` 和 `allowedUsers`。

---

## 6. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `config-unsafe` | `sandboxMode` 不是 `true` | 先改 `config.json` 再添加 |
| `config-unreadable` | `config.json` 缺失/损坏 | 恢复备份，避免覆盖权限 |
| 二维码不显示 | 终端字体/编码 | 打开打印出的浏览器链接扫码 |
| 二维码过期 | 超过 480 秒 | 自动刷新最多 3 次；仍失败重发“添加用户” |
| `binded_redirect` | 该微信已绑定过 | 不重复新增，直接使用原账号 |
| `need_verifycode` | 微信风控 | 换时间/网络再试 |
| 登录失效 | `getupdates` 返回 `errcode=-14` | 暂停 1 小时后重试，或重新 `npm run login` |
| 新用户没回复 | 未重启/未加白名单/容器失败 | 查 `heartbeat.json`、`add-account-result.json`、日志 |
| 重启后出现两个终端窗口 | 旧窗口停在“Bot 已退出” | 正常，确认新 Bot 在跑后关掉旧窗口 |

---

## 7. 证据路径

| 内容 | 文件与位置 |
|---|---|
| iLink 二维码协议 | `docs/03-qr-login.md` |
| 登录实现 | `src/login.ts` |
| 状态目录 | `src/store.ts` |
| 多账号加载 | `src/index.ts` |
| 添加用户流程 | `docs/添加微信用户流程.md` |
| 添加用户实现 | `src/add-account.ts`（二维码与 accounts.json 写入） |
| 沙箱调用 | `src/claude/sandbox.ts` |
| 容器启动参数 | `sandbox/launcher.mjs` |
| 配额 | `sandbox/quota.mjs` |
| 镜像内容 | `sandbox/image/Dockerfile` |
| 沙箱说明 | `sandbox/README.md` |
