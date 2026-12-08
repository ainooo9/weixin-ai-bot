/**
 * 统一智能体引擎注册表（支持 Claude / Antigravity / Grok / Codex / Gemini CLI /
 * OpenCode / Hermes / Cursor Agent / OpenAI 兼容 API / 自定义 CLI 命令模板）。
 *
 * 目标：用户把安装提示词发给哪个智能体，就可以直接把那个智能体连到微信/Telegram/飞书，
 * 无需强行绑定单一厂商或重复安装全局程序。
 */

export const ALL_LOCAL_BACKENDS = [
  "claude",
  "antigravity",
  "grok",
  "codex",
  "gemini",
  "opencode",
  "hermes",
  "cursor",
  "openai-api",
  "custom",
] as const;

export type LocalBackend = (typeof ALL_LOCAL_BACKENDS)[number];

export type BackendKind = "sdk" | "cli" | "api" | "custom";

export type BackendMeta = {
  id: LocalBackend;
  label: string;
  shortLabel: string;
  kind: BackendKind;
  defaultModel: string;
  /** 外部顾客（sandbox 档位）显式切到此引擎时的隔离说明 */
  isolationNote: string;
  description: string;
};

export const BACKEND_META: Record<LocalBackend, BackendMeta> = {
  claude: {
    id: "claude",
    label: "Claude Code（内置 SDK / Anthropic 兼容 API）",
    shortLabel: "Claude Code",
    kind: "sdk",
    defaultModel: "claude-sonnet-4-6",
    isolationNote: "默认走 Docker 一户一容器强隔离（真密钥不进容器）",
    description:
      "npm install 已内置完整引擎，支持 Anthropic 官方及 DeepSeek / 智谱 / MiniMax / Kimi 等 Anthropic 兼容接口，或本机 Claude 登录态。",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity CLI（Google / agy）",
    shortLabel: "Antigravity",
    kind: "cli",
    defaultModel: "gemini-4-neon-medium",
    isolationNote: "本机账号软隔离（独立工作目录 + acceptEdits + 每日配额）",
    description: "复用本机已登录的 Antigravity (agy) CLI，无需额外申请 API Key。",
  },
  grok: {
    id: "grok",
    label: "Grok CLI（grok.com 账号）",
    shortLabel: "Grok",
    kind: "cli",
    defaultModel: "grok-4.7-build-fast",
    isolationNote: "本机账号软隔离（独立工作目录 + acceptEdits + 每日配额）",
    description: "复用本机已登录的 Grok CLI，支持推理力度配置。",
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex CLI（codex exec）",
    shortLabel: "Codex",
    kind: "cli",
    defaultModel: "gpt-5.4",
    isolationNote: "本机账号软隔离（独立工作目录 + --sandbox workspace-write + 每日配额）",
    description: "复用本机已登录的 OpenAI Codex CLI，支持多轮 resume。",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini CLI（gemini）",
    shortLabel: "Gemini CLI",
    kind: "cli",
    defaultModel: "gemini-2.5-pro",
    isolationNote: "本机账号软隔离（独立工作目录 + auto_edit + 每日配额）",
    description: "复用本机已登录的 Gemini CLI 或 GEMINI_API_KEY。",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode CLI（opencode run）",
    shortLabel: "OpenCode",
    kind: "cli",
    defaultModel: "",
    isolationNote: "本机账号软隔离（独立工作目录 + 每日配额）",
    description: "复用本机已配置的 OpenCode CLI（保留你在 OpenCode 中选好的模型与 Provider）。",
  },
  hermes: {
    id: "hermes",
    label: "Hermes CLI（hermes chat）",
    shortLabel: "Hermes",
    kind: "cli",
    defaultModel: "",
    isolationNote: "本机账号软隔离（独立工作目录 + 每日配额）",
    description: "复用本机已配置的 Hermes Agent CLI。",
  },
  cursor: {
    id: "cursor",
    label: "Cursor Agent CLI（cursor-agent）",
    shortLabel: "Cursor Agent",
    kind: "cli",
    defaultModel: "",
    isolationNote: "本机账号软隔离（独立工作目录 + 每日配额）",
    description: "复用本机已登录的 Cursor Agent 命令行版本。",
  },
  "openai-api": {
    id: "openai-api",
    label: "通用 OpenAI 兼容 API（DeepSeek / 千问 / Kimi / Ollama 等）",
    shortLabel: "OpenAI API",
    kind: "api",
    defaultModel: "gpt-4o-mini",
    isolationNote: "纯对话接口（不读写宿主机任何文件 + 每日配额）",
    description:
      "零依赖直连任意 OpenAI Chat Completions 兼容接口（含 OpenAI、DeepSeek、通义千问、Kimi、智谱、硅基流动、OpenRouter、本地 Ollama）。",
  },
  custom: {
    id: "custom",
    label: "自定义 CLI 智能体（CUSTOM_AGENT_CMD）",
    shortLabel: "自定义 CLI",
    kind: "custom",
    defaultModel: "",
    isolationNote: "按独立工作目录运行自定义命令模板 + 每日配额",
    description:
      "通过 .env 中的 CUSTOM_AGENT_CMD 对接任意其他命令行智能体（支持 {prompt} / {prompt_file} / {cwd} / {model} / {session_id} 占位符或 stdin）。",
  },
};

const BACKEND_SET = new Set<string>(ALL_LOCAL_BACKENDS);

export function isLocalBackend(value: unknown): value is LocalBackend {
  return typeof value === "string" && BACKEND_SET.has(value.trim());
}

export function normalizeLocalBackend(value: unknown): LocalBackend | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return BACKEND_SET.has(trimmed) ? (trimmed as LocalBackend) : null;
}

/**
 * 解析最终生效的本机引擎：个人覆盖 > 全局 config.localBackend > 默认 "claude"。
 * 同时修复了旧版只认 antigravity、忽略全局 grok 配置的问题。
 */
export function resolveLocalBackend(
  policyBackend?: unknown,
  configBackend?: unknown,
): LocalBackend {
  return (
    normalizeLocalBackend(policyBackend) ??
    normalizeLocalBackend(configBackend) ??
    "claude"
  );
}

export function getBackendLabel(backend: LocalBackend): string {
  return BACKEND_META[backend]?.shortLabel ?? backend;
}
