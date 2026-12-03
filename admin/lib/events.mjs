/**
 * 事件账本读取与聚合。
 *
 * 账本格式（由 src/telemetry.ts 写入）：
 *   telemetry/events-YYYY-MM-DD.jsonl，每行一个 JSON，append-only。
 *
 * 本模块只做「读 + 聚合」，不写任何文件。所有统计口径集中在这里，
 * API 层不再自行计算，避免同一个数字出现两种算法。
 */
import fs from "node:fs";
import path from "node:path";
import {
  EVENT_FILE_RE,
  SANDBOX_DIR,
  TELEMETRY_DIR,
  dayKeysForRange,
  localDayKey,
} from "./paths.mjs";
import { collectConfiguredIds, effectivePolicy } from "./policy-store.mjs";
import { resolveDisplayName } from "./profiles.mjs";
import { computeSandboxId, sandboxIdFor } from "./sandbox-id.mjs";

const fileCache = new Map();
const FILE_CACHE_MAX = 400;

/**
 * 自测脚本产生的假账号（scripts/selftest-failures.ts 的 selftest_*）。
 * 它们只用于验证失败分支，不是真实用户，不计入后台统计。
 */
export function isTestUser(userId) {
  return typeof userId === "string" && /^selftest[_-]/i.test(userId);
}

function dayFromEventFile(name) {
  const m = name.match(EVENT_FILE_RE);
  return m ? m[1] : "";
}

/** 读取一个事件文件；按 mtime + size 缓存，Bot 追加写入后自动失效。 */
export function readEventFile(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.events;
  }
  const events = [];
  try {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === "object" && typeof e.type === "string") events.push(e);
      } catch {
        /* 跳过坏行，账本不能因为一行损坏就整段读不出来 */
      }
    }
  } catch {
    /* 文件被占用/删除：当作空 */
  }
  if (fileCache.size >= FILE_CACHE_MAX) fileCache.clear();
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, events });
  return events;
}

export function listEventFiles(dir = TELEMETRY_DIR) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => EVENT_FILE_RE.test(f))
      .sort();
  } catch {
    return [];
  }
}

/** 读取区间内的事件（按日期文件名粗筛），升序返回。 */
export function loadEventsRange(range, { dir = TELEMETRY_DIR, now = new Date() } = {}) {
  const days = dayKeysForRange(range, now);
  const firstDay = days[0];
  const events = [];
  for (const name of listEventFiles(dir)) {
    if (dayFromEventFile(name) < firstDay) continue;
    events.push(...readEventFile(path.join(dir, name)));
  }
  events.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  return events;
}

/** 读取全部历史事件（用于「首次出现日期」）。 */
export function loadAllEvents(dir = TELEMETRY_DIR) {
  const events = [];
  for (const name of listEventFiles(dir)) {
    events.push(...readEventFile(path.join(dir, name)));
  }
  return events;
}

/** userId → 首次出现日期（YYYY-MM-DD）。 */
export function firstSeenMap(dir = TELEMETRY_DIR) {
  const map = {};
  for (const name of listEventFiles(dir)) {
    const day = dayFromEventFile(name);
    for (const e of readEventFile(path.join(dir, name))) {
      if (!e.userId) continue;
      if (!map[e.userId] || day < map[e.userId]) map[e.userId] = day;
    }
  }
  return map;
}

export function average(values) {
  if (!Array.isArray(values) || !values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function percentile(values, p) {
  if (!Array.isArray(values) || !values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(Math.max(p, 0), 100) / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function round6(n) {
  return Number(Number(n).toFixed(6));
}

function addTokens(target, tokens) {
  if (!tokens || typeof tokens !== "object") return;
  target.input += Number(tokens.input) || 0;
  target.output += Number(tokens.output) || 0;
  target.cacheRead += Number(tokens.cacheRead) || 0;
  target.cacheWrite += Number(tokens.cacheWrite) || 0;
}

function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/** 总览：消息、成功/失败、活跃、新增、token、成本、耗时、配额拒绝、被拒用户。 */
export function summarize(events, { dayKeys = [], firstSeen = {} } = {}) {
  const counts = {
    messages: 0,
    completed: 0,
    failed: 0,
    empty: 0,
    blocked: 0,
    quotaDenied: 0,
    balanceDenied: 0,
    deliveryFailed: 0,
    sessionResets: 0,
  };
  const activeUsers = new Set();
  const blockedUsers = new Set();
  const durations = [];
  const queueWaits = [];
  const tokens = emptyTokens();
  let cost = 0;
  let costKnown = false;
  let toolCalls = 0;

  for (const e of events) {
    switch (e.type) {
      case "message_received":
        counts.messages++;
        if (e.userId) activeUsers.add(e.userId);
        break;
      case "message_completed":
        counts.completed++;
        if (Number.isFinite(Number(e.durationMs))) durations.push(Number(e.durationMs));
        break;
      case "message_failed":
        counts.failed++;
        if (Number.isFinite(Number(e.durationMs))) durations.push(Number(e.durationMs));
        break;
      case "empty_response":
        counts.empty++;
        break;
      case "message_blocked":
        counts.blocked++;
        if (e.userId) blockedUsers.add(e.userId);
        break;
      case "quota_denied":
        counts.quotaDenied++;
        break;
      case "balance_denied":
        counts.balanceDenied++;
        break;
      case "delivery_failed":
        counts.deliveryFailed++;
        break;
      case "session_reset":
        counts.sessionResets++;
        break;
      default:
        break;
    }
    if (e.tokens) addTokens(tokens, e.tokens);
    if (typeof e.costUsd === "number" && Number.isFinite(e.costUsd)) {
      cost += e.costUsd;
      costKnown = true;
    }
    if (Number.isFinite(Number(e.queueWaitMs))) queueWaits.push(Number(e.queueWaitMs));
    if (Number.isFinite(Number(e.toolsTotal))) toolCalls += Number(e.toolsTotal);
  }

  const attempts = counts.completed + counts.failed + counts.empty;
  const newUsers = dayKeys.length
    ? [...activeUsers].filter((u) => firstSeen[u] && dayKeys.includes(firstSeen[u])).length
    : 0;

  return {
    messages: counts.messages,
    completed: counts.completed,
    failed: counts.failed,
    empty: counts.empty,
    successRate: attempts ? counts.completed / attempts : null,
    activeUsers: activeUsers.size,
    newUsers,
    blocked: counts.blocked,
    blockedUsers: blockedUsers.size,
    quotaDenied: counts.quotaDenied,
    balanceDenied: counts.balanceDenied,
    deliveryFailed: counts.deliveryFailed,
    sessionResets: counts.sessionResets,
    tokens,
    tokensTotal:
      tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
    costUsd: costKnown ? round6(cost) : null,
    avgDurationMs: (() => {
      const avg = average(durations);
      return avg === null ? null : Math.round(avg);
    })(),
    p95DurationMs: percentile(durations, 95),
    avgQueueWaitMs: (() => {
      const avg = average(queueWaits);
      return avg === null ? null : Math.round(avg);
    })(),
    maxQueueWaitMs: queueWaits.length ? Math.max(...queueWaits) : null,
    toolCalls,
  };
}

/** 按日序列：消息、活跃用户、token、成本、失败。 */
export function timeseries(events, dayKeys) {
  const rows = new Map(
    dayKeys.map((day) => [
      day,
      {
        day,
        messages: 0,
        activeUsers: new Set(),
        completed: 0,
        failed: 0,
        empty: 0,
        tokensIn: 0,
        tokensOut: 0,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
        cost: 0,
        costKnown: false,
        failures: {
          timeout: 0,
          network: 0,
          sandbox: 0,
          auth: 0,
          missing: 0,
          quota: 0,
          balance: 0,
          empty: 0,
          delivery: 0,
          unknown: 0,
        },
      },
    ]),
  );

  for (const e of events) {
    const row = rows.get(e.day);
    if (!row) continue;
    switch (e.type) {
      case "message_received":
        row.messages++;
        if (e.userId) row.activeUsers.add(e.userId);
        break;
      case "message_completed":
        row.completed++;
        break;
      case "message_failed": {
        row.failed++;
        const kind = typeof e.failure === "string" && e.failure in row.failures ? e.failure : "unknown";
        row.failures[kind]++;
        break;
      }
      case "empty_response":
        row.empty++;
        row.failures.empty++;
        break;
      case "quota_denied":
        row.failures.quota++;
        break;
      case "balance_denied":
        row.failures.balance++;
        break;
      default:
        break;
    }
    if (e.tokens) {
      row.tokensIn += Number(e.tokens.input) || 0;
      row.tokensOut += Number(e.tokens.output) || 0;
      row.tokensCacheRead += Number(e.tokens.cacheRead) || 0;
      row.tokensCacheWrite += Number(e.tokens.cacheWrite) || 0;
    }
    if (typeof e.costUsd === "number" && Number.isFinite(e.costUsd)) {
      row.cost += e.costUsd;
      row.costKnown = true;
    }
  }

  return [...rows.values()].map((row) => ({
    ...row,
    activeUsers: row.activeUsers.size,
    costUsd: row.costKnown ? round6(row.cost) : null,
  }));
}

/** 24 小时 × 7 天活跃热力图（message_received 计数）。 */
export function hourMatrix(events) {
  const counts = Array.from({ length: 7 }, () => Array(24).fill(0));
  let total = 0;
  let max = 0;
  let peak = null;
  for (const e of events) {
    if (e.type !== "message_received") continue;
    const dow = Number(e.dow);
    const hour = Number(e.hour);
    if (!Number.isInteger(dow) || dow < 0 || dow > 6 || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      continue;
    }
    counts[dow][hour]++;
    total++;
    if (counts[dow][hour] > max) {
      max = counts[dow][hour];
      peak = { dow, hour, count: max };
    }
  }
  return { counts, total, max, peak };
}

/** 读取沙箱配额账本 usage/<沙箱ID>.json（只认今天的记录）。 */
export function readUsageLedger(sandboxDir = SANDBOX_DIR, todayKey = localDayKey()) {
  const dir = path.join(sandboxDir, "usage");
  const map = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return map;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      map.set(
        id,
        rec && rec.date === todayKey
          ? rec
          : { date: todayKey, replies: 0, inputTokens: 0, outputTokens: 0, cost: 0 },
      );
    } catch {
      /* 坏账本按没有处理 */
    }
  }
  return map;
}

/**
 * 用户表：把「配置里的人」和「事件里出现的人」合并。
 * 配置里但区间内没有事件的标记 silent=true。
 */
export function buildUserRows(
  events,
  {
    config = {},
    userMap = {},
    usageBySandbox = new Map(),
    firstSeen = {},
    todayKey = localDayKey(),
    dayKeys = [todayKey],
    profiles = {},
    deletedUsers = {},
    accounts = [],
    extraIds = [],
  } = {},
) {
  const rows = new Map();
  const aliases =
    config?.identityAliases &&
    typeof config.identityAliases === "object" &&
    !Array.isArray(config.identityAliases)
      ? config.identityAliases
      : {};
  const accountOwners = new Set(
    (Array.isArray(accounts) ? accounts : [])
      .filter((entry) => entry && typeof entry === "object" && typeof entry.userId === "string")
      .map((entry) => entry.userId),
  );
  const configuredIds = new Set(collectConfiguredIds(config));

  const ensure = (userId) => {
    if (rows.has(userId)) return rows.get(userId);
    const profile = profiles[userId] || null;
    const tombstone = deletedUsers[userId] || null;
    const aliasTarget = typeof aliases[userId] === "string" ? aliases[userId] : userId;
    const sharedIdentity = aliasTarget !== userId;
    const readded =
      configuredIds.has(userId) ||
      Object.prototype.hasOwnProperty.call(aliases, userId) ||
      Object.values(aliases).includes(userId) ||
      accountOwners.has(userId);
    const deleted = Boolean(tombstone) && !readded;

    let policy = effectivePolicy(config, userId);
    const rawPersonal = config?.userPolicies?.[userId];
    let personalModel =
      rawPersonal &&
      typeof rawPersonal === "object" &&
      !Array.isArray(rawPersonal) &&
      typeof rawPersonal.model === "string" &&
      rawPersonal.model.trim()
        ? rawPersonal.model.trim()
        : null;
    let personalBackend =
      rawPersonal &&
      typeof rawPersonal === "object" &&
      !Array.isArray(rawPersonal) &&
      (rawPersonal.backend === "claude" || rawPersonal.backend === "antigravity" || rawPersonal.backend === "grok")
        ? rawPersonal.backend
        : null;
    if (deleted && tombstone.lastPolicy && typeof tombstone.lastPolicy === "object") {
      const last = tombstone.lastPolicy;
      policy = {
        allowed: false,
        tier: last.tier === "trusted" ? "trusted" : "sandbox",
        network: last.network === "open" ? "open" : "gateway",
        dailyReplies: Number.isFinite(Number(last.dailyReplies)) ? Number(last.dailyReplies) : 0,
        dailyTokens: Number.isFinite(Number(last.dailyTokens)) ? Number(last.dailyTokens) : 0,
        effectiveMode: last.effectiveMode === "local" ? "local" : "sandbox",
        model: typeof last.model === "string" && last.model.trim() ? last.model.trim() : null,
        backend: last.backend === "antigravity" || last.backend === "grok" ? last.backend : "claude",
        douyinComments: last.douyinComments !== false,
      };
      personalModel = policy.model;
      personalBackend = last.backend === "antigravity" || last.backend === "claude" || last.backend === "grok"
        ? last.backend
        : null;
    }

    const sandboxId = sharedIdentity
      ? computeSandboxId(aliasTarget)
      : sandboxIdFor(userId, userMap);
    const usage = deleted || sharedIdentity ? null : usageBySandbox.get(sandboxId) || null;
    const row = {
      userId,
      sandboxId,
      displayName: resolveDisplayName(profile, tombstone),
      note: profile?.note || "",
      tags: Array.isArray(profile?.tags)
        ? [...profile.tags]
        : Array.isArray(tombstone?.tags)
          ? [...tombstone.tags]
          : [],
      profiled: Boolean(profile),
      deleted,
      deletedAt: deleted ? tombstone.deletedAt || null : null,
      previouslyDeleted: Boolean(tombstone) && readded,
      deletionStatus: tombstone?.cleanup?.status || null,
      sharedIdentity,
      allowed: deleted ? false : policy.allowed,
      tier: policy.tier,
      network: policy.network,
      dailyReplies: policy.dailyReplies,
      dailyTokens: policy.dailyTokens,
      effectiveMode: policy.effectiveMode,
      model: policy.model ?? null,
      personalModel,
      backend: policy.backend || "claude",
      personalBackend,
      douyinComments: policy.douyinComments !== false,
      configured: false,
      messages: 0,
      completed: 0,
      failed: 0,
      empty: 0,
      sessionResets: 0,
      blockedAttempts: 0,
      tokens: emptyTokens(),
      cost: 0,
      costKnown: false,
      durations: [],
      queueWaits: [],
      toolCalls: {},
      toolsTotal: 0,
      lastActive: null,
      firstSeen: firstSeen[userId] || null,
      today: {
        messages: 0,
        completed: 0,
        failed: 0,
        tokens: emptyTokens(),
        cost: 0,
        costKnown: false,
        quotaReplies: usage ? Number(usage.replies) || 0 : null,
        quotaTokens: usage
          ? (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
          : null,
        quotaCost: usage ? Number(usage.cost) || 0 : null,
      },
    };
    rows.set(userId, row);
    return row;
  };

  for (const id of configuredIds) {
    ensure(id).configured = true;
  }
  for (const id of extraIds) {
    if (typeof id !== "string" || !id) continue;
    const row = ensure(id);
    if (profiles[id]) row.profiled = true;
  }

  for (const e of events) {
    if (!e.userId) continue;
    const row = ensure(e.userId);
    const isToday = e.day === todayKey;

    if (e.type === "message_blocked") {
      row.blockedAttempts++;
    } else if (e.type === "message_received") {
      row.messages++;
      if (isToday) row.today.messages++;
    } else if (e.type === "message_completed") {
      row.completed++;
      if (isToday) row.today.completed++;
      if (Number.isFinite(Number(e.durationMs))) row.durations.push(Number(e.durationMs));
    } else if (e.type === "message_failed") {
      row.failed++;
      if (isToday) row.today.failed++;
      if (Number.isFinite(Number(e.durationMs))) row.durations.push(Number(e.durationMs));
    } else if (e.type === "empty_response") {
      row.empty++;
    } else if (e.type === "session_reset") {
      row.sessionResets++;
    }

    if (e.tokens) {
      addTokens(row.tokens, e.tokens);
      if (isToday) addTokens(row.today.tokens, e.tokens);
    }
    if (typeof e.costUsd === "number" && Number.isFinite(e.costUsd)) {
      row.cost += e.costUsd;
      row.costKnown = true;
      if (isToday) {
        row.today.cost += e.costUsd;
        row.today.costKnown = true;
      }
    }
    if (Number.isFinite(Number(e.queueWaitMs))) row.queueWaits.push(Number(e.queueWaitMs));
    if (Number.isFinite(Number(e.toolsTotal))) row.toolsTotal += Number(e.toolsTotal);
    if (e.toolCalls && typeof e.toolCalls === "object") {
      for (const [name, n] of Object.entries(e.toolCalls)) {
        row.toolCalls[name] = (row.toolCalls[name] || 0) + (Number(n) || 0);
      }
    }
    if (e.ts && (!row.lastActive || String(e.ts) > row.lastActive)) {
      row.lastActive = String(e.ts);
    }
  }

  const result = [...rows.values()].map((row) => {
    const avg = average(row.durations);
    const { durations, queueWaits, cost, today, ...rest } = row;
    return {
      ...rest,
      costUsd: row.costKnown ? round6(cost) : null,
      avgDurationMs: avg === null ? null : Math.round(avg),
      p95DurationMs: percentile(durations, 95),
      avgQueueWaitMs: (() => {
        const q = average(queueWaits);
        return q === null ? null : Math.round(q);
      })(),
      today: {
        ...today,
        tokensTotal:
          today.tokens.input + today.tokens.output + today.tokens.cacheRead + today.tokens.cacheWrite,
        costUsd: today.costKnown ? round6(today.cost) : null,
      },
      silent: row.configured && row.messages === 0 && !row.deleted,
    };
  });

  result.sort((a, b) => {
    if (b.messages !== a.messages) return b.messages - a.messages;
    return String(a.userId).localeCompare(String(b.userId));
  });
  return result;
}

/** 单个用户按日序列（用户详情用）。 */
export function userDailySeries(events, userId, dayKeys) {
  const rows = new Map(
    dayKeys.map((day) => [
      day,
      { day, messages: 0, completed: 0, failed: 0, tokens: emptyTokens(), cost: 0, costKnown: false },
    ]),
  );
  for (const e of events) {
    if (e.userId !== userId) continue;
    const row = rows.get(e.day);
    if (!row) continue;
    if (e.type === "message_received") row.messages++;
    else if (e.type === "message_completed") row.completed++;
    else if (e.type === "message_failed") row.failed++;
    if (e.tokens) addTokens(row.tokens, e.tokens);
    if (typeof e.costUsd === "number" && Number.isFinite(e.costUsd)) {
      row.cost += e.costUsd;
      row.costKnown = true;
    }
  }
  return [...rows.values()].map((row) => ({
    ...row,
    tokensTotal: row.tokens.input + row.tokens.output + row.tokens.cacheRead + row.tokens.cacheWrite,
    costUsd: row.costKnown ? round6(row.cost) : null,
  }));
}

/** 事件流：过滤 + 倒序 + 截断。 */
export function filterEvents(events, { userId, type, since, limit = 100 } = {}) {
  let list = events;
  if (userId) list = list.filter((e) => e.userId === userId);
  if (type) list = list.filter((e) => e.type === type);
  if (since) {
    const t = Date.parse(since);
    if (Number.isFinite(t)) list = list.filter((e) => Date.parse(e.ts) >= t);
  }
  list = [...list].sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
  const n = Math.max(1, Math.min(Number(limit) || 100, 500));
  return list.slice(0, n);
}

/**
 * 旧版 rejected-users.log：`ISO 时间\t微信ID`。
 * 与事件里的 message_blocked 合并展示（去重由调用方做）。
 */
export function readRejectedLog(file, limit = 100) {
  const byUser = new Map();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ts, id] = line.split("\t");
    if (!id) continue;
    const prev = byUser.get(id.trim()) || { userId: id.trim(), count: 0, lastTs: null };
    prev.count++;
    if (ts && (!prev.lastTs || String(ts) > prev.lastTs)) prev.lastTs = ts;
    byUser.set(id.trim(), prev);
  }
  return [...byUser.values()]
    .sort((a, b) => String(b.lastTs || "").localeCompare(String(a.lastTs || "")))
    .slice(0, Math.max(1, Math.min(Number(limit) || 100, 500)));
}
