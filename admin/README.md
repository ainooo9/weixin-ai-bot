# 微信 Bot 后台管理

本机运行的监控与权限管理后台：读取 Bot 的请求级事件账本、沙箱配额账本、配置与心跳，提供聚合 API 和中文可视化页面，并支持在页面上修改用户权限、维护备注名/标签、移除权限或彻底删除用户（带审计与备份）。

- 地址：`http://127.0.0.1:8787`（只绑定本机回环）
- 进程与 Bot 分离：后台挂掉不影响 Bot
- 无外部依赖、无 CDN：只用 Node 内置模块 + 原生 JS/SVG，离线可用

## 启动 / 停止

```bat
:: Windows 一键启动（后台启动并自动打开浏览器）
admin\启动后台.bat

:: Windows 一键停止（结束计划任务并清理 8787 监听）
admin\停止后台.bat
```

Windows 下可配合计划任务 `WeChatBotAdmin`（动作指向 `admin\后台常驻.cmd`）开机隐藏运行；若未注册计划任务，启动脚本会自动以最小化窗口运行 `node admin\server.mjs`，后台日志追加到 `~/.weixin-claude-bot/admin.log`（或 `$WEIXIN_CLAUDE_BOT_HOME/admin.log`）。

也可以在任意系统（Windows / macOS / Linux）前台直接运行：

```bash
npm run admin
```

环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ADMIN_PORT` | `8787` | 监听端口（仍只绑定 127.0.0.1） |
| `WEIXIN_CLAUDE_BOT_HOME` | `~/.weixin-claude-bot` | Bot 状态目录（config / user-map / telemetry） |
| `SANDBOX_DIR` | `<repo>/sandbox` | 沙箱目录（quota.mjs、usage/、sandbox.config.json） |

页面分为三个标签页：**概览**（谁在用、用了多少）、**用户与权限**（谁能用、限额多少）、**运行与事件**（是否正常、发生了什么）。顶部可切换「今日 / 7 天 / 30 天」，支持 ID 脱敏、深浅主题、5 秒事件流刷新与 CSV 导出。

## 页面内容

### 概览

1. **KPI**：消息数、活跃用户、成功率、Token、成本、平均/P95 响应、排队等待、配额拒绝、被拒用户。
2. **消息与活跃用户**：按天双轴折线。
3. **Token 消耗**：输入 / 输出 / 缓存读 / 缓存写堆叠柱。
4. **失败与拒绝**：超时 / 网络 / 沙箱 / 配额 / 余额 / 空回复 / 其他。
5. **活跃时段**：24 小时 × 7 天热力图（`message_received` 计数）。

### 用户与权限

6. **用户表**：默认显示 `config.json` 里配置过的人（`allowedUsers` / `trustedUsers` / `userPolicies`）以及已设置备注资料的用户；勾选「显示未配置 ID」后才显示事件里出现过的陌生人，「显示已删除」才会显示 tombstone 用户。用户列显示备注名、脱敏 ID、标签；操作包括详情、权限、资料、删除。列含义：权限档位、联网范围、运行位置、今日已用（配额）、区间消息、最后活跃。
7. **权限分布与配额利用率**：trusted/sandbox、gateway/open、运行位置占比；今日次数与 token 利用率。
8. **高风险与未授权**：trusted、open 网络、无限制用户；被白名单拒绝的账号（事件 + 旧 `rejected-users.log`，已删除用户会被过滤）。

### 运行与事件

9. **实时事件**：最近事件流（不包含聊天正文）。
10. **系统健康**：心跳/PID/运行时长、Docker、模型余额、磁盘、账本大小、配置 mtime。
11. **审计记录**：后台或 CLI 对权限的每一次修改。

> 自测脚本产生的 `selftest_*` 假账号不会计入任何统计；用户表摘要会显示「已排除 N 个自测账号」。

## API

Base：`http://127.0.0.1:8787`

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/overview?range=today\|7d\|30d` | 总览指标 |
| GET | `/api/timeseries?range=7d\|30d` | 按日消息/用户/token/成本/失败分类 |
| GET | `/api/hours?range=7d\|30d` | 24×7 热力图 |
| GET | `/api/users?range=...&includeDeleted=1` | 用户列表（配置 + 事件 + 备注 + tombstone 合并）；summary 含 `configured` / `unconfigured` / `deleted` / `pendingRestart` / `ignoredTest`；行内含 `model` / `personalModel`；`pendingRestart` 的 `userIds` 与 `displayNames` 同序 |
| GET | `/api/users/:id?range=30d` | 用户详情、每日序列、最近事件、审计；`recent` / `audits` 条目含 `displayName`；已删除用户返回 `deletion` tombstone |
| PUT | `/api/users/:id` 或 `/api/users/:id/policy` | 修改 allowed / tier / network / dailyReplies / dailyTokens / model |
| PUT | `/api/config/default-model` | 修改全局默认模型；请求体 `{ "model": "..." }`，`null` 或空字符串表示清除 |
| PUT | `/api/users/:id/profile` | 修改备注名 / 说明 / 标签（≤40 / ≤500 / 10×20 字符） |
| GET | `/api/users/:id/deletion-preview` | 只读删除预览：容器、四类沙箱路径、归属账号、blockers/warnings |
| DELETE | `/api/users/:id/access` | 仅移除权限，保留历史、沙箱与账号；请求体 `{ "confirm": true }` |
| DELETE | `/api/users/:id` | 彻底删除；请求体 `{ "confirm": "<备注名或完整 userId>" }` |
| GET | `/api/permissions` | 权限分布、配额利用率、高风险、未授权申请；`utilization` / `highRisk` / `blocked` 条目含 `displayName`，响应顶层含 `labels` |
| GET | `/api/events?limit=100&userId=&type=&since=` | 最近事件（含管理审计）；条目含 `displayName` |
| GET | `/api/health` | 心跳、Docker、余额、磁盘、账本 |
| GET | `/api/audit?limit=50` | 权限变更审计；条目含 `displayName` |
| GET | `/api/config` | 只读配置摘要与安全告警 |
| GET | `/api/export?type=users\|events&range=30d&format=csv` | CSV 导出（UTF-8 BOM）；events 的 `displayName` 紧跟在 `userId` 后，users 列顺序不变 |

错误统一返回 `{ "ok": false, "error": "..." }`，不泄露堆栈。

### 写接口安全约束

- 只监听 `127.0.0.1`；校验 `Host`（仅 127.0.0.1 / localhost / ::1），防 DNS rebinding。
- 校验 `Origin`（为空或本机），防本机浏览器 CSRF。
- 只接受 `Content-Type: application/json`，请求体上限 64KB。
- 用户 ID 长度 1–128，禁止控制字符；数值字段限定 0–10,000,000 的整数。
- 页面带 CSP，动态文本一律 `textContent`，不拼接 `innerHTML`。

## 数据来源与口径

| 数据 | 位置 | 说明 |
|---|---|---|
| 请求级事件 | `telemetry/events-YYYY-MM-DD.jsonl` | append-only；每条消息的生命周期与用量 |
| 心跳 | `telemetry/heartbeat.json` | 每 15 秒写入；在线 = 45 秒内 + PID 存活 |
| 管理审计 | `telemetry/admin-audit-YYYY-MM.jsonl` | 权限、资料、权限移除与删除操作的审计；写入配置/数据之前先落审计 |
| 用户资料 | `user-profiles.json` | 备注名、说明、标签；只影响后台展示，不影响 Bot 行为 |
| 删除标记 | `deleted-users.json` | tombstone：删除时间、最后权限、清理状态与未完成项；历史事件不删除 |
| 资料备份 | `telemetry/profile-backups/` | 每次资料写入前的备份 |
| 账号备份 | `.admin-backups/accounts-<时间戳>.json` | **含 botToken，敏感**；仅用于人工回滚，不经 API 或 CSV 导出 |
| 配额账本 | `SANDBOX_DIR/usage/<沙箱ID>.json` | 只存当天；配额次数含失败 |
| 用户映射 | `user-map.json` | 缺失时按 `sha1(微信ID)` 前 16 位计算沙箱 ID |
| 旧拒绝日志 | `rejected-users.log` | `ISO 时间\t微信ID`，与事件合并展示 |

关键口径：

- **消息量** = `message_received`（不含被白名单拒绝）。
- **成功率** = `completed / (completed + failed + empty)`。
- **成本** = 事件 `costUsd` 求和；无数据时显示「—」，不按 0 参与统计。
- **今日配额次数**来自沙箱配额账本（含失败），与「成功回复数」分开展示。
- **实际执行模式**：`sandboxMode && tier !== trusted` → 沙箱，否则本机直连；这是判断「谁有整机权限」的依据。
- **备注名**：按 `user-profiles.json` 的 `displayName` → `deleted-users.json` tombstone 的 `displayName` 顺序解析；读取时清理控制字符、去首尾空白并截断到 40 字符。备注名只在本机后台与 CSV 导出时合并，不写入事件账本，也不影响 Bot 行为；用户被彻底删除后，历史事件与审计仍会显示 tombstone 保留的备注名。

## 权限编辑规则

1. 只允许修改用户级字段：`allowed`、`tier`、`network`、`dailyReplies`、`dailyTokens`、`model`。
2. `tier=trusted` 自动加入 `trustedUsers`；降级自动移出。
3. 取消授权会从 `allowedUsers`、`trustedUsers`、`userPolicies` 移除，但保留历史事件。
4. **空名单保护**：移除最后一个白名单用户会被拒绝（白名单为空 = 所有人可用）。
5. **审计先行**：审计写入失败则中止修改。
6. **原子写**：临时文件 + rename；写前备份到 `config.json.bak` 与 `telemetry/config-backups/config-<时间戳>.json`。
7. **热加载**：Bot 每轮轮询检查 `config.json` mtime，变化后重新加载；下一条消息生效，无需重启。
8. 保存 `trusted` 或 `network=open` 时 UI 二次确认，红色标注「可读写整台电脑 / 可访问外网」。
9. 模型名只允许 1–128 个安全字符（字母、数字、`.` `_` `:` `/` `@` `-`）；留空 = 跟随默认。

## 模型切换（静默）

- 存储：全局默认在 `config.json` 的 `defaultPolicy.model`；个人覆盖在 `userPolicies[<userId>].model`。
- 优先级：**个人覆盖 → 全局默认 → 路径默认**。本机路径回退 `config.model`；沙箱回退 `sandbox.config.json` / `SANDBOX_MODEL`。
- 全局默认对**所有用户**生效（包括 trusted 本机直连）；只想改部分用户时，请使用个人覆盖，不要设置全局默认。
- 后台只写 `config.json`，**不写 `sandbox.config.json`**，不会影响平台其他项目。
- 改完下一条消息生效；**不向用户发送任何通知**。
- 管理后台可以显示真实模型（管理员需要知道）；微信用户侧的回复、错误提示、事件流都不显示模型名/厂商。
- 两处隐藏措施：
  1. 本机与沙箱都会追加固定系统提示，要求模型被问及身份时拒绝透露模型/厂商/版本；
  2. 本机异常错误不再附带模型名，沙箱未知失败不再回显原始 stdout/stderr。
- 隐藏是尽力而为：沙箱用户可通过 `env`/会话文件看到真实模型，模型也可能自我识别；详见「已知限制」。

## 聊天记录查询权限

- 直连账号（`trustedUsers` 命中，且不走沙箱）默认可以使用受控聊天查询，只读文本，不经过模型和容器。
- 不再需要把账号写进 `chatQuery.users`；这个字段保留兼容，当前不作为访问条件。
- 不想让某个账号查聊天记录，就不要把它设为直连；设成沙箱账号即无此权限。
- 查询结果只发给发起人；后台不记录联系人、聊天正文或查询结果。

## 用户资料与删除规则

### 备注资料

1. 资料只写 `user-profiles.json`，不写 `config.json`，不会触发 Bot 热加载。
2. 备注名 ≤40 字符、说明 ≤500 字符、标签最多 10 个（每个 ≤20 字符）；去首尾空白、拒绝控制字符。
3. 无实际变化不写盘、不记审计；写入前备份到 `telemetry/profile-backups/`。
4. 清空全部字段会删除该用户资料，主列表恢复显示脱敏 ID。
5. 已彻底删除的墓碑用户不能编辑资料；重新加入白名单/信任/策略/映射或拥有附加账号后恢复可编辑，并显示「曾删除」。
6. 从微信里发“添加用户”扫码成功后，Bot 会在微信里问备注名；回复名字后再确认一次，回“是”才写入同一个 `user-profiles.json`，审计操作人为 `wechat-owner`。回复“跳过”则不写备注。

### 移除权限（保留数据）

- 从 `allowedUsers`、`trustedUsers`、`userPolicies` 删除该用户，并解除 `identityAliases` 中指向或被指向该用户的所有映射。
- 不删除 `accounts.json`、Docker 容器、沙箱目录、配额账本、事件历史或资料。
- 主账号 owner 允许移除权限，但该微信号将无法再使用此 Bot；登录凭证仍在。
- 最后一个白名单用户会被拒绝（白名单为空 = 所有人可用）。
- 白名单为空时允许操作，但会提示该用户仍可能凭开放白名单访问。

### 彻底删除

1. 先写审计 `user_delete_requested`，再撤销权限，写 `deleted-users.json` tombstone（`in_progress`），默认列表立即隐藏该用户。
2. 删除 `accounts.json` 中 `userId` 匹配的附加账号，并删除对应 `sync-buf-*.txt`；**主账号 `credentials.json` 永远不动**。
3. 移除 `user-map.json` 对应条目；只按计算出的 sandboxId 删除该用户自己的容器与四类路径（workspace / home / session / usage），不使用映射值作为删除目标。
4. 容器先删；Docker 不可用或容器未删干净时跳过目录删除并返回 `partial`，保留目录供重试。
5. 路径先移入 `SANDBOX_DIR/.trash/<sandboxId>-<时间戳>/`，再递归删除；拒绝符号链接/junction 与越界路径。
6. 只删除 `session-ids.json` / `context-tokens.json` 中该用户自己的 key；共享身份的 actor key 不删。
7. 等待约 1 秒做最终清扫，处理 in-flight 容器重新生成的 session/usage；仍未完成则写 `partial` 与 warnings。
8. 删除后需**手动重启 Bot**（停止旧 Bot 进程后重新运行 `npm start` 或双击 `启动机器人.bat`）。后台不提供重启按钮；用户页顶部会显示常驻提示，检测到心跳 PID 变化或删除后的 `bot_started` 事件才隐藏（仅心跳变新不算）。
9. 删除是幂等的：重复调用可清理上次未完成项；状态为 `partial` 或 `in_progress` 时，在「显示已删除」中对用户点「重试清理」。请勿同时用命令行修改 config/accounts。
10. tombstone 保留备注名与标签；`user-profiles.json` 中的资料（含说明）也保留，仅用于后台识别历史。历史事件与管理审计永久保留；「彻底删除」不会抹除审计记录。

### 删除限制（blockers）

| 场景 | 仅移除权限 | 彻底删除 |
|---|---|---|
| 最后一个白名单用户 | 阻止 | 阻止 |
| 主账号 owner（`credentials.json`） | 允许 + 强警告 | 阻止 |
| 有入站共享别名（别人共享到该用户） | 允许，并解除映射 | 阻止，需先解除共享 |
| 白名单为空（所有人可用） | 允许 + 警告 | 新删除阻止；已有 tombstone 的重试允许 |
| Docker 不可用 | — | 允许撤销权限/账号/写 tombstone，跳过容器与目录，返回 `partial` |
| `credentials.json` 不可读 | — | 阻止（无法确认主账号，fail closed） |

## 隐私边界

- 事件账本**不记录聊天正文**，只记录字符数、语音标记、token、耗时、工具名与次数、错误分类。
- 备注名仅在本机后台页面与 CSV 导出中显示，不进入 Bot 回复或微信消息；页面上的「ID 脱敏」开关只影响 ID，不隐藏备注名，CSV 始终包含备注名。
- 不记录命令、参数、文件内容；不返回 `authToken` 等凭证。
- 沙箱健康检查只读取 `model` 与 `minBalance`。
- 历史数据从监控上线开始积累；旧 `usage/*.json` 只有当天汇总且会被覆盖，无法回溯。

## 测试与演示数据

```bash
npm test        # 遥测 + 聚合 + 资料/删除 + 权限/审计 + API 安全
npm run build   # tsc 类型检查
```

演示数据（与真实状态完全隔离）：

```bat
node admin\scripts\seed-demo.mjs --days 30 --out admin\.demo-state
set WEIXIN_CLAUDE_BOT_HOME=%CD%\admin\.demo-state
set SANDBOX_DIR=%WEIXIN_CLAUDE_BOT_HOME%\sandbox
set ADMIN_PORT=8791
node admin\server.mjs
```

然后打开 `http://127.0.0.1:8791`。演示目录不会被 git 跟踪（`admin/.demo-state/`）。

## 故障排查

| 现象 | 处理 |
|---|---|
| 端口被占用 | 改 `ADMIN_PORT`，或运行 `停止后台.bat` |
| Bot 显示离线 | 确认 Bot 进程在跑；演示数据的心跳会过期，需重新 seed 或刷新 |
| 模型余额「未知」 | `SANDBOX_DIR/quota.mjs` 不存在或网关未返回余额；不影响其他指标 |
| Docker「不可用」 | Docker Desktop 未启动；沙箱消息会失败 |
| 权限保存失败 | 看页面错误提示与 `admin.log`；配置非法 JSON 时后台会拒绝写入 |

## 云端部署（下一步，不在本次范围）

1. `deploy/pack.ps1` 白名单加入 `admin/`。
2. `install.sh` 创建 `bot-state/telemetry/`，新增 `agent-platform-admin.service`（仅 enable，不自动 start）。
3. unit 绑定 `127.0.0.1:8787`，环境变量指向 `/opt/agent-platform/bot-state` 与 `/opt/agent-platform/sandbox`。
4. 远程查看用 SSH 隧道：`ssh -L 8787:127.0.0.1:8787 user@server`，不开放公网端口。
5. 云端 Node 22 已验证；后台只用 Node 18+ 稳定 API，不依赖 `node:sqlite`。

## 已知限制

- 图表调色板为项目自定义（本机未安装 dataviz 技能），已按深浅主题区分并保证文字对比度。
- 沙箱路径暂不采集工具名（stream-json 未透传），`toolCalls` 只在本机直连路径完整。
- 配额账本只累加输入/输出 token，不含 cache token；事件账本单独记录 cache token，两者口径不同。
- 今日配额记录包含失败请求次数（launcher 现有行为），因此与「成功回复数」不同。
- 删除 `accounts.json` 条目只停止本地轮询，不等于在微信平台解绑或吊销 Bot token；平台侧退出不在本机能力范围。
- 彻底删除不会取消正在执行的消息；容器被删除后用户可能收到一次失败提示，最终清扫只能尽量清理重建文件。
- 大沙箱目录删除是同步等待的请求，可能持续数秒到数分钟；后台仍可响应其他请求，但该连接会一直占用。
- 无跨进程锁：命令行 `add-account.ts` / `config.ts` 与后台同时写 config/accounts 仍可能互相覆盖；后台已用原子写与写前重读降低风险。
- `partial` 清理可能把目录留在 `SANDBOX_DIR/.trash/...`；tombstone 会记录 `quarantinedPaths`，对 `partial` 或 `in_progress` 用户点「重试清理」会继续删除这些批次。
- `SANDBOX_DIR` 及其 `users` / `usage` / `.trash` 必须只允许管理员写入。后台会拒绝符号链接/junction、在 rename 后复查真实路径，但 Node 的路径 API 无法完全消除“检查与 rename 之间被高权限本地进程替换”的竞态。
- 后台没有登录认证：任何能访问 `127.0.0.1:8787` 的本机进程都能调用写接口。不要在多用户或不可信的本机环境运行；彻底删除仍需输入备注名/完整 ID。
- 模型隐藏不是安全边界：沙箱内的 `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_*_MODEL` 环境变量、会话文件仍可能被有命令执行权限的用户看到；trusted 用户本机直连也可读取 `config.json`；模型仍可能自我识别或被诱导。系统提示只能降低日常追问与错误信息泄露。
- 备注名按事件里的 `userId` 精确匹配；`identityAliases` 中的别名 ID 暂不继承规范用户的备注名，共享身份的事件仍显示别名自己的备注（没有则显示脱敏 ID）。
- 切换模型不会清空多轮会话；若本机 SDK resume 因模型变化失败，现有逻辑会清会话重试（会丢上下文）。网关不支持的模型只会影响该用户，用户看到通用失败提示，管理员需看事件/日志定位。
