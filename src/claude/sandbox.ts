/**
 * 沙箱模式：把消息交给 Docker 容器里的 Claude Code 执行。
 *
 * 和 handler.ts 的区别：
 *   handler.ts —— 调用本机 claude.exe，能读你整台电脑（bypassPermissions）
 *   sandbox.ts —— 只在该用户的 users/<id> 目录里干活，碰不到宿主机任何文件
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STATE_DIR, type UserPolicy } from "../store.js";
import { CONCEAL_PROMPT } from "./concealment.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SANDBOX_DIR = path.resolve(HERE, "..", "..", "sandbox");
const SANDBOX_DIR = process.env.SANDBOX_DIR || DEFAULT_SANDBOX_DIR;

const LAUNCHER_PATH =
  process.env.SANDBOX_LAUNCHER || path.join(SANDBOX_DIR, "launcher.mjs");

const QUOTA_PATH =
  process.env.SANDBOX_QUOTA || path.join(path.dirname(LAUNCHER_PATH), "quota.mjs");

const MAP_PATH =
  process.env.SANDBOX_USER_MAP || path.join(STATE_DIR, "user-map.json");

export type SandboxStatus = "ok" | "quota_denied" | "balance_denied" | "error";

export type SandboxResult = {
  text: string;
  durationMs: number;
  exitCode: number;
  stderr: string;
  sessionId?: string;
  costUsd?: number;
  /** 容器返回的 usage（snake_case 或 camelCase，由 telemetry 归一化） */
  usage?: unknown;
  /** recordUsage 返回的今日累计 */
  used?: unknown;
  /** 结构化结果：配额/余额拒绝不再靠文本猜 */
  status?: SandboxStatus;
  /** 拒绝原因或失败原因（给后台展示，截断后使用） */
  reason?: string;
  /** 沙箱实际使用的模型（sandbox.config.json） */
  model?: string;
};

export type WarmupResult = {
  ok: boolean;
  docker?: boolean;
  gateway?: boolean;
  waitedMs?: number;
  reason?: string;
};

type LauncherModule = {
  askSandbox: (
    userId: string,
    prompt: string,
    opts?: {
      reset?: boolean;
      timeoutSec?: number;
      network?: string;
      limits?: { dailyReplies?: number; dailyTokens?: number };
      /** 该用户单独使用的模型；由 launcher 校验并覆盖 sandbox.config.json */
      model?: string;
      /** 追加到容器内 Claude Code 的系统提示（模型隐私） */
      appendSystemPrompt?: string;
    },
  ) => Promise<SandboxResult>;
  resetSandbox: (userId: string) => void;
  /** 启动预热：等 Docker 就绪并提前拉起模型网关；旧版 launcher 没有这个导出 */
  warmupSandbox?: (opts?: { waitMs?: number }) => Promise<WarmupResult>;
};

let cached: LauncherModule | null = null;

async function launcher(): Promise<LauncherModule> {
  if (cached) return cached;
  if (!fs.existsSync(LAUNCHER_PATH)) {
    throw new Error(`找不到沙箱启动器：${LAUNCHER_PATH}`);
  }
  cached = (await import(pathToFileURL(LAUNCHER_PATH).href)) as LauncherModule;
  return cached;
}

/**
 * 微信的 from_user_id 里带 @ 和点号，不能直接当目录名。
 * 用 sha1 取前 16 位，得到稳定、安全、不含特殊字符的 ID。
 */
export function sandboxUserId(wxid: string): string {
  const hash = crypto.createHash("sha1").update(wxid).digest("hex").slice(0, 16);
  const id = `wx_${hash}`;
  rememberMapping(wxid, id);
  return id;
}

/** 记录「微信 ID → 沙箱目录」的对照，方便管理员查是谁 */
function rememberMapping(wxid: string, id: string): void {
  try {
    let map: Record<string, string> = {};
    if (fs.existsSync(MAP_PATH)) {
      map = JSON.parse(fs.readFileSync(MAP_PATH, "utf-8")) as Record<string, string>;
    }
    if (map[wxid] === id) return;
    map[wxid] = id;
    fs.mkdirSync(path.dirname(MAP_PATH), { recursive: true });
    fs.writeFileSync(MAP_PATH, JSON.stringify(map, null, 2));
  } catch (err) {
    console.error("[sandbox] 写入用户映射失败:", err);
  }
}

/** 在沙箱里执行一条消息；policy 决定网络档位和每日配额 */
export async function askInSandbox(
  wxid: string,
  prompt: string,
  policy?: UserPolicy,
): Promise<SandboxResult> {
  const mod = await launcher();
  return await mod.askSandbox(sandboxUserId(wxid), prompt, {
    network: policy?.network,
    limits: {
      dailyReplies: policy?.dailyReplies,
      dailyTokens: policy?.dailyTokens,
    },
    model: policy?.model,
    appendSystemPrompt: CONCEAL_PROMPT,
  });
}

/** 清掉这个用户的对话记忆（用户发「新对话」时调用） */
export async function resetSandboxFor(wxid: string): Promise<void> {
  const mod = await launcher();
  mod.resetSandbox(sandboxUserId(wxid));
}

type QuotaModule = {
  checkQuota: (
    userId: string,
    limits?: { dailyReplies?: number; dailyTokens?: number },
  ) => { allowed: boolean; reason?: string; used?: unknown };
  recordUsage: (
    userId: string,
    usage?: { input_tokens?: number; output_tokens?: number },
    cost?: number,
  ) => unknown;
};

let cachedQuota: QuotaModule | null = null;

async function quotaModule(): Promise<QuotaModule | null> {
  if (cachedQuota) return cachedQuota;
  if (!fs.existsSync(QUOTA_PATH)) return null;
  cachedQuota = (await import(pathToFileURL(QUOTA_PATH).href)) as QuotaModule;
  return cachedQuota;
}

/** 供非 Docker 沙箱路径（如 Antigravity 沙箱）复用统一的每日配额检查。 */
export async function checkSandboxQuota(
  wxid: string,
  policy?: UserPolicy,
): Promise<{ allowed: boolean; reason?: string }> {
  const mod = await quotaModule();
  if (!mod) return { allowed: true };
  return mod.checkQuota(sandboxUserId(wxid), {
    dailyReplies: policy?.dailyReplies,
    dailyTokens: policy?.dailyTokens,
  });
}

/** 供非 Docker 沙箱路径回写每日用量账本，后台可正常看到配额统计。 */
export async function recordSandboxUsage(
  wxid: string,
  usage?: { input?: number; output?: number },
): Promise<void> {
  const mod = await quotaModule();
  if (!mod) return;
  mod.recordUsage(
    sandboxUserId(wxid),
    {
      input_tokens: usage?.input ?? 0,
      output_tokens: usage?.output ?? 0,
    },
    0,
  );
}

const NON_DOCKER_BACKENDS = new Set([
  "antigravity",
  "grok",
  "codex",
  "gemini",
  "opencode",
  "hermes",
  "cursor",
  "openai-api",
  "custom",
]);

/** 判断某条策略是否真正依赖 Docker 沙箱（显式指定非 Docker 引擎时不需要拉起 Docker）。 */
function policyUsesDockerSandbox(
  userId: string,
  config: {
    trustedUsers?: string[];
    defaultPolicy?: UserPolicy;
    userPolicies?: Record<string, UserPolicy>;
  },
): boolean {
  if ((config.trustedUsers ?? []).includes(userId)) return false;
  const merged: UserPolicy = {
    ...(config.defaultPolicy ?? {}),
    ...(config.userPolicies?.[userId] ?? {}),
  };
  if (merged.tier === "trusted") return false;
  const backend = typeof merged.backend === "string" ? merged.backend.trim() : "";
  if (backend && NON_DOCKER_BACKENDS.has(backend)) return false;
  return true;
}

/**
 * 启动时是否需要预热 Docker 沙箱：
 * - sandboxMode 关闭或显式设置 SKIP_DOCKER_WARMUP=1/true 时直接跳过；
 * - 白名单内没有任何用户实际走 Docker（全部为管理员或已指定纯 API / 本机 CLI 引擎）时也跳过，
 *   避免无谓拉起 Docker Desktop 或卡等 2 分钟。
 */
export function shouldWarmupDockerSandbox(
  config: {
    sandboxMode?: boolean;
    allowedUsers?: string[];
    trustedUsers?: string[];
    defaultPolicy?: UserPolicy;
    userPolicies?: Record<string, UserPolicy>;
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (config.sandboxMode !== true) return false;
  const skip = (env.SKIP_DOCKER_WARMUP || "").trim().toLowerCase();
  if (skip === "1" || skip === "true") return false;

  const allowed = config.allowedUsers ?? [];
  if (allowed.length > 0) {
    return allowed.some((uid) => policyUsesDockerSandbox(uid, config));
  }
  const defaultBackend =
    typeof config.defaultPolicy?.backend === "string"
      ? config.defaultPolicy.backend.trim()
      : "";
  if (defaultBackend && NON_DOCKER_BACKENDS.has(defaultBackend)) return false;
  return config.defaultPolicy?.tier !== "trusted";
}

/**
 * 启动预热：等 Docker 就绪，并提前拉起模型网关。
 * 设置 SKIP_DOCKER_WARMUP=1/true 时直接跳过（免 Docker 启动，不拉起 Docker Desktop）；
 * 旧版 launcher 没有 warmupSandbox 时直接跳过，不影响启动。
 */
export async function warmupSandbox(opts?: {
  waitMs?: number;
}): Promise<WarmupResult> {
  const skip = (process.env.SKIP_DOCKER_WARMUP || "").trim().toLowerCase();
  if (skip === "1" || skip === "true") {
    return {
      ok: false,
      docker: false,
      gateway: false,
      waitedMs: 0,
      reason: "已设置 SKIP_DOCKER_WARMUP，跳过 Docker 预热",
    };
  }
  const mod = await launcher();
  if (typeof mod.warmupSandbox !== "function") {
    return { ok: true, reason: "旧版启动器，跳过预热" };
  }
  return await mod.warmupSandbox(opts);
}
