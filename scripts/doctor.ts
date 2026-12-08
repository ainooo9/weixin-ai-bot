/**
 * 一键环境体检与硬验收门禁（供用户与 AI 安装助手执行）。
 *
 * 用法：
 *   npm run doctor                                # 常规静态体检
 *   npm run doctor -- --full                      # 强制按完整多用户版（含 Docker 沙箱）校验
 *   npm run doctor -- --smoke                     # 额外真跑 1 轮 AI 回复实测（消耗极少 token）
 *   npm run doctor -- --full --smoke --running    # 上线前终极验收：全功能 + 真对话 + 心跳与后台在线
 *   npm run doctor -- --json                      # 输出结构化 JSON，方便 AI 自动解析修复
 *
 * 安全保证：绝不读取或打印 botToken、upstreamAuthToken、API Key 明文。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadDotEnvOnce } from "../src/env.js";
import {
  loadConfig,
  loadCredentials,
  STATE_DIR,
  type BotConfig,
  type LocalBackend,
} from "../src/store.js";
import { askBackend } from "../src/agents/dispatch.js";
import { detectInstalledAgents, type AgentDetectionReport } from "../src/agents/detect.js";
import { getBackendLabel } from "../src/agents/registry.js";
import {
  inspectConfiguredChannels,
  type ConfiguredChannelSummary,
} from "../src/channels/qr-bundle.js";
import { resolveClaudeExecutable } from "../src/claude/handler.js";
import {
  DEFAULT_ANTIGRAVITY_MODEL,
  resolveAntigravityExecutable,
} from "../src/claude/antigravity.js";
import {
  DEFAULT_GROK_MODEL,
  DEFAULT_GROK_REASONING_EFFORT,
  resolveGrokExecutable,
  resolveGrokHome,
} from "../src/claude/grok.js";
import { askInSandbox } from "../src/claude/sandbox.js";

loadDotEnvOnce();

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");
const BUNDLED_SDK_CLI = path.join(
  REPO_ROOT,
  "node_modules",
  "@anthropic-ai",
  "claude-agent-sdk",
  "cli.js",
);

export type CheckLevel = "pass" | "warn" | "fail" | "info";

export type DoctorCheck = {
  id: string;
  label: string;
  level: CheckLevel;
  detail: string;
  fix?: string;
};

export type DoctorModeOptions = {
  full: boolean;
  smoke: boolean;
  running: boolean;
  json: boolean;
};

export type StaticProbeSnapshot = {
  nodeMajor: number;
  nodeVersion: string;
  hasCredentials: boolean;
  primaryUserId?: string;
  primaryAccountId?: string;
  configExists: boolean;
  config: Required<BotConfig>;
  localBackend: LocalBackend;
  bundledSdkCliExists: boolean;
  claudeExeResolved?: string;
  claudeAuthConfigured: boolean;
  claudeAuthSource: string;
  claudeKeyIsPlaceholder: boolean;
  antigravityAvailable: boolean;
  grokAvailable: boolean;
  grokHomeExists: boolean;
  sandboxDir: string;
  sandboxConfigExists: boolean;
  sandboxImage: string;
  sandboxBaseUrlConfigured: boolean;
  sandboxKeyConfigured: boolean;
  sandboxKeyIsPlaceholder: boolean;
  dockerReady: boolean;
  sandboxImageBuilt: boolean;
  heartbeatOnline: boolean;
  heartbeatDetail: string;
  adminOnline: boolean;
  adminUrl: string;
  pythonAvailable: boolean;
  ffmpegAvailable: boolean;
  /** 可选扩展：全智能体探测结果（省略时保持兼容旧单测快照） */
  agentReport?: AgentDetectionReport;
  /** 可选扩展：多平台渠道配置汇总 */
  channels?: ConfiguredChannelSummary[];
};

export function isPlaceholderSecret(value: string | undefined): boolean {
  const v = (value || "").trim();
  if (!v) return false;
  return (
    /^(?:replace_with|your[_-]|sk-ant-your|sk-your|xxx+|changeme|todo)/i.test(v) ||
    /placeholder/i.test(v) ||
    v.includes("REPLACE_WITH") ||
    v.includes("填你的真实") ||
    v.includes("粘贴你的")
  );
}

function commandExistsOnPath(cmd: string): boolean {
  if (!cmd) return false;
  if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    return fs.existsSync(cmd);
  }
  const checker = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(checker, [cmd], { windowsHide: true, stdio: "ignore" });
  return res.status === 0;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function detectClaudeAuth(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): { configured: boolean; source: string; isPlaceholder: boolean } {
  const directKey = env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (directKey) {
    if (isPlaceholderSecret(directKey)) {
      return { configured: false, source: "env/.env（占位符）", isPlaceholder: true };
    }
    return {
      configured: true,
      source: env.ANTHROPIC_BASE_URL ? "环境变量/.env（自定义兼容 API）" : "环境变量/.env",
      isPlaceholder: false,
    };
  }

  try {
    const settingsPath = path.join(homeDir, ".claude", "settings.json");
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        env?: Record<string, unknown>;
      };
      const settingsKey =
        (typeof parsed.env?.ANTHROPIC_API_KEY === "string" && parsed.env.ANTHROPIC_API_KEY.trim()) ||
        (typeof parsed.env?.ANTHROPIC_AUTH_TOKEN === "string" &&
          parsed.env.ANTHROPIC_AUTH_TOKEN.trim()) ||
        "";
      if (settingsKey) {
        if (isPlaceholderSecret(settingsKey)) {
          return {
            configured: false,
            source: "~/.claude/settings.json（占位符）",
            isPlaceholder: true,
          };
        }
        return { configured: true, source: "~/.claude/settings.json", isPlaceholder: false };
      }
    }
  } catch {
    /* 忽略解析失败 */
  }

  const oauthCredPath = path.join(homeDir, ".claude", ".credentials.json");
  if (fs.existsSync(oauthCredPath)) {
    try {
      const stat = fs.statSync(oauthCredPath);
      if (stat.size > 20) {
        return { configured: true, source: "~/.claude/.credentials.json", isPlaceholder: false };
      }
    } catch {
      /* ignore */
    }
  }

  try {
    const claudeJson = path.join(homeDir, ".claude.json");
    if (fs.existsSync(claudeJson)) {
      const parsed = JSON.parse(fs.readFileSync(claudeJson, "utf8")) as {
        oauthAccount?: unknown;
      };
      if (parsed && parsed.oauthAccount) {
        return { configured: true, source: "~/.claude.json（OAuth 登录）", isPlaceholder: false };
      }
    }
  } catch {
    /* ignore */
  }

  return { configured: false, source: "未检测到", isPlaceholder: false };
}

export function evaluateStaticChecks(
  snap: StaticProbeSnapshot,
  opts: Pick<DoctorModeOptions, "full" | "running">,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const defaultPureApi = snap.config.defaultPolicy?.backend === "openai-api";
  const needSandbox =
    (opts.full || (snap.configExists && snap.config.sandboxMode === true)) && !defaultPureApi;

  // 1. Node version
  checks.push(
    snap.nodeMajor >= 18
      ? { id: "node_version", label: "Node.js 版本", level: "pass", detail: snap.nodeVersion }
      : {
          id: "node_version",
          label: "Node.js 版本",
          level: "fail",
          detail: `当前 ${snap.nodeVersion}，低于最低要求 v18`,
          fix: "请安装 Node.js 18 或 22 LTS 后重新运行 npm install",
        },
  );

  // 2. Chat channels credentials (微信 / Telegram / 飞书任一就绪即可)
  const extraLiveChannels = (snap.channels ?? []).filter(
    (c) => (c.platform === "telegram" || c.platform === "feishu") && c.enabled,
  );
  if (snap.hasCredentials) {
    const extraNames = extraLiveChannels.map((c) => c.name);
    checks.push({
      id: "wechat_credentials",
      label: "微信主账号登录凭证",
      level: "pass",
      detail: `已登录（accountId: ${snap.primaryAccountId || "已配置"}）${
        extraNames.length ? `；同时已启用 ${extraNames.join(" / ")}` : ""
      }`,
    });
  } else if (extraLiveChannels.length > 0) {
    checks.push({
      id: "wechat_credentials",
      label: "聊天平台接入凭证",
      level: "pass",
      detail: `已启用 ${extraLiveChannels.map((c) => c.name).join(" / ")}（微信尚未扫码登录，可随时 npm run login 补充）`,
    });
  } else {
    checks.push({
      id: "wechat_credentials",
      label: "微信主账号登录凭证",
      level: "fail",
      detail: "未找到 credentials.json（且未配置 Telegram / 飞书）",
      fix: "运行 npm run login 用主管理员微信扫码，或在 .env 中配置 Telegram / 飞书（详见 INSTALL-GUIDE.html）",
    });
  }

  // 3. config.json & allowlist safety
  const allowed = snap.config.allowedUsers ?? [];
  const trusted = snap.config.trustedUsers ?? [];
  if (!snap.configExists) {
    checks.push({
      id: "bot_config",
      label: "安全白名单配置",
      level: "fail",
      detail: "尚未创建 config.json",
      fix: "创建 ~/.weixin-claude-bot/config.json，并把主账号 userId 写入 allowedUsers 与 trustedUsers",
    });
  } else if (allowed.length === 0) {
    checks.push({
      id: "bot_config",
      label: "安全白名单配置",
      level: "fail",
      detail: "allowedUsers 为空（危险：陌生人都能直接用你的机器人）",
      fix: "将主账号 userId 加入 config.json 的 allowedUsers 与 trustedUsers",
    });
  } else if (snap.primaryUserId && !trusted.includes(snap.primaryUserId)) {
    checks.push({
      id: "bot_config",
      label: "安全白名单配置",
      level: "warn",
      detail: `白名单 ${allowed.length} 人，但主账号未在 trustedUsers 中`,
      fix: "如需管理员直连本机或在微信里发“添加用户”，请把主账号 userId 加入 trustedUsers",
    });
  } else {
    checks.push({
      id: "bot_config",
      label: "安全白名单配置",
      level: "pass",
      detail: `白名单 ${allowed.length} 人，管理员 ${trusted.length} 人，沙箱开关=${snap.config.sandboxMode}`,
    });
  }

  // 4. Detected engines summary + active localBackend executable
  const detected: string[] = [];
  if (snap.bundledSdkCliExists || snap.claudeExeResolved) detected.push("claude");
  if (snap.antigravityAvailable) detected.push("antigravity");
  if (snap.grokAvailable) detected.push("grok");

  if (snap.localBackend === "claude") {
    if (snap.bundledSdkCliExists && !snap.claudeExeResolved) {
      checks.push({
        id: "ai_backend_exe",
        label: "AI 执行引擎（claude）",
        level: "pass",
        detail: "已使用 npm install 内置 Claude Agent SDK 引擎（无需单独全局安装 claude.exe）",
      });
    } else if (snap.claudeExeResolved) {
      checks.push({
        id: "ai_backend_exe",
        label: "AI 执行引擎（claude）",
        level: "pass",
        detail: `使用指定/本机可执行文件：${snap.claudeExeResolved}`,
      });
    } else {
      checks.push({
        id: "ai_backend_exe",
        label: "AI 执行引擎（claude）",
        level: "fail",
        detail: "未找到内置 SDK 引擎或本机 claude 可执行文件",
        fix: "运行 npm install 安装内置 @anthropic-ai/claude-agent-sdk，或设置 CLAUDE_CODE_PATH",
      });
    }
  } else if (snap.localBackend === "antigravity") {
    checks.push(
      snap.antigravityAvailable
        ? {
            id: "ai_backend_exe",
            label: "AI 执行引擎（antigravity）",
            level: "pass",
            detail: "已检测到 agy 可执行文件",
          }
        : {
            id: "ai_backend_exe",
            label: "AI 执行引擎（antigravity）",
            level: "fail",
            detail: `未检测到 agy（当前可用引擎：${detected.join(", ") || "无"}）`,
            fix: "安装 Antigravity CLI 或运行 npm run config -- --local-backend claude",
          },
    );
  } else if (snap.localBackend === "grok") {
    checks.push(
      snap.grokAvailable
        ? {
            id: "ai_backend_exe",
            label: "AI 执行引擎（grok）",
            level: "pass",
            detail: snap.grokHomeExists
              ? "已检测到 grok 可执行文件与 .grok 登录目录"
              : "已检测到 grok，但未找到 GROK_HOME/.grok 目录",
          }
        : {
            id: "ai_backend_exe",
            label: "AI 执行引擎（grok）",
            level: "fail",
            detail: `未检测到 grok（当前可用引擎：${detected.join(", ") || "无"}）`,
            fix: "安装 Grok CLI 或运行 npm run detect-agent -- --apply 自动切换可用引擎",
          },
    );
  } else {
    const probed = snap.agentReport?.agents.find((a) => a.id === snap.localBackend);
    const readyList =
      snap.agentReport?.agents.filter((a) => a.ready).map((a) => a.id) ?? detected;
    const label = `AI 执行引擎（${getBackendLabel(snap.localBackend)}）`;
    if (probed?.ready) {
      checks.push({ id: "ai_backend_exe", label, level: "pass", detail: probed.detail });
    } else if (probed?.installed) {
      checks.push({
        id: "ai_backend_exe",
        label,
        level: "fail",
        detail: probed.detail,
        fix: `请先完成 ${snap.localBackend} 登录或在 .env 中补齐对应密钥（详见 INSTALL-GUIDE.html）；或运行 npm run detect-agent -- --apply`,
      });
    } else {
      checks.push({
        id: "ai_backend_exe",
        label,
        level: "fail",
        detail: `${probed?.detail || `未检测到 ${snap.localBackend}`}（当前已就绪：${readyList.join(", ") || "无"}）`,
        fix: `安装/配置 ${snap.localBackend}，或运行 npm run detect-agent -- --apply 改用本机已就绪智能体`,
      });
    }
  }

  // 5. AI backend auth
  if (snap.localBackend === "claude") {
    if (snap.claudeAuthConfigured) {
      checks.push({
        id: "ai_backend_auth",
        label: "AI 模型鉴权/密钥",
        level: "pass",
        detail: `已就绪（来源：${snap.claudeAuthSource}）`,
      });
    } else {
      const altHint = (
        snap.agentReport
          ? snap.agentReport.agents.filter((a) => a.ready && a.id !== "claude").map((a) => a.id)
          : detected.filter((x) => x !== "claude")
      );
      const altText = altHint.length
        ? `；或改用本机已就绪引擎（npm run detect-agent -- --apply，检测到：${altHint.join(", ")}）`
        : "";
      checks.push({
        id: "ai_backend_auth",
        label: "AI 模型鉴权/密钥",
        level: "fail",
        detail: snap.claudeKeyIsPlaceholder
          ? `检测到示例占位符密钥（${snap.claudeAuthSource}），尚未填写真实 API Key`
          : "未检测到 Claude 登录态或 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN",
        fix: `复制 .env.example 为 .env 并填入 ANTHROPIC_BASE_URL 与 ANTHROPIC_AUTH_TOKEN（支持 Anthropic / DeepSeek / 智谱 / MiniMax 等兼容 API，详见 INSTALL-GUIDE.html）${altText}`,
      });
    }

    if (snap.config.permissionMode === "auto") {
      checks.push({
        id: "permission_mode",
        label: "Claude 权限模式",
        level: "warn",
        detail:
          "当前为 auto（仅限 Claude Team/Enterprise 订阅可用；普通账号或第三方兼容 API 极易退出报“处理失败”）",
        fix: "运行 npm run config -- --permission-mode acceptEdits（或 bypassPermissions）",
      });
    } else {
      checks.push({
        id: "permission_mode",
        label: "Claude 权限模式",
        level: "pass",
        detail: snap.config.permissionMode,
      });
    }
  } else if (snap.localBackend === "grok" && !snap.grokHomeExists) {
    checks.push({
      id: "ai_backend_auth",
      label: "Grok 登录目录",
      level: "warn",
      detail: "未找到 GROK_HOME 或 ~/.grok，计划任务后台启动可能提示未登录",
      fix: "在 .env 中显式设置 GROK_HOME 并完成 grok 登录",
    });
  }

  if (defaultPureApi && snap.localBackend !== "openai-api") {
    const openaiProbed = snap.agentReport?.agents.find((a) => a.id === "openai-api");
    if (openaiProbed) {
      checks.push(
        openaiProbed.ready
          ? {
              id: "external_openai_api",
              label: "外部用户纯 API 引擎（openai-api）",
              level: "pass",
              detail: openaiProbed.detail,
            }
          : {
              id: "external_openai_api",
              label: "外部用户纯 API 引擎（openai-api）",
              level: "fail",
              detail: openaiProbed.detail,
              fix: "在 .env 中补齐 OPENAI_BASE_URL、OPENAI_API_KEY 与 OPENAI_MODEL（详见 INSTALL-GUIDE.html）",
            },
      );
    }
  }

  // 6. Sandbox mode & config
  if (opts.full && !snap.config.sandboxMode) {
    checks.push({
      id: "sandbox_mode",
      label: "多用户沙箱总开关",
      level: "fail",
      detail: "当前 sandboxMode=false，微信内“添加用户”不可用（完整模式要求开启）",
      fix: "完成 Docker 沙箱配置后运行 npm run config -- --sandbox-mode true",
    });
  } else if (!snap.config.sandboxMode) {
    checks.push({
      id: "sandbox_mode",
      label: "多用户沙箱总开关",
      level: "warn",
      detail: "当前为单人本机模式（sandboxMode=false），微信内“添加用户”已禁用",
      fix: "如需让别人扫码共用，请先配置 Docker 沙箱并运行 npm run config -- --sandbox-mode true",
    });
  } else {
    checks.push({
      id: "sandbox_mode",
      label: "多用户沙箱总开关",
      level: "pass",
      detail: "已开启（sandboxMode=true）",
    });
  }

  if (snap.sandboxBaseUrlConfigured && snap.sandboxKeyConfigured && !snap.sandboxKeyIsPlaceholder) {
    checks.push({
      id: "sandbox_config",
      label: "Docker 沙箱模型配置",
      level: "pass",
      detail: `已配置（镜像 ${snap.sandboxImage}）`,
    });
  } else {
    const reason = !snap.sandboxConfigExists && !snap.sandboxBaseUrlConfigured
      ? "缺少 sandbox/sandbox.config.json"
      : snap.sandboxKeyIsPlaceholder
        ? "sandbox.config.json 的 upstreamAuthToken 仍是示例占位符"
        : "sandbox.config.json 缺少 baseUrl 或 upstreamAuthToken";
    checks.push({
      id: "sandbox_config",
      label: "Docker 沙箱模型配置",
      level: needSandbox ? "fail" : "warn",
      detail: reason,
      fix: "复制 sandbox/sandbox.config.example.json 为 sandbox/sandbox.config.json，并填入真实 baseUrl、upstreamAuthToken 和 model",
    });
  }

  if (snap.dockerReady && snap.sandboxImageBuilt) {
    checks.push({
      id: "sandbox_docker",
      label: "Docker 引擎与沙箱镜像",
      level: "pass",
      detail: `Docker 运行正常，镜像 ${snap.sandboxImage} 已就绪`,
    });
  } else if (!snap.dockerReady) {
    checks.push({
      id: "sandbox_docker",
      label: "Docker 引擎与沙箱镜像",
      level: needSandbox ? "fail" : "warn",
      detail: "未检测到运行中的 Docker 引擎",
      fix: "安装并启动 Docker Desktop（或 Linux Docker Engine），然后执行 docker build -t claude-sandbox:3 ./sandbox/image",
    });
  } else {
    checks.push({
      id: "sandbox_docker",
      label: "Docker 引擎与沙箱镜像",
      level: needSandbox ? "fail" : "warn",
      detail: `Docker 已运行，但尚未构建镜像 ${snap.sandboxImage}`,
      fix: `运行 docker build -t ${snap.sandboxImage} ./sandbox/image`,
    });
  }

  // 7. Live runtime (Bot heartbeat & Admin dashboard)
  checks.push(
    snap.heartbeatOnline
      ? { id: "runtime_bot", label: "机器人在线心跳", level: "pass", detail: snap.heartbeatDetail }
      : {
          id: "runtime_bot",
          label: "机器人在线心跳",
          level: opts.running ? "fail" : "warn",
          detail: snap.heartbeatDetail,
          fix: "启动机器人：Windows 运行 启动机器人.bat，或跨平台运行 npm start",
        },
  );

  checks.push(
    snap.adminOnline
      ? {
          id: "runtime_admin",
          label: "本机管理后台",
          level: "pass",
          detail: `${snap.adminUrl} 响应正常`,
        }
      : {
          id: "runtime_admin",
          label: "本机管理后台",
          level: opts.running ? "fail" : "warn",
          detail: `${snap.adminUrl} 未监听`,
          fix: "启动管理后台：npm run admin（或 Windows 运行 admin\\启动后台.bat）",
        },
  );

  // 8. Optional media tools & multi-channel summary
  checks.push({
    id: "optional_media",
    label: "可选媒体工具（文档提取 / 离线转写）",
    level: snap.pythonAvailable && snap.ffmpegAvailable ? "pass" : "info",
    detail: `Python=${snap.pythonAvailable ? "已装" : "未装"}，ffmpeg=${snap.ffmpegAvailable ? "已装" : "未装"}（不影响核心文字与文件收发）`,
  });

  if (snap.agentReport) {
    const readyNames = snap.agentReport.agents.filter((a) => a.ready).map((a) => a.id);
    checks.push({
      id: "optional_agents",
      label: "多智能体自动识别（npm run detect-agent）",
      level: "info",
      detail: `当前宿主=${snap.agentReport.callerAgent || "普通终端"}；本机已就绪=${readyNames.join(", ") || "暂无"}；推荐=${snap.agentReport.recommended}`,
    });
  }

  if (snap.channels) {
    const enabledNames = snap.channels.filter((c) => c.enabled).map((c) => c.name);
    checks.push({
      id: "optional_channels",
      label: "多平台渠道状态（npm run invite）",
      level: "info",
      detail: `已启用：${enabledNames.join("、") || "无"}（可选：微信 / Telegram / 飞书 / QQ 官方入口）`,
    });
  }

  return checks;
}

async function probeSystem(): Promise<StaticProbeSnapshot> {
  const creds = loadCredentials();
  const configPath = path.join(STATE_DIR, "config.json");
  const configExists = fs.existsSync(configPath);
  const config = loadConfig();
  const localBackend: LocalBackend = config.localBackend ?? "claude";

  const bundledSdkCliExists = fs.existsSync(BUNDLED_SDK_CLI);
  const claudeExeResolved = resolveClaudeExecutable();
  const claudeAuth = detectClaudeAuth();

  const agyExe = resolveAntigravityExecutable();
  const antigravityAvailable = commandExistsOnPath(agyExe);

  const grokExe = resolveGrokExecutable();
  const grokAvailable = commandExistsOnPath(grokExe);
  const grokHome = resolveGrokHome(grokExe);
  const grokHomeExists = Boolean(grokHome && fs.existsSync(grokHome));

  const sandboxDir = process.env.SANDBOX_DIR || path.join(REPO_ROOT, "sandbox");
  const sandboxConfigPath = path.join(sandboxDir, "sandbox.config.json");
  const sandboxConfigExists = fs.existsSync(sandboxConfigPath);
  let sandboxRaw: Record<string, unknown> = {};
  if (sandboxConfigExists) {
    try {
      sandboxRaw = JSON.parse(fs.readFileSync(sandboxConfigPath, "utf8")) as Record<string, unknown>;
    } catch {
      sandboxRaw = {};
    }
  }
  const sandboxImage = String(process.env.SANDBOX_IMAGE || sandboxRaw.image || "claude-sandbox:3");
  const sandboxBaseUrl = String(process.env.SANDBOX_BASE_URL || sandboxRaw.baseUrl || "").trim();
  // 若 baseUrl 指向本机代理（host.docker.internal / 127.0.0.1），允许使用占位 token
  const isLocalGateway = /^https?:\/\/(?:host\.docker\.internal|127\.0\.0\.1|localhost)(?::\d+)?/i.test(
    sandboxBaseUrl,
  );
  // 非本地网关时严禁回退读 authToken（其默认示例值 sandbox-placeholder-token 不是上游真密钥）
  const sandboxKey = String(
    process.env.SANDBOX_UPSTREAM_AUTH_TOKEN ||
      sandboxRaw.upstreamAuthToken ||
      (isLocalGateway ? sandboxRaw.authToken : "") ||
      "",
  ).trim();
  const sandboxKeyIsPlaceholder = isPlaceholderSecret(sandboxKey);
  const sandboxKeyConfigured = Boolean(sandboxKey) || isLocalGateway;

  let dockerReady = false;
  let sandboxImageBuilt = false;
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 8000,
    });
    dockerReady = true;
    execFileSync("docker", ["image", "inspect", sandboxImage], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 8000,
    });
    sandboxImageBuilt = true;
  } catch {
    /* docker 未装/未启动或镜像未构建 */
  }

  // Heartbeat check
  let heartbeatOnline = false;
  let heartbeatDetail = "未找到 heartbeat.json（尚未启动）";
  const beatPath = path.join(STATE_DIR, "telemetry", "heartbeat.json");
  if (fs.existsSync(beatPath)) {
    try {
      const beat = JSON.parse(fs.readFileSync(beatPath, "utf8")) as {
        ts?: string;
        pid?: number;
        accounts?: number;
      };
      const ageSec = beat.ts ? Math.round((Date.now() - Date.parse(beat.ts)) / 1000) : Infinity;
      const alive = typeof beat.pid === "number" && isPidAlive(beat.pid);
      if (alive && ageSec <= 90) {
        heartbeatOnline = true;
        heartbeatDetail = `在线（PID ${beat.pid}，${beat.accounts ?? 1} 个账号，心跳 ${ageSec}s 前）`;
      } else {
        heartbeatDetail = `离线（PID ${beat.pid ?? "?"} ${alive ? "存活" : "已退出"}，心跳 ${Number.isFinite(ageSec) ? `${ageSec}s` : "未知"} 前）`;
      }
    } catch {
      heartbeatDetail = "heartbeat.json 无法解析";
    }
  }

  // Admin check
  const adminPort = process.env.ADMIN_PORT || "8787";
  const adminUrl = `http://127.0.0.1:${adminPort}/`;
  let adminOnline = false;
  try {
    const res = await fetch(adminUrl, { signal: AbortSignal.timeout(2500) });
    adminOnline = res.ok;
  } catch {
    adminOnline = false;
  }

  const pythonAvailable = commandExistsOnPath(process.platform === "win32" ? "python" : "python3");
  const ffmpegAvailable = commandExistsOnPath("ffmpeg");
  const nodeMajor = Number(process.versions.node.split(".")[0] || 0);
  const agentReport = detectInstalledAgents();
  const channels = inspectConfiguredChannels({
    hasWechatCreds: Boolean(creds?.botToken && creds?.accountId),
  });

  return {
    nodeMajor,
    nodeVersion: process.version,
    hasCredentials: Boolean(creds?.botToken && creds?.accountId),
    primaryUserId: creds?.userId,
    primaryAccountId: creds?.accountId,
    configExists,
    config,
    localBackend,
    bundledSdkCliExists,
    claudeExeResolved,
    claudeAuthConfigured: claudeAuth.configured,
    claudeAuthSource: claudeAuth.source,
    claudeKeyIsPlaceholder: claudeAuth.isPlaceholder,
    antigravityAvailable,
    grokAvailable,
    grokHomeExists,
    sandboxDir,
    sandboxConfigExists,
    sandboxImage,
    sandboxBaseUrlConfigured: Boolean(sandboxBaseUrl),
    sandboxKeyConfigured,
    sandboxKeyIsPlaceholder: isLocalGateway ? false : sandboxKeyIsPlaceholder,
    dockerReady,
    sandboxImageBuilt,
    heartbeatOnline,
    heartbeatDetail,
    adminOnline,
    adminUrl,
    pythonAvailable,
    ffmpegAvailable,
    agentReport,
    channels,
  };
}

async function runSmokeTests(
  snap: StaticProbeSnapshot,
  opts: DoctorModeOptions,
): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = [];
  // 清理嵌套环境变量（含无下划线的 CLAUDECODE），模拟真实启动环境
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (
      k === "CLAUDECODE" ||
      (k.startsWith("CLAUDE_") && k !== "CLAUDE_CODE_PATH") ||
      k.startsWith("ORCA_")
    ) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }

  const prompt = "只回复两个字：正常";
  const cwd = fs.existsSync(snap.config.cwd) ? snap.config.cwd : os.tmpdir();
  try {
    const start = Date.now();
    const smokeModel =
      snap.localBackend === "antigravity"
        ? snap.config.antigravityModel || DEFAULT_ANTIGRAVITY_MODEL
        : snap.localBackend === "grok"
          ? snap.config.grokModel || DEFAULT_GROK_MODEL
          : snap.localBackend === "claude"
            ? snap.config.model
            : "";
    const r = await askBackend(snap.localBackend, prompt, {
      model: smokeModel,
      reasoningEffort: snap.config.grokReasoningEffort || DEFAULT_GROK_REASONING_EFFORT,
      maxTurns: 1,
      systemPrompt: "只用纯文本回复。",
      cwd,
      permissionMode: snap.config.permissionMode,
      timeoutMs: 90_000,
    });
    const reply = r.text;
    const clean = reply.replace(/\s+/g, " ").trim();
    const ok = Boolean(clean) && !clean.startsWith("⚠️") && !/未返回文本内容/.test(clean);
    results.push({
      id: "smoke_local",
      label: `真实对话测试（${snap.localBackend}）`,
      level: ok ? "pass" : "fail",
      detail: ok
        ? `通过（${Date.now() - start}ms，回复：${clean.slice(0, 40)}）`
        : `未拿到有效回复：${clean.slice(0, 120)}`,
      ...(ok ? {} : { fix: "请检查模型密钥、网络连通性及 permissionMode 设置" }),
    });
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err))
      .replace(/\s+/g, " ")
      .slice(0, 220);
    results.push({
      id: "smoke_local",
      label: `真实对话测试（${snap.localBackend}）`,
      level: "fail",
      detail: `调用失败：${msg}`,
      fix:
        snap.localBackend === "claude"
          ? "检查 .env 的 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN 或 Claude 登录态；若 permissionMode 为 auto 请改 acceptEdits"
          : `检查 ${snap.localBackend} CLI 登录状态与网络`,
    });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
  }

  if (
    snap.config.defaultPolicy?.backend === "openai-api" &&
    snap.localBackend !== "openai-api"
  ) {
    try {
      const start = Date.now();
      const r = await askBackend("openai-api", prompt, {
        model: "",
        maxTurns: 1,
        systemPrompt: "只用纯文本回复。",
        cwd,
        permissionMode: "acceptEdits",
        timeoutMs: 60_000,
      });
      const clean = (r.text || "").replace(/\s+/g, " ").trim();
      const ok = Boolean(clean) && !clean.startsWith("⚠️") && !/未返回文本内容/.test(clean);
      results.push({
        id: "smoke_external_openai",
        label: "外部用户纯 API 真实对话测试（openai-api）",
        level: ok ? "pass" : "fail",
        detail: ok
          ? `通过（${Date.now() - start}ms，回复：${clean.slice(0, 40)}）`
          : `未拿到有效回复：${clean.slice(0, 120)}`,
        ...(ok
          ? {}
          : { fix: "请检查 .env 中的 OPENAI_BASE_URL、OPENAI_API_KEY 与 OPENAI_MODEL" }),
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err))
        .replace(/\s+/g, " ")
        .slice(0, 220);
      results.push({
        id: "smoke_external_openai",
        label: "外部用户纯 API 真实对话测试（openai-api）",
        level: "fail",
        detail: `调用失败：${msg}`,
        fix: "请检查 .env 中的 OPENAI_BASE_URL、OPENAI_API_KEY 与 OPENAI_MODEL",
      });
    }
  }

  if ((opts.full || snap.config.sandboxMode === true) && snap.config.defaultPolicy?.backend !== "openai-api") {
    if (!snap.dockerReady || !snap.sandboxImageBuilt || !snap.sandboxBaseUrlConfigured) {
      results.push({
        id: "smoke_sandbox",
        label: "Docker 沙箱真实对话测试",
        level: "fail",
        detail: "前置 Docker / 镜像 / sandbox.config.json 未就绪，跳过容器实测",
        fix: "先修复上面的 Docker 与沙箱配置红灯后再重跑 --smoke",
      });
    } else {
      try {
        const start = Date.now();
        const r = await askInSandbox("selftest_doctor", prompt, {
          tier: "sandbox",
          network: "gateway",
          dailyReplies: 0,
          dailyTokens: 0,
        });
        const clean = (r.text || "").replace(/\s+/g, " ").trim();
        const ok = r.status !== "error" && r.exitCode === 0 && Boolean(clean);
        results.push({
          id: "smoke_sandbox",
          label: "Docker 沙箱真实对话测试",
          level: ok ? "pass" : "fail",
          detail: ok
            ? `通过（${Date.now() - start}ms，回复：${clean.slice(0, 40)}）`
            : `失败：${(r.reason || clean).slice(0, 160)}`,
          ...(ok ? {} : { fix: "检查 sandbox/sandbox.config.json 里的 baseUrl / upstreamAuthToken / model" }),
        });
      } catch (err) {
        results.push({
          id: "smoke_sandbox",
          label: "Docker 沙箱真实对话测试",
          level: "fail",
          detail: `异常：${(err instanceof Error ? err.message : String(err)).slice(0, 180)}`,
          fix: "检查 Docker Desktop 状态与 sandbox/sandbox.config.json",
        });
      }
    }
  }

  return results;
}

function parseArgs(argv: string[]): DoctorModeOptions {
  const set = new Set(argv);
  return {
    full: set.has("--full"),
    smoke: set.has("--smoke"),
    running: set.has("--running"),
    json: set.has("--json"),
  };
}

function iconFor(level: CheckLevel): string {
  switch (level) {
    case "pass":
      return "✅";
    case "warn":
      return "⚠️";
    case "fail":
      return "❌";
    case "info":
      return "ℹ️";
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const snap = await probeSystem();
  const checks = evaluateStaticChecks(snap, opts);
  if (opts.smoke) {
    checks.push(...(await runSmokeTests(snap, opts)));
  }

  const failCount = checks.filter((c) => c.level === "fail").length;
  const warnCount = checks.filter((c) => c.level === "warn").length;
  const ok = failCount === 0;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          mode: opts.full ? "full" : snap.config.sandboxMode ? "sandbox" : "single-user",
          stateDir: STATE_DIR,
          failCount,
          warnCount,
          checks,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("\n=== WeChat AI Bot 环境体检与验收 ===");
    console.log(`状态目录: ${STATE_DIR}`);
    console.log(
      `验收标准: ${opts.full ? "完整多用户版（含 Docker 沙箱）" : "当前配置模式"}${opts.smoke ? " + 真实对话实测" : ""}${opts.running ? " + 运行态在线校验" : ""}\n`,
    );
    for (const c of checks) {
      console.log(`${iconFor(c.level)} [${c.label}] ${c.detail}`);
      if (c.fix) {
        console.log(`   👉 修复建议：${c.fix}`);
      }
    }
    console.log(
      `\n结论: ${ok ? "✅ 全部必检项通过，可以交付使用！" : `❌ 有 ${failCount} 项必检未通过（请先按上方提示修复，修复后再重跑本命令）`}` +
        (warnCount > 0 ? `（另有 ${warnCount} 项提醒）` : ""),
    );
    console.log();
  }

  process.exitCode = ok ? 0 : 1;
}

const isEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  void main();
}
