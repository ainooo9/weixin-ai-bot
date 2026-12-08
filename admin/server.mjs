/**
 * 本机后台服务：127.0.0.1:8787
 *
 * 安全边界（仅本机访问）：
 *   - 只绑定 127.0.0.1，不监听公网；
 *   - 校验 Host（防 DNS rebinding）与 Origin（防本机浏览器 CSRF）；
 *   - 写接口只接受 application/json，请求体上限 64KB；
 *   - 前端静态页带 CSP，动态内容一律 textContent 写入；
 *   - 不返回凭证、聊天正文；错误不泄露堆栈。
 *
 * 启动：node admin/server.mjs（或 admin/启动后台.bat）
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONFIG_PATH,
  HEARTBEAT_PATH,
  REJECTED_LOG_PATH,
  SANDBOX_DIR,
  STATE_DIR,
  TELEMETRY_DIR,
  USER_MAP_PATH,
  dayKeysForRange,
  localDayKey,
  normalizeRange,
} from "./lib/paths.mjs";
import {
  buildUserRows,
  filterEvents,
  firstSeenMap,
  hourMatrix,
  isTestUser,
  loadEventsRange,
  readRejectedLog,
  readUsageLedger,
  summarize,
  timeseries,
  userDailySeries,
} from "./lib/events.mjs";
import {
  AdminError,
  VALID_BACKENDS,
  readAudit,
  readConfig,
  securityWarnings,
  updateDefaultModel,
  updateLocalBackend,
  updateUserPolicy,
} from "./lib/policy-store.mjs";
import { loadUserMap } from "./lib/sandbox-id.mjs";
import { buildHealth } from "./lib/health.mjs";
import {
  buildDisplayNameMap,
  readDeletedUsers,
  readDisplayNameMap,
  readProfiles,
  resolveDisplayName,
  sanitizeDisplayName,
  updateUserProfile,
} from "./lib/profiles.mjs";
import { readAccountsTolerant } from "./lib/accounts-store.mjs";
import { buildDeletionPreview, deleteUser, deleteUserAccess } from "./lib/user-delete.mjs";
import { readJsonStrict } from "./lib/json-file.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.join(HERE, "public");
const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function hostnameOf(hostHeader) {
  const h = String(hostHeader || "").toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end >= 0 ? h.slice(0, end + 1) : h;
  }
  return h.split(":")[0];
}

function originAllowed(origin) {
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && ALLOWED_HOSTNAMES.has(u.hostname);
  } catch {
    return false;
  }
}

function applyBaseHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  applyBaseHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

function sendOk(res, data) {
  sendJson(res, 200, { ok: true, data });
}

function sendError(res, err) {
  if (err instanceof HttpError || err instanceof AdminError) {
    sendJson(res, err.status || 400, { ok: false, error: err.message });
    return;
  }
  console.error("[admin] 未处理的错误:", err);
  sendJson(res, 500, { ok: false, error: "服务器内部错误，请查看后台日志。" });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, "请求体超过 64KB 上限"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        reject(new HttpError(400, "请求体为空"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "请求体不是合法 JSON"));
      }
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function assertJsonContentType(req) {
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (!type.startsWith("application/json")) {
    throw new HttpError(415, "写接口只接受 application/json");
  }
}

function csvEscape(value) {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 备注名/标签等自由文本：防止以 = + - @ 开头被表格软件当公式执行。 */
function csvText(value) {
  const s = value === null || value === undefined ? "" : String(value);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

function toCsv(headers, rows) {
  const lines = [headers.join(",")];
  for (const row of rows) lines.push(row.map(csvEscape).join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}

function safeConfig(config) {
  return {
    model: config.model ?? null,
    defaultModel: config.defaultPolicy?.model ?? null,
    localModel: config.model ?? null,
    localBackend:
      typeof config.localBackend === "string" && VALID_BACKENDS.has(config.localBackend)
        ? config.localBackend
        : "claude",
    antigravityModel: config.antigravityModel || "gemini-4-neon-medium",
    grokModel: config.grokModel || "grok-4.7-build-fast",
    grokReasoningEffort: config.grokReasoningEffort || "medium",
    maxTurns: config.maxTurns ?? null,
    multiTurn: config.multiTurn !== false,
    permissionMode: config.permissionMode ?? null,
    sandboxMode: config.sandboxMode !== false,
    cwd: config.cwd ?? null,
    systemPromptSet: Boolean(config.systemPrompt),
    allowedUsersCount: Array.isArray(config.allowedUsers) ? config.allowedUsers.length : 0,
    trustedUsers: Array.isArray(config.trustedUsers) ? config.trustedUsers : [],
    defaultPolicy: config.defaultPolicy && typeof config.defaultPolicy === "object"
      ? config.defaultPolicy
      : null,
    userPoliciesCount:
      config.userPolicies && typeof config.userPolicies === "object"
        ? Object.keys(config.userPolicies).length
        : 0,
    warnings: securityWarnings(config),
  };
}

function labelOf(labels, userId) {
  if (!userId || !Object.prototype.hasOwnProperty.call(labels, userId)) return "";
  return labels[userId];
}

/** 给事件/审计条目补当前备注名；返回新对象，不修改事件缓存。 */
function withDisplayName(item, labels) {
  if (!item || typeof item !== "object") return item;
  const current = labelOf(labels, item.userId);
  const existing = sanitizeDisplayName(item.displayName);
  return { ...item, displayName: current || existing };
}

/**
 * 待重启列表：只有 PID 变化或删除后出现 bot_started 才算重启完成。
 * 仅心跳时间变新不算（旧进程照常每 15 秒写心跳）。
 */
function pendingRestartItems(deletedUsers, heartbeat, events, profiles = {}) {
  const items = [];
  for (const [userId, tombstone] of Object.entries(deletedUsers || {})) {
    if (!tombstone || tombstone.restartRequired !== true) continue;
    const deletedAt = typeof tombstone.deletedAt === "string" ? tombstone.deletedAt : null;
    if (!deletedAt) continue;
    const deletedMs = Date.parse(deletedAt);
    if (!Number.isFinite(deletedMs)) continue;

    const startedAfter = events.some(
      (e) => e && e.type === "bot_started" && Date.parse(e.ts) > deletedMs,
    );
    if (startedAfter) continue;

    const storedPid = Number.isFinite(Number(tombstone.heartbeatPidAtDelete))
      ? Number(tombstone.heartbeatPidAtDelete)
      : null;
    const hbPid = Number.isFinite(Number(heartbeat?.pid)) ? Number(heartbeat.pid) : null;
    const hbMs = Date.parse(heartbeat?.ts || "");
    if (storedPid !== null) {
      if (hbPid !== null && hbPid !== storedPid) continue;
    } else if (hbPid !== null && Number.isFinite(hbMs) && hbMs > deletedMs) {
      continue;
    }

    items.push({
      userId,
      displayName: resolveDisplayName(profiles[userId], tombstone),
      deletedAt,
      accountIds: Array.isArray(tombstone.cleanup?.removedAccountIds)
        ? tombstone.cleanup.removedAccountIds
        : [],
    });
  }
  return items;
}

function pendingRestartSummary(items) {
  if (!items.length) return null;
  const accountIds = [...new Set(items.flatMap((item) => item.accountIds))];
  const deletedAt = items
    .map((item) => item.deletedAt)
    .sort()
    .pop();
  return {
    count: items.length,
    userIds: items.map((item) => item.userId),
    displayNames: items.map((item) => item.displayName || ""),
    accountIds,
    deletedAt,
    reason: "已移除附加 Bot 账号，需要重启 Bot 才会停止这些账号轮询。",
  };
}

/**
 * 创建后台 HTTP 服务。所有目录可注入，便于测试用临时目录。
 */
export function createAdminServer(options = {}) {
  const stateDir = options.stateDir || STATE_DIR;
  const sandboxDir = options.sandboxDir || SANDBOX_DIR;
  const telemetryDir = options.telemetryDir || path.join(stateDir, "telemetry");
  const configPath = options.configPath || path.join(stateDir, "config.json");
  const userMapPath = options.userMapPath || path.join(stateDir, "user-map.json");
  const heartbeatPath = options.heartbeatPath || path.join(telemetryDir, "heartbeat.json");
  const rejectedLogPath = options.rejectedLogPath || path.join(stateDir, "rejected-users.log");
  const profilesPath = options.profilesPath || path.join(stateDir, "user-profiles.json");
  const deletedUsersPath = options.deletedUsersPath || path.join(stateDir, "deleted-users.json");
  const accountsPath = options.accountsPath || path.join(stateDir, "accounts.json");
  const credentialsPath = options.credentialsPath || path.join(stateDir, "credentials.json");
  const publicDir = options.publicDir || DEFAULT_PUBLIC_DIR;
  const now = options.now || (() => new Date());
  const runDocker = options.runDocker;

  const deleteCtx = {
    stateDir,
    sandboxDir,
    telemetryDir,
    configPath,
    userMapPath,
    heartbeatPath,
    profilesPath,
    deletedUsersPath,
    accountsPath,
    credentialsPath,
    runDocker,
  };

  function readHeartbeat() {
    try {
      const data = readJsonStrict(heartbeatPath, null);
      return data && typeof data === "object" && !Array.isArray(data) ? data : null;
    } catch {
      return null;
    }
  }

  /** 已彻底删除（tombstone 存在且未重新加入）的 ID 不允许再编辑资料。 */
  function isDeletedIdentity(userId) {
    const tombstone = readDeletedUsers(deletedUsersPath).users[userId];
    if (!tombstone) return false;
    const config = readConfig(configPath);
    const aliases =
      config.identityAliases && typeof config.identityAliases === "object" &&
      !Array.isArray(config.identityAliases)
        ? config.identityAliases
        : {};
    const accounts = readAccountsTolerant(accountsPath).accounts;
    return !(
      (Array.isArray(config.allowedUsers) && config.allowedUsers.includes(userId)) ||
      (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(userId)) ||
      Object.prototype.hasOwnProperty.call(config.userPolicies || {}, userId) ||
      Object.prototype.hasOwnProperty.call(aliases, userId) ||
      Object.values(aliases).includes(userId) ||
      accounts.some((entry) => entry && entry.userId === userId)
    );
  }

  function decodeUserId(raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, "用户 ID 编码不合法");
    }
  }

  function loadRange(range) {
    const current = now();
    const dayKeys = dayKeysForRange(range, current);
    const rawEvents = loadEventsRange(range, { dir: telemetryDir, now: current });
    const ignoredTestUsers = new Set(
      rawEvents.filter((e) => isTestUser(e.userId)).map((e) => e.userId),
    );
    const events = rawEvents.filter((e) => !isTestUser(e.userId));
    const firstSeen = firstSeenMap(telemetryDir);
    return { current, dayKeys, events, firstSeen, ignoredTest: ignoredTestUsers.size };
  }

  function loadUsers(range, { includeDeleted = false } = {}) {
    const { current, dayKeys, events, firstSeen, ignoredTest } = loadRange(range);
    const config = readConfig(configPath);
    const userMap = loadUserMap(userMapPath);
    const todayKey = localDayKey(current);
    const usageBySandbox = readUsageLedger(sandboxDir, todayKey);
    const profileStore = readProfiles(profilesPath);
    const deletedStore = readDeletedUsers(deletedUsersPath);
    const labels = buildDisplayNameMap(profileStore, deletedStore);
    const accountsResult = readAccountsTolerant(accountsPath);
    const extraIds = [
      ...new Set([...Object.keys(profileStore.users), ...Object.keys(deletedStore.users)]),
    ];
    const allRows = buildUserRows(events, {
      config,
      userMap,
      usageBySandbox,
      firstSeen,
      todayKey,
      dayKeys,
      profiles: profileStore.users,
      deletedUsers: deletedStore.users,
      accounts: accountsResult.accounts,
      extraIds,
    });
    const deletedRows = allRows.filter((row) => row.deleted);
    const rows = includeDeleted ? allRows : allRows.filter((row) => !row.deleted);
    const pendingRestart = pendingRestartItems(
      deletedStore.users,
      readHeartbeat(),
      events,
      profileStore.users,
    );
    return {
      config,
      rows,
      allRows,
      events,
      dayKeys,
      current,
      todayKey,
      ignoredTest,
      profiles: profileStore.users,
      deletedUsers: deletedStore.users,
      labels,
      deletedCount: deletedRows.length,
      deletedIds: new Set(deletedRows.map((row) => row.userId)),
      pendingRestart,
    };
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new HttpError(405, "静态资源只支持 GET");
    }
    const entry = STATIC_FILES.get(pathname);
    if (!entry) throw new HttpError(404, "页面不存在");
    const [file, type] = entry;
    let body;
    try {
      body = fs.readFileSync(path.join(publicDir, file));
    } catch {
      throw new HttpError(404, `缺少前端文件：${file}`);
    }
    applyBaseHeaders(res);
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "no-cache");
    if (type.startsWith("text/html")) res.setHeader("Content-Security-Policy", CSP);
    res.statusCode = 200;
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function handleApi(req, res, pathname, searchParams) {
    const parts = pathname.split("/").filter(Boolean); // ["api", ...]
    const route = parts[1] || "";

    if (route === "overview") {
      const range = normalizeRange(searchParams.get("range"));
      const { current, dayKeys, events, firstSeen, ignoredTest } = loadRange(range);
      const summary = summarize(events, { dayKeys, firstSeen });
      sendOk(res, { range, generatedAt: current.toISOString(), ignoredTestUsers: ignoredTest, ...summary });
      return;
    }

    if (route === "timeseries") {
      const range = normalizeRange(searchParams.get("range") || "7d");
      const { dayKeys, events } = loadRange(range);
      sendOk(res, { range, days: timeseries(events, dayKeys) });
      return;
    }

    if (route === "hours") {
      const range = normalizeRange(searchParams.get("range") || "7d");
      const { events } = loadRange(range);
      sendOk(res, { range, ...hourMatrix(events) });
      return;
    }

    if (route === "users" && parts.length === 2) {
      const range = normalizeRange(searchParams.get("range"));
      const includeDeleted = searchParams.get("includeDeleted") === "1";
      const { rows, current, ignoredTest, deletedCount, pendingRestart } = loadUsers(range, {
        includeDeleted,
      });
      sendOk(res, {
        range,
        includeDeleted,
        generatedAt: current.toISOString(),
        summary: {
          total: rows.length,
          configured: rows.filter((r) => r.configured).length,
          unconfigured: rows.filter((r) => !r.configured && !r.deleted).length,
          active: rows.filter((r) => !r.deleted && r.messages > 0).length,
          silent: rows.filter((r) => r.silent).length,
          deleted: deletedCount,
          pendingRestart: pendingRestartSummary(pendingRestart),
          ignoredTest,
        },
        users: rows,
      });
      return;
    }

    if (route === "users" && parts.length >= 3) {
      if (parts.length > 4) throw new HttpError(404, "接口不存在");
      const userId = decodeUserId(parts[2]);
      const sub = parts[3] || null;

      if (sub === "profile") {
        if (req.method !== "PUT") throw new HttpError(405, "资料接口只支持 PUT");
        assertJsonContentType(req);
        if (isDeletedIdentity(userId)) {
          throw new HttpError(409, "已删除用户不能编辑资料；如需恢复请先重新加入白名单。");
        }
        const body = await readJsonBody(req);
        const result = await updateUserProfile(userId, body, {
          profilesPath,
          telemetryDir,
          actor: "local-admin",
          sourceIp: req.socket.remoteAddress || "127.0.0.1",
          now: now(),
        });
        sendOk(res, result);
        return;
      }

      if (sub === "deletion-preview") {
        if (req.method !== "GET") throw new HttpError(405, "删除预览只支持 GET");
        const preview = await buildDeletionPreview(userId, {
          ...deleteCtx,
          now: () => now(),
        });
        sendOk(res, preview);
        return;
      }

      if (sub === "access") {
        if (req.method !== "DELETE") throw new HttpError(405, "移除权限只支持 DELETE");
        assertJsonContentType(req);
        const body = await readJsonBody(req);
        if (body?.confirm !== true) throw new HttpError(400, "移除权限需要 confirm: true");
        const result = await deleteUserAccess(userId, {
          ...deleteCtx,
          actor: "local-admin",
          sourceIp: req.socket.remoteAddress || "127.0.0.1",
          now: now(),
        });
        sendOk(res, result);
        return;
      }

      if (sub === "policy" || sub === null) {
        if (req.method === "GET" && sub === null) {
          const { rows, events, dayKeys, current, deletedUsers, labels } = loadUsers("30d", {
            includeDeleted: true,
          });
          const row = rows.find((r) => r.userId === userId);
          if (!row) throw new HttpError(404, "没有这个用户的事件或配置");
          const daily = userDailySeries(events, userId, dayKeys);
          const recent = filterEvents(events, { userId, limit: 50 }).map((event) =>
            withDisplayName(event, labels),
          );
          const audits = readAudit({ telemetryDir, limit: 500 })
            .filter((a) => a.userId === userId)
            .slice(0, 20)
            .map((entry) => withDisplayName(entry, labels));
          sendOk(res, {
            generatedAt: current.toISOString(),
            user: row,
            deletion: deletedUsers[userId] || null,
            daily,
            recent,
            audits,
          });
          return;
        }
        if (req.method === "PUT") {
          assertJsonContentType(req);
          const body = await readJsonBody(req);
          const result = await updateUserPolicy(userId, body, {
            configPath,
            telemetryDir,
            actor: "local-admin",
            sourceIp: req.socket.remoteAddress || "127.0.0.1",
            now: now(),
          });
          sendOk(res, result);
          return;
        }
        if (req.method === "DELETE" && sub === null) {
          assertJsonContentType(req);
          const body = await readJsonBody(req);
          const result = await deleteUser(userId, body, {
            ...deleteCtx,
            actor: "local-admin",
            sourceIp: req.socket.remoteAddress || "127.0.0.1",
            now: () => now(),
          });
          sendOk(res, result);
          return;
        }
        throw new HttpError(405, "权限接口只支持 GET / PUT");
      }

      throw new HttpError(404, "接口不存在");
    }

    if (route === "permissions") {
      const { config, rows, events, deletedIds, labels } = loadUsers("30d");
      const warnings = securityWarnings(config);
      const configuredRows = rows.filter((r) => r.configured);

      const utilization = configuredRows.map((row) => {
        const replies = row.today.quotaReplies ?? row.today.completed;
        const tokens =
          row.today.quotaTokens ??
          row.today.tokens.input +
            row.today.tokens.output +
            row.today.tokens.cacheRead +
            row.today.tokens.cacheWrite;
        return {
          userId: row.userId,
          displayName: row.displayName,
          sandboxId: row.sandboxId,
          tier: row.tier,
          network: row.network,
          effectiveMode: row.effectiveMode,
          allowed: row.allowed,
          dailyReplies: row.dailyReplies,
          dailyTokens: row.dailyTokens,
          douyinComments: row.douyinComments,
          replies,
          tokens,
          replyPct: row.dailyReplies > 0 ? Math.round((replies / row.dailyReplies) * 1000) / 10 : null,
          tokenPct: row.dailyTokens > 0 ? Math.round((tokens / row.dailyTokens) * 1000) / 10 : null,
        };
      });

      const highRisk = [];
      for (const row of configuredRows) {
        if (row.tier === "trusted") {
          highRisk.push({
            type: "trusted",
            userId: row.userId,
            displayName: row.displayName,
            detail: "直连本机，可读写整台电脑",
          });
        }
        if (row.network === "open") {
          highRisk.push({
            type: "open_network",
            userId: row.userId,
            displayName: row.displayName,
            detail: "可访问外网",
          });
        }
        if (row.dailyReplies === 0 && row.dailyTokens === 0) {
          highRisk.push({
            type: "unlimited",
            userId: row.userId,
            displayName: row.displayName,
            detail: "每日次数与 token 均不限",
          });
        }
        if (row.effectiveMode === "local" && row.tier !== "trusted") {
          highRisk.push({
            type: "local_non_trusted",
            userId: row.userId,
            displayName: row.displayName,
            detail: "沙箱模式关闭，实际直连本机",
          });
        }
      }

      // 被拒用户：事件与旧版 rejected-users.log 去重合并
      const eventBlocked = new Map();
      for (const e of events) {
        if (e.type !== "message_blocked" || !e.userId) continue;
        const prev = eventBlocked.get(e.userId) || { attempts: 0, lastTs: null };
        prev.attempts++;
        if (e.ts && (!prev.lastTs || String(e.ts) > prev.lastTs)) prev.lastTs = String(e.ts);
        eventBlocked.set(e.userId, prev);
      }
      const blocked = new Map();
      for (const item of readRejectedLog(rejectedLogPath, 200)) {
        blocked.set(item.userId, {
          userId: item.userId,
          attempts: item.count,
          lastTs: item.lastTs,
          source: "log",
        });
      }
      for (const [userId, info] of eventBlocked) {
        const existing = blocked.get(userId);
        if (existing) {
          blocked.set(userId, {
            userId,
            attempts: info.attempts,
            lastTs:
              existing.lastTs && info.lastTs && existing.lastTs > info.lastTs
                ? existing.lastTs
                : info.lastTs || existing.lastTs,
            source: "both",
          });
        } else {
          blocked.set(userId, {
            userId,
            attempts: info.attempts,
            lastTs: info.lastTs,
            source: "event",
          });
        }
      }

      sendOk(res, {
        warnings,
        sandboxMode: config.sandboxMode !== false,
        permissionMode: config.permissionMode ?? null,
        whitelistOpen: !Array.isArray(config.allowedUsers) || config.allowedUsers.length === 0,
        distributions: {
          tier: {
            trusted: configuredRows.filter((r) => r.tier === "trusted").length,
            sandbox: configuredRows.filter((r) => r.tier !== "trusted").length,
          },
          network: {
            gateway: configuredRows.filter((r) => r.network === "gateway").length,
            open: configuredRows.filter((r) => r.network === "open").length,
          },
          effectiveMode: {
            sandbox: configuredRows.filter((r) => r.effectiveMode === "sandbox").length,
            local: configuredRows.filter((r) => r.effectiveMode === "local").length,
          },
        },
        utilization,
        highRisk,
        labels,
        blocked: [...blocked.values()]
          .filter((item) => !deletedIds.has(item.userId))
          .sort((a, b) => String(b.lastTs || "").localeCompare(String(a.lastTs || "")))
          .map((item) => withDisplayName(item, labels)),
      });
      return;
    }

    if (route === "events") {
      const limit = Number(searchParams.get("limit")) || 100;
      const userId = searchParams.get("userId") || "";
      const type = searchParams.get("type") || "";
      const since = searchParams.get("since") || "";
      const { events } = loadRange("30d");
      const labels = readDisplayNameMap({ profilesPath, deletedUsersPath });
      const feed = filterEvents(events, { userId, type, since, limit: 500 });
      const audits = readAudit({ telemetryDir, limit: 500 }).map((a) => ({
        ...a,
        v: 1,
        ts: a.ts,
        type: "admin_config_changed",
        userId: a.userId,
        actor: a.actor,
        action: a.action,
        before: a.before,
        after: a.after,
        sourceIp: a.sourceIp,
      }));
      const filteredAudits = audits.filter(
        (a) =>
          (!userId || a.userId === userId) &&
          (!type || a.type === type) &&
          (!since || Date.parse(a.ts) >= Date.parse(since)),
      );
      const merged = [...feed, ...filteredAudits]
        .sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")))
        .slice(0, Math.max(1, Math.min(limit, 500)))
        .map((item) => withDisplayName(item, labels));
      sendOk(res, { events: merged });
      return;
    }

    if (route === "health") {
      const health = await buildHealth({
        stateDir,
        telemetryDir,
        sandboxDir,
        heartbeatPath,
        configPath,
      });
      sendOk(res, health);
      return;
    }

    if (route === "audit") {
      const limit = Number(searchParams.get("limit")) || 50;
      const labels = readDisplayNameMap({ profilesPath, deletedUsersPath });
      sendOk(res, {
        audit: readAudit({ telemetryDir, limit }).map((entry) =>
          withDisplayName(entry, labels),
        ),
      });
      return;
    }

    if (route === "config" && parts.length >= 3) {
      if (parts.length === 3 && parts[2] === "default-model") {
        if (req.method !== "PUT") throw new HttpError(405, "默认模型接口只支持 PUT");
        assertJsonContentType(req);
        const body = await readJsonBody(req);
        const result = await updateDefaultModel(body, {
          configPath,
          telemetryDir,
          actor: "local-admin",
          sourceIp: req.socket.remoteAddress || "127.0.0.1",
          now: now(),
        });
        sendOk(res, result);
        return;
      }
      if (parts.length === 3 && parts[2] === "local-backend") {
        if (req.method !== "PUT") throw new HttpError(405, "直连引擎接口只支持 PUT");
        assertJsonContentType(req);
        const body = await readJsonBody(req);
        const result = await updateLocalBackend(body, {
          configPath,
          telemetryDir,
          actor: "local-admin",
          sourceIp: req.socket.remoteAddress || "127.0.0.1",
          now: now(),
        });
        sendOk(res, result);
        return;
      }
      throw new HttpError(404, "接口不存在");
    }

    if (route === "config") {
      sendOk(res, safeConfig(readConfig(configPath)));
      return;
    }

    if (route === "channels") {
      const hasWechat = fs.existsSync(path.join(stateDir, "credentials.json"));
      const tgToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
      const tgUser = (process.env.TELEGRAM_BOT_USERNAME || "").trim().replace(/^@/, "");
      const fsAppId = (process.env.FEISHU_APP_ID || "").trim();
      const fsSecret = (process.env.FEISHU_APP_SECRET || "").trim();
      const qqUrl = (process.env.QQ_BOT_QR_URL || "").trim();
      const isOk = (v) => Boolean(v) && !/^(?:replace_with|your[_-]|xxx+)/i.test(v);
      sendOk(res, {
        channels: [
          { platform: "wechat", name: "微信", enabled: hasWechat },
          {
            platform: "telegram",
            name: "Telegram",
            enabled: isOk(tgToken),
            handle: tgUser ? `@${tgUser}` : null,
          },
          {
            platform: "feishu",
            name: "飞书",
            enabled: isOk(fsAppId) && isOk(fsSecret),
            handle: process.env.FEISHU_BOT_NAME?.trim() || (isOk(fsAppId) ? fsAppId : null),
          },
          {
            platform: "qq",
            name: "QQ（官方入口）",
            enabled: /^https?:\/\//i.test(qqUrl) && isOk(qqUrl),
            handle: process.env.QQ_BOT_NAME?.trim() || null,
          },
        ],
      });
      return;
    }

    if (route === "invites") {
      const invFile = path.join(stateDir, "invites.json");
      let invites = [];
      try {
        const parsed = JSON.parse(fs.readFileSync(invFile, "utf8"));
        if (parsed && Array.isArray(parsed.invites)) invites = parsed.invites;
      } catch {
        invites = [];
      }
      sendOk(res, { invites });
      return;
    }

    if (route === "export") {
      const type = searchParams.get("type") || "users";
      const format = searchParams.get("format") || "csv";
      const range = normalizeRange(searchParams.get("range") || "30d");
      if (format !== "csv") throw new HttpError(400, "目前只支持 format=csv");
      let csv;
      let filename;
      if (type === "users") {
        const { rows } = loadUsers(range);
        const headers = [
          "userId", "displayName", "tags", "note", "sandboxId", "allowed", "tier", "network",
          "effectiveMode", "model", "dailyReplies", "dailyTokens", "messages", "completed", "failed",
          "empty", "tokensInput", "tokensOutput", "tokensCacheRead", "tokensCacheWrite",
          "costUsd", "avgDurationMs", "p95DurationMs", "lastActive", "firstSeen",
          "todayQuotaReplies", "todayQuotaTokens",
        ];
        const data = rows.map((r) => [
          r.userId, csvText(r.displayName), csvText(r.tags.join("|")), csvText(r.note),
          r.sandboxId, r.allowed, r.tier, r.network, r.effectiveMode, r.model,
          r.dailyReplies, r.dailyTokens, r.messages, r.completed, r.failed, r.empty,
          r.tokens.input, r.tokens.output, r.tokens.cacheRead, r.tokens.cacheWrite,
          r.costUsd, r.avgDurationMs, r.p95DurationMs, r.lastActive, r.firstSeen,
          r.today.quotaReplies, r.today.quotaTokens,
        ]);
        csv = toCsv(headers, data);
        filename = `weixin-bot-users-${localDayKey(now())}.csv`;
      } else if (type === "events") {
        const { events } = loadRange(range);
        const labels = readDisplayNameMap({ profilesPath, deletedUsersPath });
        const labeledEvents = events.map((event) => withDisplayName(event, labels));
        const headers = [
          "ts", "day", "hour", "dow", "type", "userId", "displayName", "sandboxId", "tier",
          "network", "effectiveMode", "model", "durationMs", "queueWaitMs", "tokensInput",
          "tokensOutput", "tokensCacheRead", "tokensCacheWrite", "costUsd", "toolsTotal",
          "responseChars", "messageChars", "hasVoice", "failure", "reason",
        ];
        const data = labeledEvents.map((e) => [
          e.ts, e.day, e.hour, e.dow, e.type, e.userId, csvText(e.displayName), e.sandboxId,
          e.tier, e.network, e.effectiveMode, e.model, e.durationMs, e.queueWaitMs,
          e.tokens?.input, e.tokens?.output, e.tokens?.cacheRead, e.tokens?.cacheWrite,
          e.costUsd, e.toolsTotal, e.responseChars, e.messageChars, e.hasVoice,
          e.failure, e.reason,
        ]);
        csv = toCsv(headers, data);
        filename = `weixin-bot-events-${localDayKey(now())}.csv`;
      } else {
        throw new HttpError(400, "type 只支持 users 或 events");
      }
      applyBaseHeaders(res);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      res.statusCode = 200;
      res.end(csv);
      return;
    }

    throw new HttpError(404, "接口不存在");
  }

  async function handle(req, res) {
    // Host 校验：只接受本机访问（防 DNS rebinding）
    if (!ALLOWED_HOSTNAMES.has(hostnameOf(req.headers.host))) {
      throw new HttpError(403, "只允许通过 127.0.0.1 或 localhost 访问");
    }
    // Origin 校验：浏览器跨站请求一律拒绝（curl 没有 Origin，放行）
    const origin = req.headers.origin;
    if (origin && !originAllowed(origin)) {
      throw new HttpError(403, "跨站请求已拒绝");
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      await handleApi(req, res, pathname, url.searchParams);
      return;
    }
    serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => sendError(res, err));
  });

  return server;
}

// 直接运行才启动；被测试 import 时不监听端口
const isEntry =
  !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  const port = Number(process.env.ADMIN_PORT || 8787);
  const server = createAdminServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`=== 微信 Bot 后台已启动 ===`);
    console.log(`地址: http://127.0.0.1:${port}`);
    console.log(`状态目录: ${STATE_DIR}`);
    console.log(`沙箱目录: ${SANDBOX_DIR}`);
    console.log(`事件账本: ${TELEMETRY_DIR}`);
    console.log(`按 Ctrl+C 停止。`);
  });
  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(`端口 ${port} 已被占用：后台可能已经在运行，或先改 ADMIN_PORT。`);
      process.exit(1);
    }
    console.error("后台启动失败:", err);
    process.exit(1);
  });
}
