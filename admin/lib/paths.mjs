/**
 * 后台各模块共用的路径与日期工具。
 *
 * 环境变量与 Bot 的 src/store.ts 保持一致，保证后台读的是同一个状态目录：
 *   WEIXIN_CLAUDE_BOT_HOME   Bot 状态目录（config.json / telemetry / usage 映射）
 *   SANDBOX_DIR              沙箱目录（quota.mjs / usage/）
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnvOnce } from "../../scripts/load-dotenv.mjs";

loadDotEnvOnce();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

export const STATE_DIR =
  process.env.WEIXIN_CLAUDE_BOT_HOME ||
  path.join(os.homedir(), ".weixin-claude-bot");

export const SANDBOX_DIR =
  process.env.SANDBOX_DIR ||
  path.join(REPO_ROOT, "sandbox");

export const TELEMETRY_DIR = path.join(STATE_DIR, "telemetry");
export const CONFIG_PATH = path.join(STATE_DIR, "config.json");
export const USER_MAP_PATH = path.join(STATE_DIR, "user-map.json");
export const REJECTED_LOG_PATH = path.join(STATE_DIR, "rejected-users.log");
export const HEARTBEAT_PATH = path.join(TELEMETRY_DIR, "heartbeat.json");

export const EVENT_FILE_RE = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;
export const AUDIT_FILE_RE = /^admin-audit-(\d{4}-\d{2})\.jsonl$/;

export const VALID_RANGES = new Set(["today", "7d", "30d"]);

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** 本地日期键 YYYY-MM-DD，与 Bot 写事件时的 day 字段同一算法。 */
export function localDayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 本地月份键 YYYY-MM，审计文件按它切分。 */
export function localMonthKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** range → 天数（today=1, 7d=7, 30d=30）。非法值按 today 处理。 */
export function rangeDays(range) {
  if (range === "30d") return 30;
  if (range === "7d") return 7;
  return 1;
}

/** range → 升序的本地日期键数组（含今天）。 */
export function dayKeysForRange(range, now = new Date()) {
  const days = rangeDays(range);
  const keys = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    keys.push(localDayKey(d));
  }
  return keys;
}

/** 规范化 range 参数，非法值回落到 today。 */
export function normalizeRange(value) {
  return VALID_RANGES.has(value) ? value : "today";
}
