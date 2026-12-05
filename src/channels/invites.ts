/**
 * 多平台统一一次性邀请码管理（存放在 ~/.weixin-claude-bot/invites.json）。
 *
 * 安全保证：
 *   - 通过邀请码自助加入的外部顾客，一律只写入 config.json 的 allowedUsers（绝不写入 trustedUsers）；
 *   - 默认走 sandbox 档位（开启 sandboxMode 时进 Docker 强隔离容器）；
 *   - 默认单次有效（maxUses=1）且 24 小时后自动过期，支持随时撤销。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, saveConfig, STATE_DIR } from "../store.js";

export type ChannelPlatform = "wechat" | "telegram" | "feishu" | "qq";

export type InviteRedemption = {
  platform: ChannelPlatform;
  externalUserId: string;
  canonicalUserId: string;
  redeemedAt: string;
  displayHint?: string;
};

export type InviteRecord = {
  code: string;
  remark?: string;
  createdAt: string;
  expiresAt: string;
  createdBy: string;
  maxUses: number;
  uses: number;
  revoked?: boolean;
  redemptions: InviteRedemption[];
};

type InviteStoreFile = {
  version: 1;
  invites: InviteRecord[];
};

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 去掉易混淆 0/O/1/I

export function invitesPath(stateDir: string = STATE_DIR): string {
  return path.join(stateDir, "invites.json");
}

export function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

/** 从用户消息中提取邀请码，支持 `/start INV-XXXX`、`/bind INV-XXXX`、`邀请码 INV-XXXX`、`绑定: INV-XXXX` 或直接发 `INV-XXXXXXXX`。 */
export function extractInviteCodeFromText(text: string): string | null {
  const cleaned = text.trim();
  if (!cleaned) return null;

  const cmdMatch = /^(?:\/(?:start|bind)|邀请码|绑定)\s*[:：]?\s*([A-Za-z0-9_-]{6,32})\b/i.exec(
    cleaned,
  );
  if (cmdMatch) {
    const candidate = normalizeInviteCode(cmdMatch[1]);
    if (candidate.startsWith("INV-")) return candidate;
  }

  const bareMatch = /^(INV-[23456789A-HJ-NP-Z]{6,16})$/i.exec(cleaned);
  if (bareMatch) return normalizeInviteCode(bareMatch[1]);

  return null;
}

export function generateInviteCode(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let body = "";
  for (let i = 0; i < length; i++) {
    body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `INV-${body}`;
}

export function formatCanonicalChannelUserId(
  platform: ChannelPlatform,
  externalUserId: string,
): string {
  const clean = externalUserId.trim();
  if (platform === "wechat") return clean;
  const prefix = platform === "telegram" ? "tg" : platform === "feishu" ? "fs" : "qq";
  return clean.startsWith(`${prefix}:`) ? clean : `${prefix}:${clean}`;
}

function readStore(stateDir: string = STATE_DIR): InviteStoreFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(invitesPath(stateDir), "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as InviteStoreFile).invites)
    ) {
      return { version: 1, invites: (parsed as InviteStoreFile).invites };
    }
  } catch {
    /* 首次使用或文件缺失 */
  }
  return { version: 1, invites: [] };
}

function writeStoreAtomic(store: InviteStoreFile, stateDir: string = STATE_DIR): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = invitesPath(stateDir);
  const data = JSON.stringify(store, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, data, { encoding: "utf8", mode: 0o600 });
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* ignore on Windows */
  }
}

export function createInvite(opts: {
  remark?: string;
  ttlHours?: number;
  maxUses?: number;
  createdBy?: string;
  stateDir?: string;
  now?: Date;
} = {}): InviteRecord {
  const stateDir = opts.stateDir ?? STATE_DIR;
  const now = opts.now ?? new Date();
  const ttlHours = Math.max(1, Math.min(Number(opts.ttlHours ?? 24) || 24, 24 * 30));
  const maxUses = Math.max(1, Math.min(Math.floor(Number(opts.maxUses ?? 1) || 1), 100));
  const remark = opts.remark?.trim().slice(0, 40) || undefined;

  const store = readStore(stateDir);
  const existingCodes = new Set(store.invites.map((i) => i.code));
  let code = generateInviteCode();
  while (existingCodes.has(code)) {
    code = generateInviteCode();
  }

  const record: InviteRecord = {
    code,
    ...(remark ? { remark } : {}),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlHours * 3600_000).toISOString(),
    createdBy: opts.createdBy?.trim() || "admin",
    maxUses,
    uses: 0,
    redemptions: [],
  };

  store.invites.unshift(record);
  // 最多保留最近 300 条记录
  if (store.invites.length > 300) {
    store.invites = store.invites.slice(0, 300);
  }
  writeStoreAtomic(store, stateDir);
  return record;
}

export function listInvites(opts: { stateDir?: string; includeExpired?: boolean; now?: Date } = {}): InviteRecord[] {
  const nowMs = (opts.now ?? new Date()).getTime();
  const store = readStore(opts.stateDir ?? STATE_DIR);
  if (opts.includeExpired) return store.invites;
  return store.invites.filter(
    (item) => !item.revoked && item.uses < item.maxUses && Date.parse(item.expiresAt) > nowMs,
  );
}

export function revokeInvite(code: string, stateDir: string = STATE_DIR): boolean {
  const norm = normalizeInviteCode(code);
  const store = readStore(stateDir);
  const target = store.invites.find((i) => i.code === norm);
  if (!target || target.revoked) return false;
  target.revoked = true;
  writeStoreAtomic(store, stateDir);
  return true;
}

export type RedeemResult =
  | { ok: true; invite: InviteRecord; canonicalUserId: string; alreadyRedeemed: boolean }
  | { ok: false; reason: "not_found" | "revoked" | "expired" | "exhausted"; message: string };

/**
 * 只有开启沙箱隔离（sandboxMode=true）或外部默认引擎为纯对话 `openai-api` 时，
 * 才允许生成/核销多平台邀请码，防止陌生人直连宿主机获得整机权限。
 */
export function isInviteAllowedForConfig(config: {
  sandboxMode?: boolean;
  defaultPolicy?: { backend?: string };
}): boolean {
  return config.sandboxMode === true || config.defaultPolicy?.backend === "openai-api";
}

export const INVITE_BLOCKED_BY_SANDBOX_MSG =
  "当前处于单人本机模式（sandboxMode=false），为防止外部用户获得整机权限，已禁止生成或核销邀请码。请先开启 Docker 沙箱（npm run config -- --sandbox-mode true）或把外部默认引擎设为纯对话模式（npm run config -- --default-backend openai-api）。";

export function redeemInvite(
  rawCode: string,
  who: {
    platform: ChannelPlatform;
    externalUserId: string;
    displayHint?: string;
    stateDir?: string;
    now?: Date;
  },
): RedeemResult {
  const code = normalizeInviteCode(rawCode);
  const stateDir = who.stateDir ?? STATE_DIR;
  const now = who.now ?? new Date();
  const store = readStore(stateDir);
  const target = store.invites.find((i) => i.code === code);
  if (!target) {
    return { ok: false, reason: "not_found", message: "邀请码无效，请向管理员索取最新邀请码。" };
  }
  if (target.revoked) {
    return { ok: false, reason: "revoked", message: "这个邀请码已被管理员撤销，请重新获取。" };
  }
  if (Date.parse(target.expiresAt) <= now.getTime()) {
    return { ok: false, reason: "expired", message: "这个邀请码已过期，请向管理员重新获取。" };
  }
  const canonicalUserId = formatCanonicalChannelUserId(who.platform, who.externalUserId);
  if (target.redemptions.some((r) => r.canonicalUserId === canonicalUserId)) {
    return { ok: true, invite: target, canonicalUserId, alreadyRedeemed: true };
  }
  if (target.uses >= target.maxUses) {
    return { ok: false, reason: "exhausted", message: "这个邀请码已被使用过了，请向管理员重新获取。" };
  }

  target.uses += 1;
  target.redemptions.push({
    platform: who.platform,
    externalUserId: who.externalUserId,
    canonicalUserId,
    redeemedAt: now.toISOString(),
    ...(who.displayHint?.trim() ? { displayHint: who.displayHint.trim().slice(0, 60) } : {}),
  });
  writeStoreAtomic(store, stateDir);
  return { ok: true, invite: target, canonicalUserId, alreadyRedeemed: false };
}

/**
 * 将通过邀请码验证的新用户安全加入 config.json 白名单（绝不加入 trustedUsers）。
 * 若带备注名则一并写入 admin user-profiles.json。
 */
export async function grantInvitedUserAccess(
  canonicalUserId: string,
  remark?: string,
): Promise<{ added: boolean }> {
  const config = loadConfig();
  const existingAllowed = Array.isArray(config.allowedUsers) ? [...config.allowedUsers] : [];
  const existingTrusted = Array.isArray(config.trustedUsers) ? [...config.trustedUsers] : [];
  // 若原白名单为空，首次加入外部用户时务必把已有管理员一并写入，防止反锁主号
  const allowed =
    existingAllowed.length === 0 ? [...new Set(existingTrusted)] : existingAllowed;
  let added = false;
  if (!allowed.includes(canonicalUserId)) {
    allowed.push(canonicalUserId);
    saveConfig({ allowedUsers: allowed }, { silent: true });
    added = true;
  }

  const label = remark?.trim();
  if (label) {
    try {
      const mod = (await import(
        new URL("../../admin/lib/profiles.mjs", import.meta.url).href
      )) as {
        updateUserProfile: (
          id: string,
          patch: { displayName: string },
          opts: { actor: string },
        ) => Promise<unknown>;
      };
      await mod.updateUserProfile(canonicalUserId, { displayName: label.slice(0, 40) }, {
        actor: "invite-redeem",
      });
    } catch {
      /* 备注写入失败不影响白名单生效 */
    }
  }
  return { added };
}
