/**
 * 后台本地用户资料与删除标记（tombstone）。
 *
 * user-profiles.json 只影响后台展示，不写 config.json，不触发 Bot 热加载。
 * deleted-users.json 只记录“这个人已被彻底删除”，历史事件与审计仍保留。
 */
import path from "node:path";
import { AdminError, appendAudit, isValidUserId, withStateWrite } from "./policy-store.mjs";
import {
  backupFile,
  isDangerousKey,
  readJsonStrict,
  readJsonTolerant,
  writeJsonAtomic,
} from "./json-file.mjs";
import { STATE_DIR, TELEMETRY_DIR } from "./paths.mjs";

const DISPLAY_NAME_MAX = 40;
const NOTE_MAX = 500;
const TAG_MAX = 20;
const TAGS_MAX = 10;
const PROFILE_FIELDS = ["displayName", "note", "tags"];
const ALL_CONTROL_RE = /[\u0000-\u001f\u007f]/;
// 说明允许换行和制表符，其余控制字符拒绝
const NOTE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function assertSafeUserId(userId) {
  if (!isValidUserId(userId) || isDangerousKey(userId)) {
    throw new AdminError("用户 ID 不合法");
  }
}

function normalizeText(value, { max, field, allowNewlines = false }) {
  if (typeof value !== "string") throw new AdminError(`${field} 必须是字符串`);
  const text = allowNewlines
    ? value.replace(/\r\n?/g, "\n").trim()
    : value.replace(/[\r\n]/g, " ").trim();
  if ((allowNewlines ? NOTE_CONTROL_RE : ALL_CONTROL_RE).test(text)) {
    throw new AdminError(`${field} 含不允许的控制字符`);
  }
  if (text.length > max) throw new AdminError(`${field} 最多 ${max} 个字符`);
  return text;
}

/** 校验并规范化资料补丁；只接受 displayName / note / tags。 */
export function validateProfilePatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new AdminError("请求体必须是 JSON 对象");
  }
  for (const key of Object.keys(patch)) {
    if (!PROFILE_FIELDS.includes(key)) {
      throw new AdminError(`不支持的字段：${key}（资料只允许备注名、说明、标签）`);
    }
  }
  if (!Object.keys(patch).length) throw new AdminError("没有需要修改的字段");

  const out = {};
  if ("displayName" in patch) {
    out.displayName = normalizeText(patch.displayName, {
      max: DISPLAY_NAME_MAX,
      field: "备注名",
    });
  }
  if ("note" in patch) {
    out.note = normalizeText(patch.note, { max: NOTE_MAX, field: "说明", allowNewlines: true });
  }
  if ("tags" in patch) {
    if (!Array.isArray(patch.tags)) throw new AdminError("标签必须是数组");
    if (patch.tags.length > TAGS_MAX) throw new AdminError(`标签最多 ${TAGS_MAX} 个`);
    const tags = [];
    const seen = new Set();
    for (const raw of patch.tags) {
      if (typeof raw !== "string") throw new AdminError("标签必须是字符串");
      const tag = normalizeText(raw, { max: TAG_MAX, field: "标签" });
      if (!tag) continue;
      if (seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
    }
    out.tags = tags;
  }
  return out;
}

function emptyStore() {
  return { version: 1, users: {} };
}

function normalizeStore(parsed, label) {
  if (parsed === null || parsed === undefined) return emptyStore();
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AdminError(`${label} 根节点不是对象`, 500);
  }
  const users = parsed.users;
  if (users !== undefined && (!users || typeof users !== "object" || Array.isArray(users))) {
    throw new AdminError(`${label}.users 不是对象`, 500);
  }
  return { version: 1, users: { ...(users || {}) } };
}

function profilePathOf(opts) {
  return opts.profilesPath || path.join(opts.stateDir || STATE_DIR, "user-profiles.json");
}

function deletedPathOf(opts) {
  return opts.deletedUsersPath || path.join(opts.stateDir || STATE_DIR, "deleted-users.json");
}

export function readProfiles(profilesPath = path.join(STATE_DIR, "user-profiles.json")) {
  try {
    return normalizeStore(readJsonTolerant(profilesPath, emptyStore()), "user-profiles.json");
  } catch {
    return emptyStore();
  }
}

export function readProfilesStrict(profilesPath = path.join(STATE_DIR, "user-profiles.json")) {
  return normalizeStore(readJsonStrict(profilesPath, emptyStore()), "user-profiles.json");
}

export function readDeletedUsers(
  deletedUsersPath = path.join(STATE_DIR, "deleted-users.json"),
) {
  try {
    return normalizeStore(readJsonTolerant(deletedUsersPath, emptyStore()), "deleted-users.json");
  } catch {
    return emptyStore();
  }
}

export function readDeletedUsersStrict(
  deletedUsersPath = path.join(STATE_DIR, "deleted-users.json"),
) {
  return normalizeStore(readJsonStrict(deletedUsersPath, emptyStore()), "deleted-users.json");
}

/** 清理备注名：非字符串、控制字符、首尾空白和超长内容都在读取层处理。 */
export function sanitizeDisplayName(value) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return Array.from(text).slice(0, DISPLAY_NAME_MAX).join("");
}

/** 备注名优先取当前资料，资料为空时回退删除 tombstone。 */
export function resolveDisplayName(profile, tombstone) {
  return (
    sanitizeDisplayName(profile?.displayName) ||
    sanitizeDisplayName(tombstone?.displayName)
  );
}

/**
 * userId → 备注名。返回 null-prototype 对象，避免 __proto__ 等键取到原型。
 * profile 优先，tombstone 只补空；空备注不写入。
 */
export function buildDisplayNameMap(profileStore, deletedStore) {
  const map = Object.create(null);
  const profiles =
    profileStore &&
    typeof profileStore === "object" &&
    profileStore.users &&
    typeof profileStore.users === "object" &&
    !Array.isArray(profileStore.users)
      ? profileStore.users
      : {};
  const deleted =
    deletedStore &&
    typeof deletedStore === "object" &&
    deletedStore.users &&
    typeof deletedStore.users === "object" &&
    !Array.isArray(deletedStore.users)
      ? deletedStore.users
      : {};

  for (const [userId, profile] of Object.entries(profiles)) {
    if (isDangerousKey(userId)) continue;
    const name = sanitizeDisplayName(profile?.displayName);
    if (name) map[userId] = name;
  }
  for (const [userId, tombstone] of Object.entries(deleted)) {
    if (isDangerousKey(userId) || map[userId]) continue;
    const name = sanitizeDisplayName(tombstone?.displayName);
    if (name) map[userId] = name;
  }
  return map;
}

/** 读取两个资料文件并构建备注名 map；文件损坏时按空处理。 */
export function readDisplayNameMap(opts = {}) {
  const profiles = readProfiles(profilePathOf(opts));
  const deleted = readDeletedUsers(deletedPathOf(opts));
  return buildDisplayNameMap(profiles, deleted);
}

export function getTombstone(userId, opts = {}) {
  return readDeletedUsers(deletedPathOf(opts)).users[userId] || null;
}

function pickProfile(profile) {
  if (!profile) return null;
  return {
    displayName: profile.displayName || "",
    note: profile.note || "",
    tags: Array.isArray(profile.tags) ? [...profile.tags] : [],
  };
}

/**
 * 修改备注名/说明/标签。
 * 无变化不写盘；审计先于备份/写入；清空所有字段会删除该用户的 profile key。
 */
export function updateUserProfile(userId, patch, opts = {}) {
  const {
    telemetryDir = TELEMETRY_DIR,
    actor = "local-admin",
    sourceIp = "127.0.0.1",
    now = new Date(),
  } = opts;
  if (!isValidUserId(userId) || isDangerousKey(userId)) {
    return Promise.reject(new AdminError("用户 ID 不合法"));
  }

  return withStateWrite(() => {
    const cleanPatch = validateProfilePatch(patch);
    const profilesPath = profilePathOf(opts);
    const store = readProfilesStrict(profilesPath);

    const next = { version: 1, users: { ...store.users } };
    const existing = next.users[userId] || {};
    const merged = {
      displayName: existing.displayName || "",
      note: existing.note || "",
      tags: Array.isArray(existing.tags) ? [...existing.tags] : [],
    };
    for (const key of PROFILE_FIELDS) {
      if (key in cleanPatch) merged[key] = cleanPatch[key];
    }

    const before = pickProfile(existing);
    const after = {
      displayName: merged.displayName,
      note: merged.note,
      tags: merged.tags,
    };
    if (JSON.stringify(before || { displayName: "", note: "", tags: [] }) === JSON.stringify(after)) {
      return { changed: false, userId, before, after };
    }

    const nowIso = now.toISOString();
    if (!after.displayName && !after.note && !after.tags.length) {
      delete next.users[userId];
    } else {
      next.users[userId] = {
        ...after,
        createdAt: existing.createdAt || nowIso,
        updatedAt: nowIso,
      };
    }

    const entry = {
      ts: nowIso,
      actor,
      action: "user_profile_updated",
      userId,
      before,
      after,
      sourceIp,
    };
    try {
      appendAudit(telemetryDir, entry, now);
    } catch (err) {
      throw new AdminError(
        `审计日志写入失败，已中止资料修改：${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
    backupFile(profilesPath, path.join(telemetryDir, "profile-backups"), "profile", now);
    writeJsonAtomic(profilesPath, next);
    return { changed: true, userId, before, after, audit: entry };
  });
}

/** 写入/覆盖一个 tombstone；调用方已写审计。 */
export function saveTombstone(userId, data, opts = {}) {
  assertSafeUserId(userId);
  return withStateWrite(() => {
    const file = deletedPathOf(opts);
    const store = readDeletedUsersStrict(file);
    const next = { version: 1, users: { ...store.users, [userId]: data } };
    writeJsonAtomic(file, next);
    return next.users[userId];
  });
}

/** 局部更新 tombstone（例如写入最终 cleanup 结果）。 */
export function patchTombstone(userId, patch, opts = {}) {
  assertSafeUserId(userId);
  return withStateWrite(() => {
    const file = deletedPathOf(opts);
    const store = readDeletedUsersStrict(file);
    const existing = store.users[userId];
    if (!existing) throw new AdminError("删除记录不存在", 404);
    const next = {
      version: 1,
      users: {
        ...store.users,
        [userId]: {
          ...existing,
          ...patch,
          cleanup: patch.cleanup
            ? { ...(existing.cleanup || {}), ...patch.cleanup }
            : existing.cleanup,
        },
      },
    };
    writeJsonAtomic(file, next);
    return next.users[userId];
  });
}
