/**
 * 用户删除：预览、移除权限、彻底删除。
 *
 * 安全顺序：审计 → 撤销 config → 写 tombstone → 移除 accounts → 移除 user-map
 * → 删容器 → 移入 .trash 并删除目录 → 最终清扫 → 更新 tombstone/审计。
 *
 * 所有慢操作（Docker、递归删除）在 withStateWrite 之外执行；
 * 每个文件只在短临界区里读-改-写，避免阻塞整个后台。
 */
import fs from "node:fs";
import path from "node:path";
import {
  AdminError,
  appendAudit,
  backupConfig,
  effectivePolicy,
  ensureConfigShape,
  readConfigStrict,
  writeConfigAtomic,
  withStateWrite,
} from "./policy-store.mjs";
import { isDangerousKey, readJsonStrict, writeJsonAtomic } from "./json-file.mjs";
import { computeSandboxId } from "./sandbox-id.mjs";
import {
  readDeletedUsers,
  readProfiles,
  resolveDisplayName,
  saveTombstone,
  patchTombstone,
} from "./profiles.mjs";
import {
  ownedAccounts,
  readAccountsTolerant,
  readPrimaryOwner,
  removeOwnedAccounts,
  removeSyncBufs,
} from "./accounts-store.mjs";
import {
  assertNoSymlinkAncestors,
  assertPathInside,
  moveToTrash,
  purgeTrashBatch,
} from "./path-safety.mjs";
import { listUserContainers, removeUserContainers } from "./docker.mjs";
import { CONFIG_PATH, SANDBOX_DIR, STATE_DIR, TELEMETRY_DIR, USER_MAP_PATH } from "./paths.mjs";

const deleteLocks = new Set();

function pathsOf(ctx = {}) {
  const stateDir = ctx.stateDir || STATE_DIR;
  const telemetryDir = ctx.telemetryDir || path.join(stateDir, "telemetry");
  return {
    stateDir,
    sandboxDir: ctx.sandboxDir || SANDBOX_DIR,
    configPath: ctx.configPath || CONFIG_PATH,
    userMapPath: ctx.userMapPath || USER_MAP_PATH,
    profilesPath: ctx.profilesPath || path.join(stateDir, "user-profiles.json"),
    deletedUsersPath: ctx.deletedUsersPath || path.join(stateDir, "deleted-users.json"),
    accountsPath: ctx.accountsPath || path.join(stateDir, "accounts.json"),
    credentialsPath: ctx.credentialsPath || path.join(stateDir, "credentials.json"),
    heartbeatPath: ctx.heartbeatPath || path.join(telemetryDir, "heartbeat.json"),
    telemetryDir,
  };
}

function assertUserId(userId) {
  if (typeof userId !== "string" || !userId || userId.length > 128 || isDangerousKey(userId)) {
    throw new AdminError("用户 ID 不合法");
  }
  if (/[\u0000-\u001f\u007f]/.test(userId)) throw new AdminError("用户 ID 不合法");
}

function readHeartbeat(file) {
  try {
    const data = readJsonStrict(file, null);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function whitelistOpen(config) {
  return !Array.isArray(config.allowedUsers) || config.allowedUsers.length === 0;
}

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function aliasMap(config) {
  return config.identityAliases && typeof config.identityAliases === "object" &&
    !Array.isArray(config.identityAliases)
    ? config.identityAliases
    : {};
}

function inboundAliases(config, userId) {
  return Object.entries(aliasMap(config))
    .filter(([key, value]) => key !== userId && value === userId)
    .map(([key]) => key);
}

function isReadded(config, accounts, userId) {
  if (Array.isArray(config.allowedUsers) && config.allowedUsers.includes(userId)) return true;
  if (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(userId)) return true;
  if (hasOwn(config.userPolicies, userId)) return true;
  const aliases = aliasMap(config);
  if (hasOwn(aliases, userId)) return true;
  if (Object.values(aliases).includes(userId)) return true;
  return Array.isArray(accounts) && accounts.some((entry) => entry && entry.userId === userId);
}

function trustedIds(config) {
  const ids = new Set(Array.isArray(config.trustedUsers) ? config.trustedUsers : []);
  const policies = config.userPolicies && typeof config.userPolicies === "object"
    ? config.userPolicies
    : {};
  for (const [id, policy] of Object.entries(policies)) {
    if (policy && typeof policy === "object" && policy.tier === "trusted") ids.add(id);
  }
  return ids;
}

function rawTargets(sandboxDir, sandboxId) {
  const usersRoot = path.join(sandboxDir, "users");
  const homesRoot = path.join(usersRoot, ".homes");
  const sessionsRoot = path.join(usersRoot, ".sessions");
  const usageRoot = path.join(sandboxDir, "usage");
  return [
    { kind: "workspace", root: usersRoot, path: path.join(usersRoot, sandboxId) },
    { kind: "home", root: homesRoot, path: path.join(homesRoot, sandboxId) },
    { kind: "session", root: sessionsRoot, path: path.join(sessionsRoot, `${sandboxId}.json`) },
    { kind: "usage", root: usageRoot, path: path.join(usageRoot, `${sandboxId}.json`) },
  ];
}

function inspectTargets(sandboxDir, sandboxId, warnings) {
  return rawTargets(sandboxDir, sandboxId).map((item) => {
    let error = null;
    try {
      assertPathInside(item.path, item.root, `${item.kind} 路径`);
      assertNoSymlinkAncestors(item.path, item.root, `${item.kind} 路径`, {
        boundary: sandboxDir,
      });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      warnings.push(error);
    }
    let exists = false;
    try {
      exists = fs.existsSync(item.path);
    } catch {
      exists = false;
    }
    return { ...item, exists, error };
  });
}

function normalizeLastPolicy(tombstone) {
  const last = tombstone?.lastPolicy;
  if (!last || typeof last !== "object") return null;
  return {
    allowed: false,
    tier: last.tier === "trusted" ? "trusted" : "sandbox",
    network: last.network === "open" ? "open" : "gateway",
    dailyReplies: Number.isFinite(Number(last.dailyReplies)) ? Number(last.dailyReplies) : 0,
    dailyTokens: Number.isFinite(Number(last.dailyTokens)) ? Number(last.dailyTokens) : 0,
    effectiveMode: last.effectiveMode === "local" ? "local" : "sandbox",
    model: typeof last.model === "string" && last.model.trim() ? last.model.trim() : null,
  };
}

/** 只读预览：界面上展示“将删什么、为什么不能删”。 */
export async function buildDeletionPreview(userId, ctx = {}) {
  assertUserId(userId);
  const p = pathsOf(ctx);
  const config = readConfigStrict(p.configPath);
  const profiles = readProfiles(p.profilesPath);
  const deleted = readDeletedUsers(p.deletedUsersPath);
  const accountsResult = readAccountsTolerant(p.accountsPath);
  const warnings = [];
  const accessBlockers = [];
  const purgeBlockers = [];

  let primary = null;
  try {
    primary = readPrimaryOwner(p.credentialsPath);
  } catch {
    // credentials.json 含 botToken；解析错误文本可能夹带 token 片段，只返回静态提示。
    warnings.push("credentials.json 缺失、损坏或格式不合法，无法确认主账号；已禁止彻底删除。");
  }

  let userMap = {};
  try {
    const raw = readJsonStrict(p.userMapPath, {});
    userMap = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    warnings.push("user-map.json 不是合法 JSON，已忽略映射展示");
  }

  const profile = profiles.users[userId] || null;
  const tombstone = deleted.users[userId] || null;
  const readded = Boolean(tombstone) && isReadded(config, accountsResult.accounts, userId);
  const isDeleted = Boolean(tombstone) && !readded;
  const aliases = aliasMap(config);
  const actorId = typeof aliases[userId] === "string" ? aliases[userId] : userId;
  const ownSandboxId = computeSandboxId(userId);
  const runtimeSandboxId = computeSandboxId(actorId);
  const inbound = inboundAliases(config, userId);
  const owned = ownedAccounts(accountsResult.accounts, userId);
  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : [];
  const open = whitelistOpen(config);
  const isLastAllowed = allowedUsers.includes(userId) && allowedUsers.length === 1;
  const isPrimaryOwner = primary?.userId === userId;
  const trusts = trustedIds(config);
  const onlyTrustedAdmin = trusts.size === 1 && trusts.has(userId);

  let policy = effectivePolicy(config, userId);
  if (isDeleted) {
    policy = normalizeLastPolicy(tombstone) || { ...policy, allowed: false };
  }

  let containers = [];
  let dockerAvailable = true;
  try {
    const runDocker = ctx.runDocker;
    containers = await listUserContainers(ownSandboxId, runDocker);
  } catch (err) {
    dockerAvailable = false;
    warnings.push(`Docker 不可用：${err instanceof Error ? err.message : String(err)}`);
  }

  const pathInfos = inspectTargets(p.sandboxDir, ownSandboxId, warnings);
  const mappedSandboxId = typeof userMap[userId] === "string" ? userMap[userId] : null;
  if (mappedSandboxId && mappedSandboxId !== ownSandboxId) {
    warnings.push(
      `user-map 映射值 ${mappedSandboxId} 与计算值 ${ownSandboxId} 不一致；只移除映射，不删除映射路径。`,
    );
  }

  if (isLastAllowed) {
    accessBlockers.push("这是最后一个白名单用户；移除后白名单为空 = 所有人可用。请先添加其他用户。");
    purgeBlockers.push("这是最后一个白名单用户，不能彻底删除。请先添加其他用户。");
  }
  if (isPrimaryOwner) {
    purgeBlockers.push("这是主账号 owner（credentials.json 对应账号），不能彻底删除。可以只移除权限。");
    warnings.push("主账号登录凭证不会被删除；移除权限后该微信号将无法使用此 Bot。");
  }
  if (open && !isDeleted) {
    purgeBlockers.push("白名单为空（所有人可用），删除无法撤销访问；请先建立白名单。");
  }
  if (inbound.length) {
    purgeBlockers.push(
      `有 ${inbound.length} 个微信号共享该用户的数据（identityAliases），请先解除共享再彻底删除。`,
    );
    warnings.push(`移除权限会同时解除 ${inbound.length} 条共享映射。`);
  }
  if (!primary) {
    purgeBlockers.push("无法读取 credentials.json 确认主账号，已拒绝彻底删除（避免误删主账号）。");
  }
  if (open) {
    warnings.push("白名单为空：该用户仍可能凭开放白名单继续访问；建议先建立白名单。");
  }
  if (accountsResult.corrupted) {
    warnings.push("accounts.json 损坏，彻底删除会跳过账号清理并继续清理其他数据。");
  }
  if (dockerAvailable === false) {
    warnings.push("Docker 不可用：彻底删除会先撤销权限/账号并写 tombstone，容器和目录等待重试。");
  }
  if (actorId !== userId) {
    warnings.push(`该用户是共享身份，运行沙箱 ${runtimeSandboxId} 属于 ${actorId}，不会删除共享数据。`);
  }
  if (onlyTrustedAdmin) {
    warnings.push("这是当前唯一有效 trusted 管理员；删除后可能无人接收 Bot 告警。");
  }
  if (tombstone?.cleanup?.status === "partial") {
    warnings.push("上次清理未完成，可以重试清理。");
  }

  return {
    userId,
    displayName: resolveDisplayName(profile, tombstone),
    tags: Array.isArray(profile?.tags) ? profile.tags : Array.isArray(tombstone?.tags) ? tombstone.tags : [],
    note: profile?.note || "",
    ownSandboxId,
    runtimeSandboxId,
    mappedSandboxId,
    sharedWithActor: actorId !== userId,
    actorId,
    allowed: policy.allowed,
    tier: policy.tier,
    network: policy.network,
    dailyReplies: policy.dailyReplies,
    dailyTokens: policy.dailyTokens,
    effectiveMode: policy.effectiveMode,
    lastPolicy: policy,
    isPrimaryOwner,
    isLastAllowed,
    whitelistOpen: open,
    onlyTrustedAdmin,
    inboundAliasIds: inbound,
    ownedAccountIds: owned.map((entry) => entry.accountId),
    containerCount: containers.length,
    containers,
    dockerAvailable,
    paths: pathInfos.map((item) => ({
      kind: item.kind,
      path: item.path,
      exists: item.exists,
      error: item.error,
    })),
    accessBlockers,
    purgeBlockers,
    warnings: [...new Set(warnings)],
    restartRequired: owned.length > 0,
    deleted: isDeleted,
    previouslyDeleted: Boolean(tombstone) && readded,
    tombstone,
  };
}

/** 移除权限：保留账号、容器、沙箱、事件和 profile。 */
export function deleteUserAccess(userId, opts = {}) {
  assertUserId(userId);
  const {
    actor = "local-admin",
    sourceIp = "127.0.0.1",
    now = new Date(),
  } = opts;
  const p = pathsOf(opts);

  return withStateWrite(() => {
    const config = readConfigStrict(p.configPath);
    const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : [];
    if (allowedUsers.includes(userId) && allowedUsers.length === 1) {
      throw new AdminError(
        "白名单为空 = 所有人可用。请先添加其他用户，再移除最后一个授权用户。",
      );
    }
    const before = effectivePolicy(config, userId);
    const next = ensureConfigShape(structuredClone(config));
    next.allowedUsers = next.allowedUsers.filter((id) => id !== userId);
    next.trustedUsers = next.trustedUsers.filter((id) => id !== userId);
    delete next.userPolicies[userId];

    let removedAliases = 0;
    const aliases = next.identityAliases && typeof next.identityAliases === "object" &&
      !Array.isArray(next.identityAliases)
      ? next.identityAliases
      : {};
    for (const [key, value] of Object.entries(aliases)) {
      if (key === userId || value === userId) {
        delete aliases[key];
        removedAliases++;
      }
    }
    next.identityAliases = aliases;

    const after = effectivePolicy(next, userId);
    const changed = JSON.stringify(before) !== JSON.stringify(after) ||
      JSON.stringify(config) !== JSON.stringify(next);
    if (!changed) {
      return {
        changed: false,
        userId,
        before,
        after,
        removedAliases,
        warnings: buildAccessWarnings(config, userId),
      };
    }

    const entry = {
      ts: now.toISOString(),
      actor,
      action: "user_access_removed",
      userId,
      before,
      after,
      removedAliases,
      sourceIp,
    };
    try {
      appendAudit(p.telemetryDir, entry, now);
    } catch (err) {
      throw new AdminError(
        `审计日志写入失败，已中止移除权限：${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
    backupConfig(p.configPath, p.telemetryDir, now);
    writeConfigAtomic(p.configPath, next);
    return {
      changed: true,
      userId,
      before,
      after,
      removedAliases,
      warnings: buildAccessWarnings(config, userId),
    };
  });
}

function buildAccessWarnings(config, userId) {
  const warnings = [];
  if (whitelistOpen(config)) {
    warnings.push("白名单为空：移除后该用户仍可能凭开放白名单访问；请先建立白名单。");
  }
  if (inboundAliases(config, userId).length) {
    warnings.push(`已同时解除 ${inboundAliases(config, userId).length} 条共享映射。`);
  }
  return warnings;
}

function assertConfirm(userId, preview, confirm) {
  if (typeof confirm !== "string" || !confirm.trim()) {
    throw new AdminError("请输入备注名或完整微信 ID 作为确认");
  }
  const expected = String(preview.displayName || "").trim() || userId;
  if (confirm.trim() !== expected) {
    throw new AdminError(`确认内容不匹配：请输入「${expected}」`);
  }
}

function revokeConfigForDelete(userId, p, now, { allowOpenWhitelist = false } = {}) {
  return withStateWrite(() => {
    const config = readConfigStrict(p.configPath);
    const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : [];
    if (allowedUsers.includes(userId) && allowedUsers.length === 1) {
      throw new AdminError(
        "白名单为空 = 所有人可用。请先添加其他用户，再删除最后一个授权用户。",
      );
    }
    if (!allowOpenWhitelist && whitelistOpen(config)) {
      throw new AdminError("白名单在预览后变为空（所有人可用），已中止删除，请先建立白名单。", 409);
    }
    const inbound = inboundAliases(config, userId);
    if (inbound.length) {
      throw new AdminError(
        `预览后出现 ${inbound.length} 个入站共享映射，可能误删他人数据，已中止删除；请先解除共享。`,
        409,
      );
    }
    let primary;
    try {
      primary = readPrimaryOwner(p.credentialsPath);
    } catch {
      throw new AdminError(
        "无法确认主账号（credentials.json 缺失或格式不合法），已中止删除。",
        409,
      );
    }
    if (primary.userId === userId) {
      throw new AdminError("该用户是主账号 owner（credentials.json），不能彻底删除。", 409);
    }
    const next = ensureConfigShape(structuredClone(config));
    next.allowedUsers = next.allowedUsers.filter((id) => id !== userId);
    next.trustedUsers = next.trustedUsers.filter((id) => id !== userId);
    delete next.userPolicies[userId];
    let aliasesRemoved = 0;
    const aliases = next.identityAliases && typeof next.identityAliases === "object" &&
      !Array.isArray(next.identityAliases)
      ? next.identityAliases
      : {};
    for (const [key, value] of Object.entries(aliases)) {
      if (key === userId || value === userId) {
        delete aliases[key];
        aliasesRemoved++;
      }
    }
    next.identityAliases = aliases;
    backupConfig(p.configPath, p.telemetryDir, now);
    writeConfigAtomic(p.configPath, next);
    return { aliasesRemoved };
  });
}

function removeUserMapEntry(userId, p) {
  return withStateWrite(() => {
    let raw;
    try {
      raw = readJsonStrict(p.userMapPath, {});
    } catch (err) {
      return { removed: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { removed: false, error: "user-map.json 根节点不是对象" };
    }
    if (!hasOwn(raw, userId)) return { removed: false };
    const next = { ...raw };
    delete next[userId];
    writeJsonAtomic(p.userMapPath, next);
    return { removed: true };
  });
}

function cleanLocalState(userId, p) {
  return withStateWrite(() => {
    const touched = [];
    const warnings = [];
    for (const name of ["session-ids.json", "context-tokens.json"]) {
      const file = path.join(p.stateDir, name);
      if (!fs.existsSync(file)) continue;
      let data;
      try {
        data = readJsonStrict(file, {});
      } catch (err) {
        warnings.push(`${name} 不是合法 JSON，未修改：${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        warnings.push(`${name} 根节点不是对象，未修改`);
        continue;
      }
      if (!hasOwn(data, userId)) continue;
      const next = { ...data };
      delete next[userId];
      try {
        writeJsonAtomic(file, next);
        touched.push(name);
      } catch (err) {
        warnings.push(`${name} 写入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { touched, warnings };
  });
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 彻底删除：需要 typed confirm；返回 partial/warnings 而不是静默成功。 */
export async function deleteUser(userId, body, ctx = {}) {
  assertUserId(userId);
  if (deleteLocks.has(userId)) throw new AdminError("该用户正在删除，请勿重复提交", 409);
  deleteLocks.add(userId);
  try {
    const p = pathsOf(ctx);
    const now = ctx.now ? ctx.now() : new Date();
    const actor = ctx.actor || "local-admin";
    const sourceIp = ctx.sourceIp || "127.0.0.1";
    const preview = await buildDeletionPreview(userId, ctx);
    if (preview.purgeBlockers.length) {
      throw new AdminError(preview.purgeBlockers.join("\n"), 409);
    }
    assertConfirm(userId, preview, body?.confirm);

    const issues = [];
    const requestEntry = {
      ts: now.toISOString(),
      actor,
      action: "user_delete_requested",
      userId,
      displayName: preview.displayName,
      tags: preview.tags,
      sandboxId: preview.ownSandboxId,
      runtimeSandboxId: preview.runtimeSandboxId,
      lastPolicy: preview.lastPolicy,
      containers: preview.containers.map((item) => ({ id: item.id, name: item.name })),
      paths: preview.paths.map((item) => item.path),
      accountIds: preview.ownedAccountIds,
      inboundAliasIds: preview.inboundAliasIds,
      sourceIp,
    };
    try {
      appendAudit(p.telemetryDir, requestEntry, now);
    } catch (err) {
      throw new AdminError(
        `审计日志写入失败，已中止删除：${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }

    let aliasesRemoved = 0;
    try {
      const result = await revokeConfigForDelete(userId, p, now, {
        allowOpenWhitelist: preview.deleted,
      });
      aliasesRemoved = result.aliasesRemoved;
    } catch (err) {
      if (err instanceof AdminError) throw err;
      throw new AdminError(`撤销权限失败：${err instanceof Error ? err.message : String(err)}`, 500);
    }

    const heartbeat = readHeartbeat(p.heartbeatPath);
    const heartbeatPidAtDelete = Number.isFinite(Number(heartbeat?.pid)) ? Number(heartbeat.pid) : null;
    const cleanup = {
      status: "in_progress",
      configRevoked: true,
      aliasesRemoved,
      userMapRemoved: false,
      containers: [],
      removedPaths: [],
      quarantinedPaths: [],
      removedAccountIds: [],
      removedSyncBufs: [],
      localState: [],
      warnings: [],
    };
    const prior = preview.tombstone;
    const priorRestartRequired = prior?.restartRequired === true ||
      (Array.isArray(prior?.cleanup?.removedAccountIds) &&
        prior.cleanup.removedAccountIds.length > 0);
    const priorDeletedAt =
      typeof prior?.deletedAt === "string" && Number.isFinite(Date.parse(prior.deletedAt))
        ? prior.deletedAt
        : null;
    const keepRestartAnchor = priorRestartRequired && priorDeletedAt !== null;
    const rawPriorPid = prior?.heartbeatPidAtDelete;
    const priorPid = keepRestartAnchor &&
      rawPriorPid !== null && rawPriorPid !== undefined && Number.isFinite(Number(rawPriorPid))
      ? Number(rawPriorPid)
      : null;
    const priorAccountIds = keepRestartAnchor && Array.isArray(prior?.cleanup?.removedAccountIds)
      ? prior.cleanup.removedAccountIds.filter((id) => typeof id === "string" && id)
      : [];
    const priorQuarantinedPaths = Array.isArray(prior?.cleanup?.quarantinedPaths)
      ? prior.cleanup.quarantinedPaths.filter((batch) => typeof batch === "string" && batch)
      : [];
    cleanup.quarantinedPaths = [...new Set(priorQuarantinedPaths)];
    const addQuarantine = (batch) => {
      if (!cleanup.quarantinedPaths.includes(batch)) {
        cleanup.quarantinedPaths.push(batch);
      }
    };
    let tombstone = {
      deletedAt: keepRestartAnchor ? priorDeletedAt : now.toISOString(),
      deletedBy: actor,
      sourceIp,
      sandboxId: preview.ownSandboxId,
      displayName: preview.displayName,
      tags: preview.tags,
      lastPolicy: preview.lastPolicy,
      heartbeatPidAtDelete: keepRestartAnchor ? priorPid : heartbeatPidAtDelete,
      restartRequired: preview.ownedAccountIds.length > 0 || priorRestartRequired,
      cleanup,
    };
    let tombstoneWritten = false;
    try {
      await saveTombstone(userId, tombstone, {
        stateDir: p.stateDir,
        deletedUsersPath: p.deletedUsersPath,
      });
      tombstoneWritten = true;
    } catch (err) {
      issues.push(`tombstone 写入失败：${err instanceof Error ? err.message : String(err)}`);
    }

    // accounts.json：损坏时跳过账号清理，不阻止目录清理
    let removedAccountIds = [];
    let removedSyncBufs = [];
    const accountsNow = readAccountsTolerant(p.accountsPath);
    if (accountsNow.corrupted) {
      issues.push("accounts.json 损坏，已跳过账号清理");
    } else {
      try {
        const result = await removeOwnedAccounts(p.accountsPath, userId, {
          backupDir: path.join(p.stateDir, ".admin-backups"),
          now,
        });
        removedAccountIds = result.removed;
      } catch (err) {
        const code = err && typeof err.code === "string" ? `（${err.code}）` : "";
        // accounts.json 含 botToken；不要回传解析错误文本。
        issues.push(
          `移除附加账号失败${code}；为避免泄露 token，未显示原始错误。请检查 accounts.json 后重试。`,
        );
      }
      if (removedAccountIds.length) {
        const sync = removeSyncBufs(p.stateDir, removedAccountIds);
        removedSyncBufs = sync.removed;
        for (const failure of sync.failed) {
          issues.push(`删除同步游标失败：${failure.file}（${failure.error}）`);
        }
      }
    }
    cleanup.removedAccountIds = [...new Set([...priorAccountIds, ...removedAccountIds])];
    cleanup.removedSyncBufs = removedSyncBufs;

    try {
      const mapResult = await removeUserMapEntry(userId, p);
      if (mapResult.error) issues.push(`user-map.json 清理失败：${mapResult.error}`);
      cleanup.userMapRemoved = mapResult.removed;
    } catch (err) {
      issues.push(`user-map.json 清理失败：${err instanceof Error ? err.message : String(err)}`);
    }

    // 上次 moveToTrash 成功但递归删除失败的批次：重试时必须继续处理，
    // 不能因为四类正式路径已不存在就把 .trash 残留记录清空并报告完成。
    for (const batch of [...cleanup.quarantinedPaths]) {
      try {
        const result = await purgeTrashBatch(batch, { sandboxDir: p.sandboxDir });
        if (result.ok) {
          cleanup.quarantinedPaths = cleanup.quarantinedPaths.filter((item) => item !== batch);
        } else {
          issues.push(`上次回收站残留删除失败：${batch}（${result.error}）`);
        }
      } catch (err) {
        issues.push(
          `上次回收站残留路径校验失败：${batch}（${err instanceof Error ? err.message : String(err)}）`,
        );
      }
    }

    let dockerOk = preview.dockerAvailable;
    if (dockerOk) {
      try {
        const result = await removeUserContainers(preview.ownSandboxId, ctx.runDocker);
        cleanup.containers = result.removed.map((item) => item.id);
        for (const failure of result.failed) {
          issues.push(`删除容器失败：${failure.id}（${failure.error}）`);
        }
        for (const item of result.remaining) {
          issues.push(`容器仍在运行：${item.id}（${item.name}）`);
        }
        if (result.failed.length || result.remaining.length) dockerOk = false;
      } catch (err) {
        dockerOk = false;
        issues.push(`Docker 清理失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!preview.dockerAvailable) {
      issues.push("Docker 不可用，已跳过容器和目录清理；启动 Docker 后可重试清理。");
    }

    const movedTargets = [];
    const trashBatches = new Set();
    let sharedBatchDir = null;
    if (dockerOk) {
      const targets = inspectTargets(p.sandboxDir, preview.ownSandboxId, issues);
      for (const item of targets) {
        if (!item.exists || item.error) continue;
        try {
          const moved = moveToTrash(item.path, {
            sandboxDir: p.sandboxDir,
            sandboxId: preview.ownSandboxId,
            kind: item.kind,
            root: item.root,
            now,
            batchDir: sharedBatchDir,
          });
          if (moved) {
            movedTargets.push(item.path);
            trashBatches.add(moved.batchDir);
            if (!sharedBatchDir) sharedBatchDir = moved.batchDir;
          }
        } catch (err) {
          issues.push(`移入回收站失败：${item.path}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
      for (const batch of trashBatches) {
        const result = await purgeTrashBatch(batch, { sandboxDir: p.sandboxDir });
        if (!result.ok) {
          addQuarantine(batch);
          issues.push(`回收站删除失败：${batch}（${result.error}）`);
        }
      }
      cleanup.removedPaths = movedTargets;
    } else if (preview.dockerAvailable) {
      issues.push("容器未清理干净，已跳过目录删除以避免孤儿容器继续写数据。");
    }

    // 最终清扫：in-flight launcher 可能在删除后重建 session/usage
    if (dockerOk) {
      await delay(1000);
      try {
        const result = await removeUserContainers(preview.ownSandboxId, ctx.runDocker);
        cleanup.containers.push(...result.removed.map((item) => item.id));
        for (const failure of result.failed) {
          issues.push(`最终容器清理失败：${failure.id}（${failure.error}）`);
        }
        if (result.remaining.length) {
          issues.push(`最终清扫后仍有 ${result.remaining.length} 个容器`);
        }
      } catch (err) {
        issues.push(`最终容器清扫失败：${err instanceof Error ? err.message : String(err)}`);
      }
      const targets = inspectTargets(p.sandboxDir, preview.ownSandboxId, issues);
      for (const item of targets) {
        if (!item.exists || item.error) continue;
        try {
          const moved = moveToTrash(item.path, {
            sandboxDir: p.sandboxDir,
            sandboxId: preview.ownSandboxId,
            kind: item.kind,
            root: item.root,
            now: new Date(),
          });
          if (moved) {
            cleanup.removedPaths.push(item.path);
            const result = await purgeTrashBatch(moved.batchDir, {
              sandboxDir: p.sandboxDir,
            });
            if (!result.ok) {
              addQuarantine(moved.batchDir);
              issues.push(`最终清扫回收站删除失败：${moved.batchDir}（${result.error}）`);
            }
          }
        } catch (err) {
          issues.push(`最终清扫失败：${item.path}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
    }

    try {
      const local = await cleanLocalState(userId, p);
      cleanup.localState = local.touched;
      for (const warning of local.warnings) issues.push(warning);
    } catch (err) {
      issues.push(`本地会话状态清理失败：${err instanceof Error ? err.message : String(err)}`);
    }

    cleanup.status = issues.length ? "partial" : "complete";
    cleanup.warnings = [...issues];
    const restartRequired = removedAccountIds.length > 0 || priorRestartRequired;
    tombstone = { ...tombstone, restartRequired, cleanup };
    try {
      if (tombstoneWritten) {
        await patchTombstone(userId, { restartRequired, cleanup }, {
          stateDir: p.stateDir,
          deletedUsersPath: p.deletedUsersPath,
        });
      } else {
        await saveTombstone(userId, tombstone, {
          stateDir: p.stateDir,
          deletedUsersPath: p.deletedUsersPath,
        });
      }
    } catch (err) {
      issues.push(`tombstone 更新失败：${err instanceof Error ? err.message : String(err)}`);
    }

    const finalEntry = {
      ts: new Date().toISOString(),
      actor,
      action: "user_deleted",
      userId,
      displayName: preview.displayName,
      sandboxId: preview.ownSandboxId,
      removedAliases: aliasesRemoved,
      removedAccountIds,
      removedSyncBufs,
      removedPaths: cleanup.removedPaths,
      quarantinedPaths: cleanup.quarantinedPaths,
      containers: cleanup.containers,
      localState: cleanup.localState,
      status: issues.length ? "partial" : "complete",
      warnings: [...issues],
      sourceIp,
    };
    try {
      appendAudit(p.telemetryDir, finalEntry, new Date());
    } catch (err) {
      issues.push(`最终审计写入失败：${err instanceof Error ? err.message : String(err)}`);
    }

    return {
      userId,
      displayName: preview.displayName,
      ownSandboxId: preview.ownSandboxId,
      removedContainers: cleanup.containers,
      removedPaths: cleanup.removedPaths,
      quarantinedPaths: cleanup.quarantinedPaths,
      removedAccountIds,
      removedSyncBufs,
      removedAliases: aliasesRemoved,
      restartRequired,
      partial: issues.length > 0,
      warnings: [...new Set([...(preview.warnings || []), ...issues])],
      cleanup: { ...cleanup, status: issues.length ? "partial" : "complete", warnings: [...issues] },
    };
  } finally {
    deleteLocks.delete(userId);
  }
}
