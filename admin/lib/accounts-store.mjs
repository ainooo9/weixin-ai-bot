/**
 * 附加 Bot 账号（accounts.json）的后台只读/原子移除。
 *
 * accounts.json 是数组：
 *   [{ botToken, accountId, baseUrl, userId, savedAt }]
 *
 * 安全边界：
 *   - 只返回 accountId / userId / savedAt，绝不返回 botToken；
 *   - 备份文件含 token，放在 stateDir/.admin-backups，不放 telemetry；
 *   - 移除时保留其他账号的所有字段与顺序；写前备份、原子写、尽量 0600。
 */
import fs from "node:fs";
import path from "node:path";
import { AdminError, withStateWrite } from "./policy-store.mjs";
import {
  backupFile,
  chmod600,
  readJsonStrict,
  writeJsonAtomic,
} from "./json-file.mjs";

export function accountsPathOf(opts = {}) {
  return opts.accountsPath || path.join(opts.stateDir || "", "accounts.json");
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  return entry;
}

/** 严格读取 accounts.json；文件不存在按单账号模式返回空数组。 */
export function readAccountsStrict(accountsPath) {
  const parsed = readJsonStrict(accountsPath, []);
  if (!Array.isArray(parsed)) {
    throw new AdminError("accounts.json 根节点不是数组，已拒绝写入", 500);
  }
  return parsed;
}

/** 宽容读取：损坏时返回 corrupted=true，不把文件内容带进错误消息。 */
export function readAccountsTolerant(accountsPath) {
  if (!fs.existsSync(accountsPath)) {
    return { accounts: [], corrupted: false, missing: true };
  }
  try {
    return { accounts: readAccountsStrict(accountsPath), corrupted: false, missing: false };
  } catch {
    return { accounts: [], corrupted: true, missing: false };
  }
}

/** 某个微信 ID 拥有的附加账号；不返回 token。 */
export function ownedAccounts(accounts, userId) {
  const list = Array.isArray(accounts) ? accounts : [];
  return list
    .map(normalizeEntry)
    .filter((entry) => entry && entry.userId === userId)
    .map((entry) => ({
      accountId: typeof entry.accountId === "string" ? entry.accountId : "",
      savedAt: typeof entry.savedAt === "string" ? entry.savedAt : null,
    }))
    .filter((entry) => entry.accountId);
}

/** 读取主账号 owner；只返回 userId/accountId，token 不进入返回值。 */
export function readPrimaryOwner(credentialsPath) {
  const parsed = readJsonStrict(credentialsPath, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AdminError("credentials.json 缺失或格式不合法，无法确认主账号", 500);
  }
  if (typeof parsed.userId !== "string" || !parsed.userId) {
    throw new AdminError("credentials.json 缺少主账号 userId，无法确认主账号", 500);
  }
  return {
    userId: parsed.userId,
    accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
  };
}

function syncBufName(accountId) {
  const safe = String(accountId).replace(/[^A-Za-z0-9.@_-]/g, "_");
  return `sync-buf-${safe}.txt`;
}

/**
 * 原子移除某个微信 ID 拥有的全部附加账号。
 * 返回被删的 accountId（不含 token）和备份路径。
 */
export function removeOwnedAccounts(accountsPath, userId, { backupDir, now = new Date() } = {}) {
  return withStateWrite(() => {
    if (!fs.existsSync(accountsPath)) {
      return { removed: [], backupPath: null };
    }
    const accounts = readAccountsStrict(accountsPath);
    const removed = [];
    const kept = [];
    let matched = 0;
    for (const entry of accounts) {
      if (entry && typeof entry === "object" && entry.userId === userId) {
        matched++;
        if (typeof entry.accountId === "string" && entry.accountId) removed.push(entry.accountId);
        continue;
      }
      kept.push(entry);
    }
    if (!matched) return { removed: [], backupPath: null };

    const backupPath = backupDir
      ? backupFile(accountsPath, backupDir, "accounts", now)
      : null;
    if (backupPath) chmod600(backupPath);
    writeJsonAtomic(accountsPath, kept, { mode: 0o600 });
    chmod600(accountsPath);
    return { removed, backupPath };
  });
}

/** 删除被移除账号的 sync-buf 游标；只删 stateDir 下的已知文件名。 */
export function removeSyncBufs(stateDir, accountIds) {
  const removed = [];
  const failed = [];
  for (const accountId of accountIds) {
    const file = path.join(stateDir, syncBufName(accountId));
    try {
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed.push(file);
      }
    } catch (err) {
      failed.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { removed, failed };
}
