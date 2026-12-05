/**
 * 自动检测“当前正在帮用户安装的宿主智能体”以及本机所有可用 AI 引擎。
 *
 * 原则：
 *   1. 如果用户把安装提示词发给了 Codex / Antigravity / Grok / Gemini CLI /
 *      Claude Code / OpenCode / Hermes / Cursor，优先识别并推荐“当前这个智能体”；
 *   2. 绝不读取或输出任何 API Key / Token 明文，只检查“是否存在且非示例占位符”。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAntigravityExecutable } from "../claude/antigravity.js";
import { resolveGrokExecutable, resolveGrokHome } from "../claude/grok.js";
import { resolveClaudeExecutable } from "../claude/handler.js";
import { BACKEND_META, type LocalBackend } from "./registry.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const DEFAULT_BUNDLED_SDK_CLI = path.join(
  REPO_ROOT,
  "node_modules",
  "@anthropic-ai",
  "claude-agent-sdk",
  "cli.js",
);

export type AgentProbeItem = {
  id: LocalBackend;
  label: string;
  installed: boolean;
  authReady: boolean;
  ready: boolean;
  isCaller: boolean;
  executable?: string;
  detail: string;
};

export type AgentDetectionReport = {
  callerAgent: LocalBackend | null;
  callerReason: string;
  recommended: LocalBackend;
  recommendedReady: boolean;
  recommendedReason: string;
  agents: AgentProbeItem[];
};

export function isPlaceholderValue(value: string | undefined): boolean {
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

function defaultCommandExists(cmd: string): boolean {
  if (!cmd) return false;
  if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    return fs.existsSync(cmd);
  }
  const checker = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(checker, [cmd], { windowsHide: true, stdio: "ignore" });
  return res.status === 0;
}

function hasPrefixEnv(env: NodeJS.ProcessEnv, prefixes: string[]): string | null {
  for (const key of Object.keys(env)) {
    const val = env[key];
    if (!val || !val.trim()) continue;
    for (const prefix of prefixes) {
      if (key === prefix || key.startsWith(prefix)) return key;
    }
  }
  return null;
}

/**
 * 识别“当前正在运行本命令的宿主 AI 智能体”。
 * 使用环境变量前缀/特征路径判断，不侵入用户文件。
 */
export function detectCallerAgent(
  env: NodeJS.ProcessEnv = process.env,
): { agent: LocalBackend | null; reason: string } {
  const agyHit = hasPrefixEnv(env, ["ANTIGRAVITY_", "AGY_"]);
  const userProfile = String(env["USERPROFILE"] || env["HOME"] || "");
  if (agyHit && agyHit !== "ANTIGRAVITY_CLI_PATH") {
    return { agent: "antigravity", reason: `检测到宿主环境变量 ${agyHit}` };
  }
  if (/[\\/]+Antigravity[\\/]+home$/i.test(userProfile)) {
    return { agent: "antigravity", reason: "检测到 Antigravity 运行环境目录" };
  }

  const claudeHit = hasPrefixEnv(env, ["CLAUDECODE", "CLAUDE_CODE_SESSION", "CLAUDE_CODE_ENTRYPOINT"]);
  if (claudeHit) {
    return { agent: "claude", reason: `检测到宿主环境变量 ${claudeHit}` };
  }

  const codexHit = hasPrefixEnv(env, ["CODEX_SESSION", "CODEX_THREAD", "CODEX_CI", "CODEX_SANDBOX"]);
  if (codexHit) {
    return { agent: "codex", reason: `检测到宿主环境变量 ${codexHit}` };
  }

  const grokHit = hasPrefixEnv(env, ["GROK_SESSION", "GROK_CONVERSATION", "GROK_THREAD"]);
  if (grokHit) {
    return { agent: "grok", reason: `检测到宿主环境变量 ${grokHit}` };
  }

  const geminiHit = hasPrefixEnv(env, ["GEMINI_CLI_SESSION", "GEMINI_CLI_ACTIVE", "GEMINI_CLI_VERSION"]);
  if (geminiHit) {
    return { agent: "gemini", reason: `检测到宿主环境变量 ${geminiHit}` };
  }

  const openCodeHit = hasPrefixEnv(env, ["OPENCODE_SESSION", "OPENCODE_CLIENT", "OPENCODE_PID"]);
  if (openCodeHit) {
    return { agent: "opencode", reason: `检测到宿主环境变量 ${openCodeHit}` };
  }

  const hermesHit = hasPrefixEnv(env, ["HERMES_SESSION", "HERMES_AGENT"]);
  if (hermesHit) {
    return { agent: "hermes", reason: `检测到宿主环境变量 ${hermesHit}` };
  }

  const cursorHit = hasPrefixEnv(env, ["CURSOR_AGENT", "CURSOR_TRACE_ID", "CURSOR_SESSION"]);
  if (cursorHit) {
    return { agent: "cursor", reason: `检测到宿主环境变量 ${cursorHit}` };
  }

  return { agent: null, reason: "当前在普通终端中运行，未检测到特定宿主智能体" };
}

export function resolveSimpleCli(
  explicitEnv: string | undefined,
  candidates: string[],
  commandExists: (c: string) => boolean = defaultCommandExists,
): { found: boolean; exe?: string } {
  const explicit = explicitEnv?.trim();
  if (explicit) {
    return { found: commandExists(explicit), exe: explicit };
  }
  for (const candidate of candidates) {
    if (commandExists(candidate)) {
      return { found: true, exe: candidate };
    }
  }
  return { found: false };
}

function hasClaudeAuthQuick(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  exists: (p: string) => boolean,
  readFile: (p: string) => string,
): { ready: boolean; source: string } {
  const key = env["ANTHROPIC_API_KEY"]?.trim() || env["ANTHROPIC_AUTH_TOKEN"]?.trim();
  if (key && !isPlaceholderValue(key)) {
    return { ready: true, source: env["ANTHROPIC_BASE_URL"] ? ".env/环境变量（兼容 API）" : ".env/环境变量" };
  }
  const settingsPath = path.join(homeDir, ".claude", "settings.json");
  if (exists(settingsPath)) {
    try {
      const parsed = JSON.parse(readFile(settingsPath)) as { env?: Record<string, unknown> };
      const k =
        (typeof parsed.env?.ANTHROPIC_API_KEY === "string" && parsed.env.ANTHROPIC_API_KEY.trim()) ||
        (typeof parsed.env?.ANTHROPIC_AUTH_TOKEN === "string" && parsed.env.ANTHROPIC_AUTH_TOKEN.trim()) ||
        "";
      if (k && !isPlaceholderValue(k)) return { ready: true, source: "~/.claude/settings.json" };
    } catch {
      /* ignore */
    }
  }
  const credPath = path.join(homeDir, ".claude", ".credentials.json");
  if (exists(credPath)) {
    return { ready: true, source: "~/.claude/.credentials.json" };
  }
  const claudeJson = path.join(homeDir, ".claude.json");
  if (exists(claudeJson)) {
    try {
      const parsed = JSON.parse(readFile(claudeJson)) as { oauthAccount?: unknown };
      if (parsed?.oauthAccount) return { ready: true, source: "~/.claude.json（OAuth）" };
    } catch {
      /* ignore */
    }
  }
  return { ready: false, source: "未配置密钥/登录态" };
}

function checkRealHomeDirs(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const dirs = [homeDir];
  const systemDrive = env["SystemDrive"] || "C:";
  const userName = env["USERNAME"] || "";
  if (process.platform === "win32" && userName) {
    const winProfile = path.join(`${systemDrive}\\`, "Users", userName);
    if (!dirs.includes(winProfile)) dirs.push(winProfile);
  }
  return dirs;
}

function hasAnySubPath(
  homes: string[],
  relSegments: string[],
  exists: (p: string) => boolean,
): boolean {
  return homes.some((h) => exists(path.join(h, ...relSegments)));
}

export type DetectAgentsOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  bundledSdkCliPath?: string;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
  commandExists?: (cmd: string) => boolean;
};

/**
 * 扫描本机全部 10 种智能体/API 引擎，并按“当前宿主 AI 优先”给出推荐项。
 */
export function detectInstalledAgents(opts: DetectAgentsOptions = {}): AgentDetectionReport {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;
  const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const commandExists = opts.commandExists ?? defaultCommandExists;
  const bundledCliPath = opts.bundledSdkCliPath ?? DEFAULT_BUNDLED_SDK_CLI;
  const isWin = platform === "win32";
  const homes = opts.homeDir ? [homeDir] : checkRealHomeDirs(homeDir, env);

  const caller = detectCallerAgent(env);

  // 1. Claude (bundled SDK or CLI)
  const bundledExists = exists(bundledCliPath);
  const claudeExe = resolveClaudeExecutable({ env, platform, homeDir, bundledCliPath, exists });
  const claudeInstalled = bundledExists || Boolean(claudeExe && commandExists(claudeExe));
  let claudeAuth = { ready: false, source: "未配置密钥/登录态" };
  for (const h of homes) {
    const res = hasClaudeAuthQuick(env, h, exists, readFile);
    if (res.ready) {
      claudeAuth = res;
      break;
    }
  }

  // 2. Antigravity
  const agyExe = env["ANTIGRAVITY_CLI_PATH"]?.trim() || resolveAntigravityExecutable();
  const agyInstalled = commandExists(agyExe) || commandExists(isWin ? "agy.exe" : "agy");
  const agyAuth = agyInstalled; // agy 使用本机桌面/Google 登录态

  // 3. Grok
  const grokExe = env["GROK_CLI_PATH"]?.trim() || resolveGrokExecutable();
  const grokInstalled = commandExists(grokExe) || commandExists(isWin ? "grok.exe" : "grok");
  const grokHome = resolveGrokHome(grokExe);
  const grokAuth =
    grokInstalled && (Boolean(grokHome && exists(grokHome)) || hasAnySubPath(homes, [".grok"], exists));

  // 4. Codex（仅认 auth.json 或指向官方 api.openai.com 的 OPENAI_API_KEY，避免 DeepSeek/千问 Key 误劫持推荐）
  const codexProbe = resolveSimpleCli(
    env["CODEX_CLI_PATH"],
    isWin ? ["codex.cmd", "codex.exe", "codex"] : ["codex"],
    commandExists,
  );
  const rawOpenAiBase = (env["OPENAI_BASE_URL"] || "").trim();
  const isOfficialOpenAiBase =
    !rawOpenAiBase || /^https?:\/\/api\.openai\.com(?:\/|$)/i.test(rawOpenAiBase);
  const codexAuth =
    codexProbe.found &&
    (hasAnySubPath(homes, [".codex", "auth.json"], exists) ||
      Boolean(
        isOfficialOpenAiBase &&
          env["OPENAI_API_KEY"]?.trim() &&
          !isPlaceholderValue(env["OPENAI_API_KEY"]),
      ));

  // 5. Gemini CLI（仅认 oauth_creds.json 或 GEMINI_API_KEY，避免 Antigravity 创建的空 ~/.gemini 目录误判）
  const geminiProbe = resolveSimpleCli(
    env["GEMINI_CLI_PATH"],
    isWin ? ["gemini.cmd", "gemini.exe", "gemini"] : ["gemini"],
    commandExists,
  );
  const geminiKey = env["GEMINI_API_KEY"]?.trim();
  const geminiAuth =
    geminiProbe.found &&
    (Boolean(geminiKey && !isPlaceholderValue(geminiKey)) ||
      hasAnySubPath(homes, [".gemini", "oauth_creds.json"], exists));

  // 6. OpenCode
  const openCodeProbe = resolveSimpleCli(
    env["OPENCODE_CLI_PATH"],
    isWin ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"],
    commandExists,
  );

  // 7. Hermes
  const hermesProbe = resolveSimpleCli(
    env["HERMES_CLI_PATH"],
    isWin ? ["hermes.exe", "hermes.cmd", "hermes"] : ["hermes"],
    commandExists,
  );
  const hermesAuth = hermesProbe.found && hasAnySubPath(homes, [".hermes"], exists);

  // 8. Cursor Agent
  const cursorProbe = resolveSimpleCli(
    env["CURSOR_CLI_PATH"],
    isWin
      ? ["cursor-agent.cmd", "cursor-agent.exe", "cursor-agent"]
      : ["cursor-agent"],
    commandExists,
  );

  // 9. OpenAI-compatible API
  const openaiKey = env["OPENAI_API_KEY"]?.trim();
  const openaiBase = env["OPENAI_BASE_URL"]?.trim();
  const isLocalOllama = Boolean(
    openaiBase && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(openaiBase),
  );
  const openaiKeyValid = Boolean(openaiKey && !isPlaceholderValue(openaiKey));
  const openaiReady = openaiKeyValid || isLocalOllama;

  // 10. Custom CLI command template
  const customCmd = env["CUSTOM_AGENT_CMD"]?.trim();
  const customReady = Boolean(customCmd);

  const agents: AgentProbeItem[] = [
    {
      id: "claude",
      label: BACKEND_META.claude.label,
      installed: claudeInstalled,
      authReady: claudeAuth.ready,
      ready: claudeInstalled && claudeAuth.ready,
      isCaller: caller.agent === "claude",
      executable: bundledExists ? "内置 @anthropic-ai/claude-agent-sdk" : claudeExe,
      detail: claudeInstalled
        ? `${bundledExists ? "内置 SDK 就绪" : "本机 CLI 就绪"}；${claudeAuth.source}`
        : "未安装内置 SDK（请运行 npm install）",
    },
    {
      id: "antigravity",
      label: BACKEND_META.antigravity.label,
      installed: agyInstalled,
      authReady: agyAuth,
      ready: agyInstalled,
      isCaller: caller.agent === "antigravity",
      executable: agyInstalled ? agyExe : undefined,
      detail: agyInstalled ? "已检测到 agy CLI（复用本机登录态）" : "未安装",
    },
    {
      id: "grok",
      label: BACKEND_META.grok.label,
      installed: grokInstalled,
      authReady: grokAuth,
      ready: grokAuth,
      isCaller: caller.agent === "grok",
      executable: grokInstalled ? grokExe : undefined,
      detail: grokInstalled
        ? grokAuth
          ? "已检测到 grok CLI 与 .grok 登录目录"
          : "已安装 grok，但未找到 .grok 登录目录"
        : "未安装",
    },
    {
      id: "codex",
      label: BACKEND_META.codex.label,
      installed: codexProbe.found,
      authReady: codexAuth,
      ready: codexAuth,
      isCaller: caller.agent === "codex",
      executable: codexProbe.exe,
      detail: codexProbe.found
        ? codexAuth
          ? "已检测到 codex CLI 与登录目录/密钥"
          : "已安装 codex，但未检测到 ~/.codex 登录态"
        : "未安装",
    },
    {
      id: "gemini",
      label: BACKEND_META.gemini.label,
      installed: geminiProbe.found,
      authReady: geminiAuth,
      ready: geminiAuth,
      isCaller: caller.agent === "gemini",
      executable: geminiProbe.exe,
      detail: geminiProbe.found
        ? geminiAuth
          ? "已检测到 gemini CLI 与登录态/GEMINI_API_KEY"
          : "已安装 gemini，但未检测到登录态或 GEMINI_API_KEY"
        : "未安装",
    },
    {
      id: "opencode",
      label: BACKEND_META.opencode.label,
      installed: openCodeProbe.found,
      authReady: openCodeProbe.found,
      ready: openCodeProbe.found,
      isCaller: caller.agent === "opencode",
      executable: openCodeProbe.exe,
      detail: openCodeProbe.found ? "已检测到 opencode CLI" : "未安装",
    },
    {
      id: "hermes",
      label: BACKEND_META.hermes.label,
      installed: hermesProbe.found,
      authReady: hermesAuth,
      ready: hermesAuth,
      isCaller: caller.agent === "hermes",
      executable: hermesProbe.exe,
      detail: hermesProbe.found
        ? hermesAuth
          ? "已检测到 hermes CLI 与 ~/.hermes 配置目录"
          : "已安装 hermes，但未找到 ~/.hermes 目录"
        : "未安装",
    },
    {
      id: "cursor",
      label: BACKEND_META.cursor.label,
      installed: cursorProbe.found,
      authReady: cursorProbe.found,
      ready: cursorProbe.found,
      isCaller: caller.agent === "cursor",
      executable: cursorProbe.exe,
      detail: cursorProbe.found ? "已检测到 cursor-agent CLI" : "未安装",
    },
    {
      id: "openai-api",
      label: BACKEND_META["openai-api"].label,
      installed: true,
      authReady: openaiReady,
      ready: openaiReady,
      isCaller: false,
      detail: isLocalOllama
        ? `已指向本机兼容接口（${openaiBase}）`
        : openaiKeyValid
          ? `已配置 OPENAI_API_KEY（${openaiBase || "https://api.openai.com/v1"}）`
          : openaiKey && isPlaceholderValue(openaiKey)
            ? "OPENAI_API_KEY 仍是示例占位符"
            : "未配置 OPENAI_API_KEY（可选：DeepSeek / 千问 / Kimi / Ollama 等）",
    },
    {
      id: "custom",
      label: BACKEND_META.custom.label,
      installed: customReady,
      authReady: customReady,
      ready: customReady,
      isCaller: false,
      detail: customReady ? "已配置 CUSTOM_AGENT_CMD 自定义命令模板" : "未配置 CUSTOM_AGENT_CMD",
    },
  ];

  // 推荐顺序：1) 当前宿主 AI（若已就绪） 2) 任意已就绪引擎（优先本机 CLI/API） 3) 当前宿主 AI（若已装） 4) claude 内置引擎
  const byId = new Map(agents.map((a) => [a.id, a]));
  if (caller.agent) {
    const item = byId.get(caller.agent);
    if (item?.ready) {
      return {
        callerAgent: caller.agent,
        callerReason: caller.reason,
        recommended: caller.agent,
        recommendedReady: true,
        recommendedReason: `优先复用你当前正在使用的智能体 ${BACKEND_META[caller.agent].shortLabel}（${caller.reason}），无需另装其他 AI`,
        agents,
      };
    }
  }

  const readyOrder: LocalBackend[] = [
    "claude",
    "antigravity",
    "codex",
    "grok",
    "gemini",
    "opencode",
    "hermes",
    "cursor",
    "openai-api",
    "custom",
  ];
  for (const id of readyOrder) {
    const item = byId.get(id);
    if (item?.ready) {
      return {
        callerAgent: caller.agent,
        callerReason: caller.reason,
        recommended: id,
        recommendedReady: true,
        recommendedReason: `检测到本机 ${BACKEND_META[id].shortLabel} 已就绪，可直接复用`,
        agents,
      };
    }
  }

  return {
    callerAgent: caller.agent,
    callerReason: caller.reason,
    recommended: "claude",
    recommendedReady: false,
    recommendedReason:
      "暂未检测到现成密钥或已登录的命令行智能体；推荐在 .env 填入 DeepSeek / Anthropic / OpenAI 兼容 API Key（详见 INSTALL-GUIDE.html）",
    agents,
  };
}
