# Docker 多用户沙箱模块（Claude Code in Docker）

> 目标：为微信 Bot 提供「一个用户一个一次性容器」的隔离执行环境。

---

## 一、这套模块解决什么问题

用户发一句话 → 起一个**一次性容器** → 容器里的 Claude Code 干活 → 把结果取回来 → 容器销毁。

容器里只能看到 `sandbox/users/<用户ID>` 这一个目录。宿主机的其他盘符、桌面、项目和个人资料，
在容器里**根本不存在**——不是「没有权限」，而是「路径都不存在」。

---

## 二、目录结构

```text
sandbox/
├─ image/Dockerfile            镜像定义（node:22-slim + Claude Code + git + ripgrep + python3 + ffmpeg + Office/PDF 库）
├─ launcher.mjs                启动器：起容器、限资源、收发消息、超时清理、多轮 resume
├─ gateway-proxy.mjs           模型网关反向代理（密钥仅留在网关容器，用户容器只拿假 token）
├─ quota.mjs                   配额账本：每人每日对话次数 / token 统计与限额
├─ sandbox.config.example.json 配置模板（复制为 sandbox.config.json 后填入自己的 API 配置）
├─ usage/                      每日用量账本（运行时自动生成，不入 Git）
└─ users/                      每用户独立工作区（运行时自动生成，不入 Git）
   ├─ <sandboxId>/             该用户的全部文件（唯一挂载到容器 /work 的目录）
   ├─ .homes/<sandboxId>/      Claude Code 会话记忆（不暴露给 /work）
   └─ .sessions/<sandboxId>.json 会话指针（不暴露给 /work）
```

---

## 三、快速上手

### 1. 复制并填写配置文件

```bash
cp sandbox/sandbox.config.example.json sandbox/sandbox.config.json
```

编辑 `sandbox/sandbox.config.json`，填入你的 Anthropic 兼容 API 地址（`baseUrl`）、真实密钥（`upstreamAuthToken`）和默认模型（`model`）。

### 2. 构建沙箱镜像（只需做一次，修改 Dockerfile 后重建）

```bash
docker build -t claude-sandbox:3 ./sandbox/image
```

如果网络拉取官方镜像慢，可指定镜像源：

```bash
docker build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim -t claude-sandbox:3 ./sandbox/image
```

### 3. 单独命令行测试

```bash
node sandbox/launcher.mjs demo-user "在 /work 下写个 hello.txt"
```

---

## 四、已实现的安全与隔离机制

- **目录隔离**：每用户只挂载自己的 `users/<id>` 到 `/work`，宿主机其他路径不可见
- **路径穿越防护**：用户 ID 严格校验（只允许 `A-Z a-z 0-9 _ -`，1–32 位），杜绝 `../` 穿越
- **最小权限与资源上限**：非 root 运行、`--cap-drop ALL`、`--no-new-privileges`、`--memory=1g --cpus=1 --pids-limit=256`
- **一次性容器**：`--rm` 跑完即销毁，超时自动 `docker kill`，不留残骸
- **网络隔离**：默认只接 `agent-net` 内部网络，只能访问 `agent-gateway:3425`，无法直连外网或访问宿主机其他端口
- **密钥隔离**：真实上游 API Key 仅存放在 `agent-gateway` 网关容器内，用户容器里只有占位假 token
- **配额限制**：每人每天对话次数与 token 上限，超额后友好提示；可选配置 `SANDBOX_BALANCE_URL` 做余额兜底
- **并发控制**：Bot 侧最多 4 个任务并行，同一用户串行，多人互不阻塞

---

## 五、面向公网多租户前的安全提醒

- **共享内核边界**：标准 Docker 容器与宿主机共享 Linux 内核。如果面向陌生付费公网用户部署，建议在 Linux 云服务器上配合 **gVisor** 或 **Firecracker** 强化内核隔离。
- **配置保护**：`sandbox/sandbox.config.json` 包含模型 API 密钥，已被 `.gitignore` 忽略，请勿提交到公开仓库。
