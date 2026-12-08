/**
 * Simple file-based persistence for bot credentials and state.
 * 数据目录：环境变量 WEIXIN_CLAUDE_BOT_HOME 优先，默认 ~/.weixin-claude-bot
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadDotEnvOnce } from "./env.js";
import type { LocalBackend } from "./agents/registry.js";

export { ALL_LOCAL_BACKENDS, type LocalBackend } from "./agents/registry.js";

loadDotEnvOnce();

export const STATE_DIR =
  process.env.WEIXIN_CLAUDE_BOT_HOME ||
  path.join(os.homedir(), ".weixin-claude-bot");

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

// --- Credentials ---

export type Credentials = {
  botToken: string;
  accountId: string;
  baseUrl: string;
  userId?: string;
  savedAt: string;
};

function credentialsPath(): string {
  return path.join(STATE_DIR, "credentials.json");
}

export function saveCredentials(creds: Omit<Credentials, "savedAt">): void {
  ensureDir(STATE_DIR);
  const data: Credentials = { ...creds, savedAt: new Date().toISOString() };
  fs.writeFileSync(credentialsPath(), JSON.stringify(data, null, 2));
  fs.chmodSync(credentialsPath(), 0o600);
  console.log(`凭证已保存到 ${credentialsPath()}`);
}

export function loadCredentials(): Credentials | null {
  try {
    const raw = fs.readFileSync(credentialsPath(), "utf-8");
    return JSON.parse(raw) as Credentials;
  } catch {
    return null;
  }
}

// --- Sync buffer (getUpdates cursor) ---

function syncBufPath(): string {
  return path.join(STATE_DIR, "sync-buf.txt");
}

export function loadSyncBuf(): string {
  try {
    return fs.readFileSync(syncBufPath(), "utf-8");
  } catch {
    return "";
  }
}

export function saveSyncBuf(buf: string): void {
  ensureDir(STATE_DIR);
  fs.writeFileSync(syncBufPath(), buf);
}

/**
 * 多账号模式的同步游标：主账号沿用原来的 sync-buf.txt，
 * 附加账号各用一份 sync-buf-<accountId>.txt，互不覆盖。
 */
export function loadSyncBufFor(accountId: string, primary: boolean): string {
  try {
    return fs.readFileSync(syncBufPathFor(accountId, primary), "utf-8");
  } catch {
    return "";
  }
}

export function saveSyncBufFor(accountId: string, primary: boolean, buf: string): void {
  ensureDir(STATE_DIR);
  fs.writeFileSync(syncBufPathFor(accountId, primary), buf);
}

function syncBufPathFor(accountId: string, primary: boolean): string {
  if (primary) return syncBufPath();
  const safe = accountId.replace(/[^A-Za-z0-9.@_-]/g, "_");
  return path.join(STATE_DIR, `sync-buf-${safe}.txt`);
}

// --- 附加机器人账号（多账号模式） ---
//
// 主账号凭证仍在 credentials.json；附加账号存在 accounts.json。
// accounts.json 不存在 = 单账号模式，行为和以前完全一样（回退只需删掉它）。

function extraAccountsPath(): string {
  return path.join(STATE_DIR, "accounts.json");
}

/** 读取附加账号。文件坏了就当没有，不能因为多账号配置把主账号拖垮。 */
export function loadExtraAccounts(): Credentials[] {
  try {
    const raw = fs.readFileSync(extraAccountsPath(), "utf-8");
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (item): item is Credentials =>
        !!item &&
        typeof (item as Credentials).accountId === "string" &&
        typeof (item as Credentials).botToken === "string" &&
        typeof (item as Credentials).baseUrl === "string",
    );
  } catch {
    return [];
  }
}

/**
 * 写入前严格读取：文件不存在才是空列表；存在但坏了必须停下，
 * 否则会把原有账号整份覆盖掉，而微信侧的绑定又无法靠重扫恢复。
 */
function readExtraAccountsForWrite(): Credentials[] {
  const file = extraAccountsPath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `accounts.json 不是合法 JSON，已停止写入，避免覆盖原有账号：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("accounts.json 不是数组，已停止写入，避免覆盖原有账号");
  }

  const list: Credentials[] = [];
  for (const item of parsed) {
    if (
      !item ||
      typeof (item as Credentials).accountId !== "string" ||
      typeof (item as Credentials).botToken !== "string" ||
      typeof (item as Credentials).baseUrl !== "string"
    ) {
      throw new Error("accounts.json 里有格式不完整的账号，已停止写入，避免覆盖原有账号");
    }
    list.push(item as Credentials);
  }
  return list;
}

/** 追加/更新一个附加账号（按 accountId 去重），返回落盘后的条目。 */
export function saveExtraAccount(creds: Omit<Credentials, "savedAt">): Credentials {
  ensureDir(STATE_DIR);
  const list = readExtraAccountsForWrite();
  const entry: Credentials = { ...creds, savedAt: new Date().toISOString() };
  const index = list.findIndex((item) => item.accountId === creds.accountId);
  if (index >= 0) {
    list[index] = entry;
  } else {
    list.push(entry);
  }

  const file = extraAccountsPath();
  const data = JSON.stringify(list, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 可能失败；退回覆盖并清掉临时文件。
    fs.writeFileSync(file, data, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 临时文件清不掉也不影响主流程 */
    }
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上 chmod 只是尽力而为 */
  }
  return entry;
}

// --- Context tokens (per-user) ---

function contextTokensPath(): string {
  return path.join(STATE_DIR, "context-tokens.json");
}

let tokenCache: Record<string, string> = {};

export function loadContextTokens(): void {
  try {
    const raw = fs.readFileSync(contextTokensPath(), "utf-8");
    tokenCache = JSON.parse(raw) as Record<string, string>;
  } catch {
    tokenCache = {};
  }
}

export function getContextToken(userId: string): string | undefined {
  return tokenCache[userId];
}

export function setContextToken(userId: string, token: string): void {
  tokenCache[userId] = token;
  ensureDir(STATE_DIR);
  // 独立脚本可能没有调用 loadContextTokens；写之前先合并磁盘上的其他用户，
  // 避免把这一个 token 当成全量，覆盖掉其他人的会话令牌。
  try {
    const raw = fs.readFileSync(contextTokensPath(), "utf-8");
    const onDisk = JSON.parse(raw) as Record<string, string>;
    tokenCache = { ...onDisk, ...tokenCache };
  } catch {
    /* 文件不存在或损坏时，只写当前缓存 */
  }
  fs.writeFileSync(contextTokensPath(), JSON.stringify(tokenCache));
}

// --- Bot config ---

/**
 * Permission modes for Claude Code:
 * - "auto"              — Background classifier checks each action (recommended for Bot)
 * - "bypassPermissions" — No checks at all (only for isolated environments)
 * - "acceptEdits"       — Auto-approve file edits, prompt for commands
 * - "plan"              — Read-only, no edits
 * - "default"           — Prompt for everything (not suitable for Bot)
 * - "dontAsk"           — Only pre-approved tools allowed
 *
 * Note: "auto" requires Team plan + Sonnet 4.6 or Opus 4.6
 */
export type PermissionMode = "auto" | "bypassPermissions" | "acceptEdits" | "plan" | "default" | "dontAsk";

/** 执行引擎类型统一由 src/agents/registry.ts 导出（含 claude / antigravity / grok / codex / gemini / opencode / hermes / cursor / openai-api / custom）。 */

/**
 * 单个用户的权限档位。没写到的字段走 defaultPolicy。
 */
export type UserPolicy = {
  /** trusted = 直连本机（整台电脑）；sandbox = 进容器 */
  tier?: "trusted" | "sandbox";
  /** gateway = 只能访问模型网关（默认）；open = 可以上网 */
  network?: "gateway" | "open";
  /** 每日对话次数上限；0 或省略 = 不限 */
  dailyReplies?: number;
  /** 每日 token 上限；0 或省略 = 不限 */
  dailyTokens?: number;
  /** 该用户单独使用的模型；省略 = defaultPolicy.model 或各路径默认 */
  model?: string;
  /** Grok 推理档位，例如 xhigh。只在 backend=grok 时使用。 */
  reasoningEffort?: string;
  /** 该用户使用的执行引擎；省略 = 沙箱走 Docker，直连跟随 config.localBackend */
  backend?: LocalBackend;
  /**
   * 是否允许使用抖音评论抓取（可选插件，需配置 MONID_BIN，普通用户每天最多 3 次）。
   * 省略或 true = 开放；false = 关闭。只影响这一条固定路由，不影响其他能力。
   */
  douyinComments?: boolean;
};

/**
 * 受控聊天查询：直连账号默认开放，直接读本机微信库。
 * 不开放给普通用户，也不经过沙箱。
 */
export type ChatQueryConfig = {
  enabled?: boolean;
  /**
   * 兼容字段：历史上用来限制可查询的账号。
   * 现在直连账号默认可用，这个列表不再作为访问条件。
   */
  users?: string[];
  defaultLimit?: number;
  maxLimit?: number;
};

export type BotConfig = {
  /** Claude model to use (e.g. "claude-sonnet-4-6", "claude-opus-4-6") */
  model?: string;
  /** 本机直连默认执行引擎："claude"（默认）或 "antigravity"（走本机 Antigravity / Google 账号） */
  localBackend?: LocalBackend;
  /** 本机直连走 Antigravity 时的默认模型（例如 "gemini-4-neon-high"） */
  antigravityModel?: string;
  /** backend=grok 且用户没有单独指定模型时使用 */
  grokModel?: string;
  /** backend=grok 且用户没有单独指定推理档位时使用 */
  grokReasoningEffort?: string;
  /** Max agentic turns per message */
  maxTurns?: number;
  /** System prompt prepended to every conversation */
  systemPrompt?: string;
  /** Working directory for Claude Code */
  cwd?: string;
  /** Permission mode for Claude Code tool execution */
  permissionMode?: PermissionMode;
  /** Enable multi-turn conversation (resume previous session per user) */
  multiTurn?: boolean;
  /**
   * 白名单：只有这些微信 from_user_id 能用。
   * 空数组 = 不限制（危险，等于谁加都能用）。
   */
  allowedUsers?: string[];
  /**
   * 信任名单：这些账号不走容器，直连本机，有整台电脑的读写权限。
   * 名单之外的账号一律进容器，只能看到自己的目录。
   * 只放你自己的账号；微信号被盗 = 电脑被控制。
   */
  trustedUsers?: string[];
  /**
   * 是否把消息交给 Docker 沙箱执行。
   * true  = 容器里干活，碰不到宿主机文件（对外接客必须开）
   * false = 直接调用本机 Claude Code，拥有整台电脑的读写权限
   */
  sandboxMode?: boolean;
  /** 每个用户的权限档位，键是微信 from_user_id */
  userPolicies?: Record<string, UserPolicy>;
  /** 没在 userPolicies 里单独写的人，默认套用这一档 */
  defaultPolicy?: UserPolicy;
  /** 受控聊天查询：直连账号默认开放，普通/沙箱用户不开放 */
  chatQuery?: ChatQueryConfig;
  /**
   * 身份别名：把某个微信号映射到另一个微信号，共用同一份
   * 会话记忆、沙箱目录和配额。用于"两个微信入口、同一个 Claude"。
   * 键是 from_user_id，值是主身份 from_user_id。
   */
  identityAliases?: Record<string, string>;
};

const DEFAULT_CONFIG: Required<BotConfig> = {
  model: "claude-sonnet-4-6",
  localBackend: "claude",
  antigravityModel: "gemini-4-neon-medium",
  grokModel: "grok-4.7-build-fast",
  grokReasoningEffort: "medium",
  maxTurns: 50,
  systemPrompt: "",
  cwd: process.cwd(),
  permissionMode: "acceptEdits",
  multiTurn: true,
  allowedUsers: [],
  trustedUsers: [],
  sandboxMode: true,
  userPolicies: {},
  defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
  chatQuery: {
    enabled: false,
    users: [],
    defaultLimit: 20,
    maxLimit: 50,
  },
  identityAliases: {},
};

function configPath(): string {
  return path.join(STATE_DIR, "config.json");
}

/** 上一次成功加载的配置。配置写坏的瞬间不能让 Bot 退回「空白名单 + 本机直连」。 */
let lastGoodConfig: Required<BotConfig> | null = null;

export function loadConfig(): Required<BotConfig> {
  try {
    const raw = fs.readFileSync(configPath(), "utf-8");
    const saved = JSON.parse(raw) as BotConfig;
    const merged = { ...DEFAULT_CONFIG, ...saved };
    // 多用户边界失败关闭：sandboxMode 缺失或不是布尔值时按开启处理。
    if (typeof merged.sandboxMode !== "boolean") merged.sandboxMode = true;
    lastGoodConfig = merged;
    return merged;
  } catch (err) {
    console.error(
      "[config] 读取配置失败，沿用上一次成功配置:",
      err instanceof Error ? err.message : err,
    );
    if (lastGoodConfig) return lastGoodConfig;
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: BotConfig, opts?: { silent?: boolean }): void {
  ensureDir(STATE_DIR);
  const existing = loadConfig();
  const merged = { ...existing, ...config };
  const file = configPath();
  const data = JSON.stringify(merged, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, "utf-8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, data, "utf-8");
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
  if (!opts?.silent) {
    console.log(`配置已保存到 ${file}`);
  }
}

/** 配置文件的 mtime（毫秒）。0 表示文件不存在或不可读。 */
export function getConfigMtime(): number {
  try {
    return fs.statSync(configPath()).mtimeMs;
  } catch {
    return 0;
  }
}

// --- Session IDs (per-user, for multi-turn conversations) ---

function sessionIdsPath(): string {
  return path.join(STATE_DIR, "session-ids.json");
}

let sessionCache: Record<string, string> = {};

export function loadSessionIds(): void {
  try {
    const raw = fs.readFileSync(sessionIdsPath(), "utf-8");
    sessionCache = JSON.parse(raw) as Record<string, string>;
  } catch {
    sessionCache = {};
  }
}

function sessionKey(userId: string, backend: LocalBackend = "claude"): string {
  return backend === "claude" ? userId : `${userId}::${backend}`;
}

export function getSessionId(userId: string, backend: LocalBackend = "claude"): string | undefined {
  return sessionCache[sessionKey(userId, backend)];
}

export function setSessionId(
  userId: string,
  sessionId: string,
  backend: LocalBackend = "claude",
): void {
  sessionCache[sessionKey(userId, backend)] = sessionId;
  ensureDir(STATE_DIR);
  fs.writeFileSync(sessionIdsPath(), JSON.stringify(sessionCache));
}

export function clearSessionId(userId: string): void {
  delete sessionCache[userId];
  const prefix = `${userId}::`;
  for (const key of Object.keys(sessionCache)) {
    if (key.startsWith(prefix)) delete sessionCache[key];
  }
  ensureDir(STATE_DIR);
  fs.writeFileSync(sessionIdsPath(), JSON.stringify(sessionCache));
}
