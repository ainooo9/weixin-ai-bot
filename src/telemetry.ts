/**
 * 请求级遥测：事件账本、token 归一化、失败分类、心跳。
 *
 * 只记录计数与元数据，不记录聊天正文、命令参数或凭证。
 * 所有写入都吞掉异常 —— 遥测坏了不能影响 Bot 回消息。
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./store.js";

export type FailureKind =
  | "timeout"
  | "quota"
  | "balance"
  | "auth"
  | "missing"
  | "sandbox"
  | "network"
  | "empty"
  | "delivery"
  | "unknown";

export type TokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type TelemetryEvent = {
  type: string;
  userId?: string;
  sandboxId?: string;
  tier?: string;
  network?: string;
  effectiveMode?: "sandbox" | "local";
  model?: string;
  source?: "sandbox" | "local";
  durationMs?: number;
  queueWaitMs?: number;
  tokens?: TokenUsage;
  costUsd?: number | null;
  toolCalls?: Record<string, number>;
  toolsTotal?: number;
  responseChars?: number;
  messageChars?: number;
  hasVoice?: boolean;
  failure?: FailureKind | null;
  reason?: string;
  errorName?: string;
  changedKeys?: string[];
  offlineSec?: number;
  pid?: number;
  sandboxMode?: boolean;
  [key: string]: unknown;
};

const TELEMETRY_DIR = path.join(STATE_DIR, "telemetry");

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地日期键，YYYY-MM-DD。事件文件按它切分。 */
export function localDayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function getTelemetryDir(dir?: string): string {
  return dir || TELEMETRY_DIR;
}

/** 追加一条事件。dir/now 只给测试用。 */
export function recordEvent(
  event: TelemetryEvent,
  opts: { dir?: string; now?: Date } = {},
): void {
  try {
    const now = opts.now ?? new Date();
    const day = localDayKey(now);
    const payload = {
      v: 1,
      ts: now.toISOString(),
      day,
      hour: now.getHours(),
      dow: now.getDay(),
      ...event,
    };
    const dir = getTelemetryDir(opts.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, `events-${day}.jsonl`),
      JSON.stringify(payload) + "\n",
      "utf8",
    );
  } catch (err) {
    console.error(
      "[telemetry] 事件写入失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** 原子写心跳；后台用文件年龄 + PID 判断在线。 */
export function writeHeartbeat(
  data: Record<string, unknown>,
  opts: { dir?: string } = {},
): void {
  try {
    const dir = getTelemetryDir(opts.dir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "heartbeat.json");
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(
      "[telemetry] 心跳写入失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** 兼容 SDK（snake_case）和 sandbox JSON（camelCase）两种 usage。 */
export function normalizeUsage(raw: unknown): TokenUsage {
  const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    input: num(u.input_tokens ?? u.inputTokens),
    output: num(u.output_tokens ?? u.outputTokens),
    cacheRead: num(u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? u.cache_read_tokens),
    cacheWrite: num(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens),
  };
}

/**
 * 成本优先用 total_cost_usd；为 0/缺失时汇总 modelUsage.*.costUSD。
 * 都没有返回 null，UI 显示「—」，不伪造 0。
 */
export function normalizeCost(rawCost: unknown, modelCosts?: unknown): number | null {
  const direct = Number(rawCost);
  if (Number.isFinite(direct) && direct > 0) return direct;

  if (modelCosts && typeof modelCosts === "object") {
    let sum = 0;
    for (const value of Object.values(modelCosts as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      const c = Number(item.costUSD ?? item.cost_usd);
      if (Number.isFinite(c) && c > 0) sum += c;
    }
    if (sum > 0) return sum;
  }
  return null;
}

/**
 * 失败分类。顺序与原来的 describeFailure 一致，额外识别沙箱返回的中文文案。
 * quota/balance 的精确区分靠 launcher 的结构化 status，不靠这里。
 */
export function classifyFailure(err: unknown): FailureKind {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const low = msg.toLowerCase();

  if (/超时|timeout|timed out|aborted/i.test(msg)) return "timeout";
  if (
    /余额不足|余额用尽|消费上限|超额|insufficient balance|insufficient credits|available credits|out of credits|credit balance|spending limit|payment required|status 402|\b402\b|quota|429|rate limit|too many requests|billing|已用完|额度/i.test(
      low,
    )
  ) {
    return "quota";
  }
  if (
    /401|403|unauthorized|invalid api key|invalid x-api-key|missing api key|not logged in|please run \/login|authentication|permission[- ]denied|授权失败/i.test(
      low,
    )
  ) {
    return "auth";
  }
  if (/enoent|找不到沙箱启动器|not found|程序缺失/i.test(low)) return "missing";
  if (/docker|cannot connect to the docker daemon|container|沙箱故障|沙箱执行失败/i.test(low)) {
    return "sandbox";
  }
  if (/econnrefused|enotfound|econnreset|socket hang up|fetch failed|getaddrinfo|network|连接断开/i.test(low)) {
    return "network";
  }
  return "unknown";
}

/** 工具调用总次数。 */
export function countTools(toolCalls: Record<string, number> | undefined): number {
  if (!toolCalls) return 0;
  let total = 0;
  for (const n of Object.values(toolCalls)) total += Number(n) || 0;
  return total;
}
