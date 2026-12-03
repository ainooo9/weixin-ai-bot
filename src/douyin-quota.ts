/**
 * 抖音评论抓取的每日次数限制。
 *
 * 按北京时间分天，计数写在状态目录的 douyin-usage.json；
 * Bot 重启不清零，跨天自动丢弃旧日期。只给非 trusted 用户计数，
 * 本机直连账号（管理员自己）不受次数限制，方便测试。
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./store.js";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const USAGE_FILE = "douyin-usage.json";

type UsageFile = Record<string, Record<string, number>>;

export type DouyinQuotaResult = {
  allowed: boolean;
  used: number;
  limit: number;
};

/** 北京时间日期，YYYY-MM-DD。 */
export function beijingDayKey(now: number = Date.now()): string {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function usagePath(dir: string): string {
  return path.join(dir, USAGE_FILE);
}

function readUsage(dir: string): UsageFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(usagePath(dir), "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as UsageFile;
  } catch {
    return {};
  }
}

function writeUsage(usage: UsageFile, dir: string): void {
  const file = usagePath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(usage, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * 尝试占用一次当天额度。allowed=false 时不写盘。
 * 计数写入失败只记日志、不阻断请求：额度文件坏掉不能让整个功能不可用。
 * opts 只用于测试（指定目录和当前时间），正常调用不用传。
 */
export function consumeDouyinQuota(
  userId: string,
  limit: number,
  opts: { dir?: string; now?: number } = {},
): DouyinQuotaResult {
  if (!Number.isFinite(limit) || limit <= 0) {
    return { allowed: true, used: 0, limit: Math.max(0, limit) };
  }

  const dir = opts.dir ?? STATE_DIR;
  const today = beijingDayKey(opts.now);
  const usage = readUsage(dir);
  // 只保留当天，避免文件越积越大。
  for (const day of Object.keys(usage)) {
    if (day !== today) delete usage[day];
  }

  const todayUsage = usage[today] ?? {};
  const used = Number.isInteger(todayUsage[userId]) ? todayUsage[userId] : 0;
  if (used >= limit) {
    return { allowed: false, used, limit };
  }

  const next = used + 1;
  todayUsage[userId] = next;
  usage[today] = todayUsage;
  try {
    writeUsage(usage, dir);
  } catch (err) {
    console.error(
      "[douyin] 每日次数写入失败，本次仍放行:",
      err instanceof Error ? err.message : err,
    );
  }
  return { allowed: true, used: next, limit };
}
