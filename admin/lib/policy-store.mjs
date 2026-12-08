/**
 * 用户权限配置：读取、校验、原子写入、备份、审计。
 *
 * 权限语义必须与 Bot 运行时完全一致（src/index.ts + src/store.ts）：
 *   tier = trustedUsers 包含该用户 ? "trusted" : (defaultPolicy + userPolicies 合并后的 tier)
 *   effectiveMode = sandboxMode && tier !== "trusted" ? "sandbox" : "local"
 *   allowed = allowedUsers 为空（对所有人开放）或包含该用户
 *
 * 后台只改用户级配置（allowedUsers / trustedUsers / userPolicies）与模型选择
 * （defaultPolicy.model / userPolicies[].model），不改 permissionMode、sandboxMode 等全局开关。
 */
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  AUDIT_FILE_RE,
  CONFIG_PATH,
  STATE_DIR,
  TELEMETRY_DIR,
  localMonthKey,
} from "./paths.mjs";

export class AdminError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "AdminError";
    this.status = status;
  }
}

const MAX_DAILY = 10_000_000;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** 模型名：null / 空字符串表示清除覆盖；其余必须是安全字符组成的 1–128 字符。 */
export function validateModelName(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new AdminError("model 必须是字符串或 null");
  }
  const model = value.trim();
  if (!model) return null;
  if (!MODEL_RE.test(model)) {
    throw new AdminError("model 不合法：1–128 个字符，只能包含字母、数字和 . _ : / @ -");
  }
  return model;
}

export const VALID_BACKENDS = new Set([
  "claude",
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

/** 执行引擎：null / 空字符串表示清除覆盖（跟随全局）；其余须在已支持引擎列表中。 */
export function validateBackend(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new AdminError("backend 必须是字符串或 null");
  }
  const backend = value.trim();
  if (!backend) return null;
  if (!VALID_BACKENDS.has(backend)) {
    throw new AdminError(`backend 只能是 ${[...VALID_BACKENDS].join(" / ")}`);
  }
  return backend;
}

/** 用户 ID：1–128 个字符，不允许控制字符。 */
export function isValidUserId(userId) {
  if (typeof userId !== "string") return false;
  if (userId.length < 1 || userId.length > 128) return false;
  return !/[\u0000-\u001f\u007f]/.test(userId);
}

/** 校验请求补丁；只接受这些字段，避免误改全局配置。 */
export function validatePolicyPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new AdminError("请求体必须是 JSON 对象");
  }
  const allowedKeys = new Set([
    "allowed",
    "tier",
    "network",
    "dailyReplies",
    "dailyTokens",
    "model",
    "backend",
    "douyinComments",
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new AdminError(`不支持的字段：${key}（后台只允许修改用户级权限）`);
    }
  }
  if (!Object.keys(patch).length) {
    throw new AdminError("没有需要修改的字段");
  }
  const out = {};
  if ("allowed" in patch) {
    if (typeof patch.allowed !== "boolean") throw new AdminError("allowed 必须是布尔值");
    out.allowed = patch.allowed;
  }
  if ("tier" in patch) {
    if (patch.tier !== "trusted" && patch.tier !== "sandbox") {
      throw new AdminError("tier 只能是 trusted 或 sandbox");
    }
    out.tier = patch.tier;
  }
  if ("network" in patch) {
    if (patch.network !== "gateway" && patch.network !== "open") {
      throw new AdminError("network 只能是 gateway 或 open");
    }
    out.network = patch.network;
  }
  for (const key of ["dailyReplies", "dailyTokens"]) {
    if (key in patch) {
      const n = patch[key];
      if (!Number.isInteger(n) || n < 0 || n > MAX_DAILY) {
        throw new AdminError(`${key} 必须是 0–${MAX_DAILY} 的整数（0 表示不限）`);
      }
      out[key] = n;
    }
  }
  if ("model" in patch) {
    out.model = validateModelName(patch.model);
  }
  if ("backend" in patch) {
    out.backend = validateBackend(patch.backend);
  }
  if ("douyinComments" in patch) {
    if (typeof patch.douyinComments !== "boolean") {
      throw new AdminError("douyinComments 必须是布尔值");
    }
    out.douyinComments = patch.douyinComments;
  }
  return out;
}

/** 读配置；解析失败返回空对象（只用于只读展示）。 */
export function readConfig(configPath = CONFIG_PATH) {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 读配置；失败时抛出可读错误（写操作必须基于完整配置）。 */
export function readConfigStrict(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new AdminError(
      `读取 config.json 失败：${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("根节点不是对象");
    }
    return parsed;
  } catch (err) {
    throw new AdminError(
      `config.json 不是合法 JSON，已拒绝写入：${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }
}

/**
 * 配置里出现过的用户 ID（白名单 + 信任名单 + 个人策略）。
 * 用于用户表展示「已配置但区间内没说话」的沉默用户。
 */
export function collectConfiguredIds(config) {
  const ids = new Set();
  for (const id of config?.allowedUsers || []) ids.add(id);
  for (const id of config?.trustedUsers || []) ids.add(id);
  for (const id of Object.keys(config?.userPolicies || {})) ids.add(id);
  return [...ids];
}

/** 按运行时的合并规则计算某个用户的实际权限。 */
export function effectivePolicy(config, userId) {
  const defaults = config?.defaultPolicy && typeof config.defaultPolicy === "object"
    ? config.defaultPolicy
    : {};
  const personal = config?.userPolicies?.[userId] && typeof config.userPolicies[userId] === "object"
    ? config.userPolicies[userId]
    : {};
  const merged = { ...defaults, ...personal };
  const allowedUsers = Array.isArray(config?.allowedUsers) ? config.allowedUsers : [];
  const trustedUsers = Array.isArray(config?.trustedUsers) ? config.trustedUsers : [];

  // 与 index.ts 一致：trustedUsers 命中即 trusted；否则看合并后的 tier
  const tier = trustedUsers.includes(userId)
    ? "trusted"
    : merged.tier === "trusted"
      ? "trusted"
      : "sandbox";
  const sandboxMode = config?.sandboxMode !== false;
  const model = typeof merged.model === "string" && merged.model.trim()
    ? merged.model.trim()
    : null;
  const effectiveMode = sandboxMode && tier !== "trusted" ? "sandbox" : "local";
  const cfgBackend =
    typeof config?.localBackend === "string" && VALID_BACKENDS.has(config.localBackend)
      ? config.localBackend
      : "claude";
  const backend =
    typeof merged.backend === "string" && VALID_BACKENDS.has(merged.backend)
      ? merged.backend
      : effectiveMode === "local"
        ? cfgBackend
        : "claude";

  return {
    allowed: allowedUsers.length === 0 || allowedUsers.includes(userId),
    tier,
    network: merged.network === "open" ? "open" : "gateway",
    dailyReplies: Number.isFinite(Number(merged.dailyReplies)) ? Number(merged.dailyReplies) : 0,
    dailyTokens: Number.isFinite(Number(merged.dailyTokens)) ? Number(merged.dailyTokens) : 0,
    effectiveMode,
    model,
    backend,
    // 抖音评论抓取：省略 = 开放，只有显式 false 才关闭
    douyinComments: merged.douyinComments !== false,
  };
}

/** 全局安全告警：后台顶部红色提示 + 权限页高风险清单。 */
export function securityWarnings(config) {
  const warnings = [];
  const allowedUsers = Array.isArray(config?.allowedUsers) ? config.allowedUsers : [];
  const trustedUsers = Array.isArray(config?.trustedUsers) ? config.trustedUsers : [];

  if (allowedUsers.length === 0) {
    warnings.push({
      code: "whitelist_open",
      level: "high",
      message: "白名单为空：任何加了这个 Bot 的人都能使用。",
    });
  }
  if (config?.sandboxMode === false) {
    warnings.push({
      code: "sandbox_mode_off",
      level: "high",
      message: "沙箱模式已关闭：所有非 trusted 用户也会直连本机，拥有整台电脑的读写权限。",
    });
  }
  if (config?.permissionMode === "bypassPermissions") {
    warnings.push({
      code: "bypass_permissions",
      level: "medium",
      message: "权限模式为 bypassPermissions：Claude Code 不询问任何操作，本机直连路径尤其危险。",
    });
  }
  if (config?.defaultPolicy?.tier === "trusted") {
    warnings.push({
      code: "default_tier_trusted",
      level: "high",
      message: "默认档位是 trusted：所有未单独配置的用户都会直连本机。",
    });
  }
  if (trustedUsers.length) {
    warnings.push({
      code: "trusted_users",
      level: "medium",
      message: `${trustedUsers.length} 个 trusted 用户可读写整台电脑。`,
      userIds: trustedUsers,
    });
  }
  const openUsers = collectConfiguredIds(config).filter(
    (id) => effectivePolicy(config, id).network === "open",
  );
  if (openUsers.length) {
    warnings.push({
      code: "open_network",
      level: "medium",
      message: `${openUsers.length} 个用户可以访问外网。`,
      userIds: openUsers,
    });
  }
  return warnings;
}

export function ensureConfigShape(cfg) {
  if (!Array.isArray(cfg.allowedUsers)) cfg.allowedUsers = [];
  if (!Array.isArray(cfg.trustedUsers)) cfg.trustedUsers = [];
  if (!cfg.userPolicies || typeof cfg.userPolicies !== "object" || Array.isArray(cfg.userPolicies)) {
    cfg.userPolicies = {};
  }
  if (!cfg.defaultPolicy || typeof cfg.defaultPolicy !== "object") {
    cfg.defaultPolicy = { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 };
  }
  return cfg;
}

export function appendAudit(telemetryDir, entry, now) {
  const file = path.join(telemetryDir, `admin-audit-${localMonthKey(now)}.jsonl`);
  fs.mkdirSync(telemetryDir, { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
}

export function backupConfig(configPath, telemetryDir, now) {
  if (!fs.existsSync(configPath)) return null;
  try {
    fs.copyFileSync(configPath, `${configPath}.bak`);
  } catch {
    /* .bak 只是方便人工回滚，失败不阻断主流程 */
  }
  const backupsDir = path.join(telemetryDir, "config-backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let file = path.join(backupsDir, `config-${stamp}.json`);
  let suffix = 1;
  while (fs.existsSync(file)) {
    file = path.join(backupsDir, `config-${stamp}-${suffix++}.json`);
  }
  fs.copyFileSync(configPath, file);
  return file;
}

export function writeConfigAtomic(configPath, cfg) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
}

function applyPatch(userId, patch, config) {
  const next = ensureConfigShape(structuredClone(config));
  const before = effectivePolicy(config, userId);
  const rawPersonal = config?.userPolicies?.[userId];
  const personalBefore =
    rawPersonal && typeof rawPersonal === "object" && !Array.isArray(rawPersonal)
      ? { ...rawPersonal }
      : {};
  const personal = { ...(next.userPolicies[userId] || {}) };

  let action = "user_policy_updated";

  if (patch.allowed === false) {
    action = "user_revoked";
    const idx = next.allowedUsers.indexOf(userId);
    // 空名单保护：移除最后一个白名单用户会让系统变成「所有人可用」
    if (idx >= 0 && next.allowedUsers.length === 1) {
      throw new AdminError(
        "白名单为空 = 所有人可用。请先添加其他用户，再移除最后一个授权用户。",
      );
    }
    if (idx >= 0) next.allowedUsers.splice(idx, 1);
    next.trustedUsers = next.trustedUsers.filter((x) => x !== userId);
    delete next.userPolicies[userId];
  } else {
    if (patch.allowed === true) {
      // 白名单本来是开放的（空），不能因为「授权一个人」而把其他人挡在外面
      if (next.allowedUsers.length > 0 && !next.allowedUsers.includes(userId)) {
        next.allowedUsers.push(userId);
      }
    }
    if (patch.tier !== undefined) {
      personal.tier = patch.tier;
      next.trustedUsers = next.trustedUsers.filter((x) => x !== userId);
      if (patch.tier === "trusted") next.trustedUsers.push(userId);
    }
    if (patch.network !== undefined) personal.network = patch.network;
    if (patch.dailyReplies !== undefined) personal.dailyReplies = patch.dailyReplies;
    if (patch.dailyTokens !== undefined) personal.dailyTokens = patch.dailyTokens;
    if (patch.model !== undefined) {
      if (patch.model === null) delete personal.model;
      else personal.model = patch.model;
    }
    if (patch.backend !== undefined) {
      if (patch.backend === null) delete personal.backend;
      else personal.backend = patch.backend;
    }
    if (patch.douyinComments !== undefined) {
      personal.douyinComments = patch.douyinComments;
    }

    if (Object.keys(personal).length) next.userPolicies[userId] = personal;
    else delete next.userPolicies[userId];
  }

  return {
    next,
    before,
    after: effectivePolicy(next, userId),
    action,
    personal,
    personalBefore,
  };
}

/**
 * 只比较模型覆盖本身：其他字段沿用原有“生效值不变就不写盘”的语义；
 * 模型覆盖值等于默认值时，清除它不会改变生效值，但配置仍需更新。
 */
function modelOverrideOf(personal) {
  const value = personal && typeof personal === "object" ? personal.model : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function backendOverrideOf(personal) {
  const value = personal && typeof personal === "object" ? personal.backend : null;
  return typeof value === "string" && VALID_BACKENDS.has(value) ? value : null;
}

function doUpdateUserPolicy(userId, patch, opts) {
  const {
    configPath = CONFIG_PATH,
    telemetryDir = TELEMETRY_DIR,
    actor = "local-admin",
    sourceIp = "127.0.0.1",
    now = new Date(),
  } = opts;

  if (!isValidUserId(userId)) {
    throw new AdminError("用户 ID 不合法（长度 1–128，不能含控制字符）");
  }
  const cleanPatch = validatePolicyPatch(patch);
  const config = readConfigStrict(configPath);
  const { next, before, after, action, personal, personalBefore } = applyPatch(
    userId,
    cleanPatch,
    config,
  );

  // 只改模型/引擎覆盖时 effectivePolicy 可能不变（个人覆盖值刚好等于默认值），
  // 所以还要比较覆盖本身，确保“清除覆盖”一定会落盘。
  if (
    JSON.stringify(before) === JSON.stringify(after) &&
    modelOverrideOf(personalBefore) === modelOverrideOf(personal) &&
    backendOverrideOf(personalBefore) === backendOverrideOf(personal)
  ) {
    return { changed: false, userId, before, after };
  }

  const entry = {
    ts: now.toISOString(),
    actor,
    action,
    userId,
    before,
    after,
    patch: cleanPatch,
    sourceIp,
  };

  // 先写审计：审计失败就不允许改配置（不允许无审计的权限变更）
  try {
    appendAudit(telemetryDir, entry, now);
  } catch (err) {
    throw new AdminError(
      `审计日志写入失败，已中止权限修改：${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }

  backupConfig(configPath, telemetryDir, now);
  writeConfigAtomic(configPath, next);

  return {
    changed: true,
    userId,
    before,
    after,
    audit: entry,
    personal,
  };
}

// 所有写操作串行化：后台并发保存不会互相覆盖
let writeChain = Promise.resolve();
const writeContext = new AsyncLocalStorage();

/**
 * 串行执行一个单文件写入动作。
 *
 * 必须保持短临界区：只包住“读-改-写”一个文件；Docker、目录删除等慢操作放在锁外。
 * 不支持嵌套：在写入动作里再次调用 withStateWrite 会直接拒绝，避免死锁。
 */
export function withStateWrite(fn) {
  if (writeContext.getStore()) {
    return Promise.reject(new AdminError("写入操作不可嵌套调用", 500));
  }
  const run = writeChain.then(() => writeContext.run(true, fn));
  writeChain = run.catch(() => {});
  return run;
}

/** 修改一个用户的权限（校验 + 审计 + 备份 + 原子写）。 */
export function updateUserPolicy(userId, patch, opts = {}) {
  return withStateWrite(() => doUpdateUserPolicy(userId, patch, opts));
}

function doUpdateDefaultModel(body, opts) {
  const {
    configPath = CONFIG_PATH,
    telemetryDir = TELEMETRY_DIR,
    actor = "local-admin",
    sourceIp = "127.0.0.1",
    now = new Date(),
  } = opts;

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AdminError("请求体必须是 JSON 对象");
  }
  for (const key of Object.keys(body)) {
    if (key !== "model") throw new AdminError(`不支持的字段：${key}`);
  }
  if (!("model" in body)) throw new AdminError("缺少 model 字段");
  const nextModel = validateModelName(body.model);

  const config = readConfigStrict(configPath);
  const next = ensureConfigShape(structuredClone(config));
  const beforeModel =
    typeof config.defaultPolicy?.model === "string" && config.defaultPolicy.model.trim()
      ? config.defaultPolicy.model.trim()
      : null;

  if (beforeModel === nextModel) {
    return { changed: false, before: { model: beforeModel }, after: { model: nextModel } };
  }

  if (nextModel === null) delete next.defaultPolicy.model;
  else next.defaultPolicy.model = nextModel;

  const entry = {
    ts: now.toISOString(),
    actor,
    action: "default_model_updated",
    userId: null,
    before: { model: beforeModel },
    after: { model: nextModel },
    patch: { model: nextModel },
    sourceIp,
  };

  try {
    appendAudit(telemetryDir, entry, now);
  } catch (err) {
    throw new AdminError(
      `审计日志写入失败，已中止模型修改：${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }

  backupConfig(configPath, telemetryDir, now);
  writeConfigAtomic(configPath, next);

  return { changed: true, before: { model: beforeModel }, after: { model: nextModel }, audit: entry };
}

/** 修改全局默认模型；null / 空字符串表示回退到各路径自己的默认值。 */
export function updateDefaultModel(body, opts = {}) {
  return withStateWrite(() => doUpdateDefaultModel(body, opts));
}

function doUpdateLocalBackend(body, opts) {
  const {
    configPath = CONFIG_PATH,
    telemetryDir = TELEMETRY_DIR,
    actor = "local-admin",
    sourceIp = "127.0.0.1",
    now = new Date(),
  } = opts;

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AdminError("请求体必须是 JSON 对象");
  }
  const allowedKeys = new Set(["localBackend", "antigravityModel"]);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) throw new AdminError(`不支持的字段：${key}`);
  }
  if (!("localBackend" in body) && !("antigravityModel" in body)) {
    throw new AdminError("缺少 localBackend 或 antigravityModel 字段");
  }

  let nextBackend;
  if ("localBackend" in body) {
    if (typeof body.localBackend !== "string" || !VALID_BACKENDS.has(body.localBackend.trim())) {
      throw new AdminError(`localBackend 只能是 ${[...VALID_BACKENDS].join(" / ")}`);
    }
    nextBackend = body.localBackend.trim();
  }
  let nextAgyModel;
  let hasAgyModel = false;
  if ("antigravityModel" in body) {
    hasAgyModel = true;
    nextAgyModel = validateModelName(body.antigravityModel);
  }

  const config = readConfigStrict(configPath);
  const next = ensureConfigShape(structuredClone(config));
  const beforeBackend =
    typeof config.localBackend === "string" && VALID_BACKENDS.has(config.localBackend)
      ? config.localBackend
      : "claude";
  const beforeAgyModel =
    typeof config.antigravityModel === "string" && config.antigravityModel.trim()
      ? config.antigravityModel.trim()
      : "gemini-4-neon-medium";

  const finalBackend = nextBackend ?? beforeBackend;
  const finalAgyModel = hasAgyModel ? (nextAgyModel || "gemini-4-neon-medium") : beforeAgyModel;

  if (beforeBackend === finalBackend && beforeAgyModel === finalAgyModel) {
    return {
      changed: false,
      before: { localBackend: beforeBackend, antigravityModel: beforeAgyModel },
      after: { localBackend: finalBackend, antigravityModel: finalAgyModel },
    };
  }

  next.localBackend = finalBackend;
  if (hasAgyModel) {
    next.antigravityModel = finalAgyModel;
  }

  const entry = {
    ts: now.toISOString(),
    actor,
    action: "local_backend_updated",
    userId: null,
    before: { localBackend: beforeBackend, antigravityModel: beforeAgyModel },
    after: { localBackend: finalBackend, antigravityModel: finalAgyModel },
    patch: {
      ...(nextBackend !== undefined ? { localBackend: finalBackend } : {}),
      ...(hasAgyModel ? { antigravityModel: finalAgyModel } : {}),
    },
    sourceIp,
  };

  try {
    appendAudit(telemetryDir, entry, now);
  } catch (err) {
    throw new AdminError(
      `审计日志写入失败，已中止引擎切换：${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }

  backupConfig(configPath, telemetryDir, now);
  writeConfigAtomic(configPath, next);

  return {
    changed: true,
    before: { localBackend: beforeBackend, antigravityModel: beforeAgyModel },
    after: { localBackend: finalBackend, antigravityModel: finalAgyModel },
    audit: entry,
  };
}

/** 修改全局本机直连执行引擎（claude / antigravity）及 Antigravity 默认模型。 */
export function updateLocalBackend(body, opts = {}) {
  return withStateWrite(() => doUpdateLocalBackend(body, opts));
}

/** 读取全部管理审计，按时间倒序。 */
export function readAudit({ telemetryDir = TELEMETRY_DIR, limit = 50 } = {}) {
  let files = [];
  try {
    files = fs
      .readdirSync(telemetryDir)
      .filter((f) => AUDIT_FILE_RE.test(f))
      .sort();
  } catch {
    return [];
  }
  const entries = [];
  for (const file of files) {
    try {
      const lines = fs.readFileSync(path.join(telemetryDir, file), "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          /* 跳过坏行 */
        }
      }
    } catch {
      /* 跳过坏文件 */
    }
  }
  entries.sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
  return entries.slice(0, Math.max(1, Math.min(Number(limit) || 50, 500)));
}
