/**
 * 配额与用量账本。
 *
 * 两层：
 *   软配额 —— 每个用户每天最多多少次对话、多少 token，超了就友好拒答
 *   余额兜底（可选）—— 若配置了 SANDBOX_BALANCE_URL，读取模型余额，低于阈值时全员暂停
 *
 * 账本文件：usage/<用户ID>.json（宿主上，用户看不到也改不了）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE_DIR = path.join(HERE, "usage");
const BALANCE_URL = (process.env.SANDBOX_BALANCE_URL || "").trim();

function today() {
  // sv-SE 的日期格式正好是 YYYY-MM-DD，且按本地时区
  return new Date().toLocaleDateString("sv-SE");
}

function usagePath(userId) {
  return path.join(USAGE_DIR, `${userId}.json`);
}

function emptyRecord() {
  return { date: today(), replies: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
}

export function readUsage(userId) {
  try {
    const rec = JSON.parse(fs.readFileSync(usagePath(userId), "utf8"));
    if (rec.date !== today()) return emptyRecord();
    return { ...emptyRecord(), ...rec };
  } catch {
    return emptyRecord();
  }
}

export function recordUsage(userId, usage, cost) {
  const rec = readUsage(userId);
  rec.replies += 1;
  rec.inputTokens += Number(usage?.input_tokens || 0);
  rec.outputTokens += Number(usage?.output_tokens || 0);
  rec.cost += Number(cost || 0);
  fs.mkdirSync(USAGE_DIR, { recursive: true });
  fs.writeFileSync(usagePath(userId), JSON.stringify(rec, null, 2));
  return rec;
}

/** 检查这个人今天还有没有额度 */
export function checkQuota(userId, limits = {}) {
  const rec = readUsage(userId);
  const dailyReplies = Number(limits.dailyReplies || 0);
  const dailyTokens = Number(limits.dailyTokens || 0);
  const tokens = rec.inputTokens + rec.outputTokens;

  if (dailyReplies > 0 && rec.replies >= dailyReplies) {
    return {
      allowed: false,
      reason: `💰 今日对话次数已用完（${rec.replies}/${dailyReplies}），明天零点自动重置。`,
    };
  }
  if (dailyTokens > 0 && tokens >= dailyTokens) {
    return {
      allowed: false,
      reason: `💰 今日 token 额度已用完（${tokens}/${dailyTokens}），明天零点自动重置。`,
    };
  }
  return { allowed: true, used: rec };
}

/** 可选：读取外部模型网关余额，做全员兜底；未配置 SANDBOX_BALANCE_URL 时直接放行 */
export async function checkBalance(minBalance = 0) {
  const endpoint =
    BALANCE_URL ||
    (process.env.MAGPIE_PORT ? `http://127.0.0.1:${process.env.MAGPIE_PORT}/v1/magpie/quotas` : "");
  if (!endpoint) {
    return { ok: true, balance: null };
  }
  try {
    const res = await fetch(endpoint, {
      headers: { "x-api-key": process.env.ANTHROPIC_AUTH_TOKEN || "" },
      signal: AbortSignal.timeout(4000),
    });
    const data = await res.json();
    const balances = (data.data || [])
      .map((q) => Number(String(q.balance ?? "").replace(/[^\d.]/g, "")))
      .filter((n) => Number.isFinite(n));

    if (!balances.length) return { ok: true, balance: null };
    const lowest = Math.min(...balances);
    return { ok: lowest >= Number(minBalance || 0), balance: lowest };
  } catch (err) {
    // 查不到余额不阻断服务，只记录
    return { ok: true, balance: null, error: err instanceof Error ? err.message : String(err) };
  }
}
