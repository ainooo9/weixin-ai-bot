import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  average,
  buildUserRows,
  filterEvents,
  firstSeenMap,
  hourMatrix,
  isTestUser,
  percentile,
  readRejectedLog,
  readUsageLedger,
  summarize,
  timeseries,
} from "../lib/events.mjs";
import { localDayKey } from "../lib/paths.mjs";
import { computeSandboxId } from "../lib/sandbox-id.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "admin-events-"));
}

function event(overrides = {}) {
  return {
    v: 1,
    ts: "2026-10-30T02:00:00.000Z",
    day: "2026-10-30",
    hour: 10,
    dow: 5,
    type: "message_received",
    userId: "u1",
    ...overrides,
  };
}

function writeEvents(dir, day, events) {
  const file = path.join(dir, `events-${day}.jsonl`);
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return file;
}

test("average 与 percentile：空数组返回 null，分位取最近秩", () => {
  assert.equal(average([]), null);
  assert.equal(average([10, 20]), 15);
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([1000, 2000, 3000], 95), 3000);
  assert.equal(percentile([1000, 2000, 3000], 50), 2000);
});

test("isTestUser 只识别自测脚本的 selftest_* 账号", () => {
  assert.equal(isTestUser("selftest_user"), true);
  assert.equal(isTestUser("selftest-stranger"), true);
  assert.equal(isTestUser("SELFTEST_USER"), true);
  assert.equal(isTestUser("o9cq80abc@im.wechat"), false);
  assert.equal(isTestUser("myselftest_user"), false);
  assert.equal(isTestUser(null), false);
});

test("summarize 汇总消息、成功率、token、成本、耗时与排队", () => {
  const events = [
    event(),
    event({ userId: "u2" }),
    event({
      type: "message_completed",
      durationMs: 1000,
      queueWaitMs: 200,
      toolsTotal: 3,
      tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 },
      costUsd: 0.01,
    }),
    event({
      type: "message_completed",
      durationMs: 3000,
      queueWaitMs: 500,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      costUsd: null,
    }),
    event({ type: "message_failed", durationMs: 2000, failure: "timeout" }),
    event({ type: "empty_response" }),
    event({ type: "message_blocked", userId: "u3" }),
    event({ type: "quota_denied", userId: "u1" }),
    event({ type: "balance_denied" }),
    event({ type: "delivery_failed" }),
    event({ type: "session_reset" }),
  ];
  const s = summarize(events, { dayKeys: ["2026-10-30"], firstSeen: { u1: "2026-10-30", u2: "2026-10-29" } });

  assert.equal(s.messages, 2);
  assert.equal(s.completed, 2);
  assert.equal(s.failed, 1);
  assert.equal(s.empty, 1);
  assert.equal(s.successRate, 2 / 4);
  assert.equal(s.activeUsers, 2);
  assert.equal(s.newUsers, 1);
  assert.equal(s.blocked, 1);
  assert.equal(s.blockedUsers, 1);
  assert.equal(s.quotaDenied, 1);
  assert.equal(s.balanceDenied, 1);
  assert.equal(s.deliveryFailed, 1);
  assert.equal(s.sessionResets, 1);
  assert.deepEqual(s.tokens, { input: 11, output: 6, cacheRead: 100, cacheWrite: 0 });
  assert.equal(s.tokensTotal, 117);
  assert.equal(s.costUsd, 0.01);
  assert.equal(s.avgDurationMs, 2000);
  assert.equal(s.p95DurationMs, 3000);
  assert.equal(s.avgQueueWaitMs, 350);
  assert.equal(s.maxQueueWaitMs, 500);
  assert.equal(s.toolCalls, 3);
});

test("summarize：没有任何成本数据时 costUsd 为 null，不伪造成 0", () => {
  const s = summarize([event({ type: "message_completed", costUsd: null })]);
  assert.equal(s.costUsd, null);
});

test("timeseries 按日聚合 token 与失败分类", () => {
  const dayKeys = ["2026-10-29", "2026-10-30"];
  const events = [
    event({ day: "2026-10-29", userId: "u1" }),
    event({ day: "2026-10-30", userId: "u1" }),
    event({ day: "2026-10-30", userId: "u2" }),
    event({ day: "2026-10-30", type: "message_completed", tokens: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1 }, costUsd: 0.5 }),
    event({ day: "2026-10-30", type: "message_failed", failure: "sandbox" }),
    event({ day: "2026-10-30", type: "message_failed", failure: "weird" }),
    event({ day: "2026-10-30", type: "quota_denied" }),
    event({ day: "2026-10-30", type: "balance_denied" }),
    event({ day: "2026-10-30", type: "empty_response" }),
  ];
  const [d1, d2] = timeseries(events, dayKeys);
  assert.equal(d1.messages, 1);
  assert.equal(d2.messages, 2);
  assert.equal(d2.activeUsers, 2);
  assert.equal(d2.completed, 1);
  assert.equal(d2.failed, 2);
  assert.equal(d2.empty, 1);
  assert.deepEqual(d2.failures, {
    timeout: 0,
    network: 0,
    sandbox: 1,
    auth: 0,
    missing: 0,
    quota: 1,
    balance: 1,
    empty: 1,
    delivery: 0,
    unknown: 1,
  });
  assert.equal(d2.tokensIn, 10);
  assert.equal(d2.tokensOut, 2);
  assert.equal(d2.tokensCacheRead, 5);
  assert.equal(d2.tokensCacheWrite, 1);
  assert.equal(d2.costUsd, 0.5);
  assert.equal(d1.costUsd, null);
});

test("hourMatrix 只统计合法 dow/hour，并给出峰值", () => {
  const events = [
    event({ dow: 1, hour: 9 }),
    event({ dow: 1, hour: 9 }),
    event({ dow: 3, hour: 20 }),
    event({ dow: 9, hour: 1 }),
    event({ dow: 2, hour: 30 }),
    event({ type: "message_completed", dow: 4, hour: 4 }),
  ];
  const m = hourMatrix(events);
  assert.equal(m.total, 3);
  assert.equal(m.max, 2);
  assert.deepEqual(m.peak, { dow: 1, hour: 9, count: 2 });
  assert.equal(m.counts[3][20], 1);
  assert.equal(m.counts[9], undefined);
});

test("buildUserRows 合并配置用户与事件用户，含配额账本与沉默标记", () => {
  const today = localDayKey();
  const config = {
    allowedUsers: ["u1", "silent"],
    trustedUsers: ["u1"],
    userPolicies: { u1: { tier: "trusted", network: "open", dailyReplies: 10, dailyTokens: 1000, model: "claude-opus-4-6" } },
    defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000, model: "deepseek/deepseek-flash" },
    sandboxMode: true,
  };
  const usageBySandbox = new Map([
    ["wx_map", { date: today, replies: 2, inputTokens: 100, outputTokens: 20, cost: 0.02 }],
  ]);
  const events = [
    event({ day: today, userId: "u1", type: "message_received" }),
    event({
      day: today,
      userId: "u1",
      type: "message_completed",
      durationMs: 1000,
      queueWaitMs: 100,
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0.01,
      toolCalls: { Read: 2, Bash: 1 },
      toolsTotal: 3,
    }),
    event({ day: today, userId: "blocked-user", type: "message_blocked" }),
  ];
  const rows = buildUserRows(events, {
    config,
    userMap: { u1: "wx_map" },
    usageBySandbox,
    firstSeen: { u1: "2026-10-01" },
    todayKey: today,
    dayKeys: [today],
  });
  const byId = Object.fromEntries(rows.map((r) => [r.userId, r]));
  assert.equal(byId.u1.tier, "trusted");
  assert.equal(byId.u1.network, "open");
  assert.equal(byId.u1.effectiveMode, "local");
  assert.equal(byId.u1.model, "claude-opus-4-6");
  assert.equal(byId.u1.personalModel, "claude-opus-4-6");
  assert.equal(byId.u1.messages, 1);
  assert.equal(byId.u1.completed, 1);
  assert.equal(byId.u1.today.quotaReplies, 2);
  assert.equal(byId.u1.today.quotaTokens, 120);
  assert.equal(byId.u1.today.completed, 1);
  assert.equal(byId.u1.today.tokensTotal, 15);
  assert.deepEqual(byId.u1.toolCalls, { Read: 2, Bash: 1 });
  assert.equal(byId.u1.avgDurationMs, 1000);
  assert.equal(byId.u1.silent, false);
  assert.equal(byId.silent.silent, true);
  assert.equal(byId.silent.messages, 0);
  assert.equal(byId.silent.model, "deepseek/deepseek-flash");
  assert.equal(byId.silent.personalModel, null);
  assert.equal(byId["blocked-user"].allowed, false);
  assert.equal(byId["blocked-user"].blockedAttempts, 1);
});

test("buildUserRows 合并备注、标签、tombstone 与共享身份", () => {
  const today = localDayKey();
  const config = {
    allowedUsers: ["active", "readded"],
    trustedUsers: [],
    userPolicies: {
      active: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
      readded: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
    },
    defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
    sandboxMode: true,
    identityAliases: { alias: "shared" },
  };
  const profiles = {
    active: { displayName: "张三", note: "市场部试用", tags: ["市场部", "试用"] },
    readded: { displayName: "李四", note: "", tags: [] },
    "profile-only": { displayName: "外部联系人", note: "", tags: [] },
  };
  const deletedUsers = {
    gone: {
      deletedAt: "2026-10-30T02:00:00.000Z",
      displayName: "王五",
      tags: ["离职"],
      lastPolicy: {
        allowed: false,
        tier: "trusted",
        network: "open",
        dailyReplies: 7,
        dailyTokens: 800,
        effectiveMode: "local",
        model: "claude-opus-4-6",
      },
      cleanup: { status: "partial", warnings: ["Docker 不可用"] },
    },
    readded: {
      deletedAt: "2026-10-01T00:00:00.000Z",
      displayName: "旧备注",
      tags: ["旧标签"],
      lastPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 1, dailyTokens: 1 },
    },
  };
  const sharedSid = computeSandboxId("shared");
  const events = [
    event({ day: today, userId: "active", type: "message_received" }),
    event({ day: today, userId: "gone", type: "message_received" }),
    event({ day: today, userId: "alias", type: "message_received" }),
  ];
  const rows = buildUserRows(events, {
    config,
    userMap: {},
    usageBySandbox: new Map([
      [sharedSid, { date: today, replies: 9, inputTokens: 1, outputTokens: 1, cost: 0.1 }],
    ]),
    todayKey: today,
    dayKeys: [today],
    profiles,
    deletedUsers,
    accounts: [{ userId: "account-only", accountId: "acc-1" }],
    extraIds: ["profile-only", "gone", "readded", "account-only", "active", "alias"],
  });
  const byId = Object.fromEntries(rows.map((row) => [row.userId, row]));

  assert.equal(byId.active.displayName, "张三");
  assert.deepEqual(byId.active.tags, ["市场部", "试用"]);
  assert.equal(byId.active.profiled, true);
  assert.equal(byId.active.deleted, false);

  assert.equal(byId["profile-only"].profiled, true);
  assert.equal(byId["profile-only"].deleted, false);
  assert.equal(byId["profile-only"].configured, false);
  assert.equal(byId["profile-only"].silent, false);

  assert.equal(byId.gone.deleted, true);
  assert.equal(byId.gone.displayName, "王五");
  assert.equal(byId.gone.allowed, false);
  assert.equal(byId.gone.tier, "trusted");
  assert.equal(byId.gone.network, "open");
  assert.equal(byId.gone.effectiveMode, "local");
  assert.equal(byId.gone.dailyReplies, 7);
  assert.equal(byId.gone.dailyTokens, 800);
  assert.equal(byId.gone.model, "claude-opus-4-6");
  assert.equal(byId.gone.personalModel, "claude-opus-4-6");
  assert.equal(byId.gone.deletionStatus, "partial");
  assert.equal(byId.gone.silent, false);
  assert.equal(byId.gone.messages, 1);

  assert.equal(byId.readded.deleted, false);
  assert.equal(byId.readded.previouslyDeleted, true);
  assert.equal(byId.readded.displayName, "李四");

  assert.equal(byId.alias.sharedIdentity, true);
  assert.equal(byId.alias.sandboxId, sharedSid);
  assert.equal(byId.alias.today.quotaReplies, null);

  assert.equal(byId["account-only"].configured, false);
  assert.equal(byId["account-only"].displayName, "");
});

test("readUsageLedger 只认当天记录，过期账本归零", () => {
  const dir = tempDir();
  const usageDir = path.join(dir, "usage");
  fs.mkdirSync(usageDir, { recursive: true });
  const today = localDayKey();
  fs.writeFileSync(
    path.join(usageDir, "wx_today.json"),
    JSON.stringify({ date: today, replies: 3, inputTokens: 10, outputTokens: 20, cost: 0.1 }),
  );
  fs.writeFileSync(
    path.join(usageDir, "wx_old.json"),
    JSON.stringify({ date: "2000-01-01", replies: 9, inputTokens: 999, outputTokens: 999, cost: 9 }),
  );
  fs.writeFileSync(path.join(usageDir, "broken.json"), "{not json");
  const map = readUsageLedger(dir, today);
  assert.equal(map.get("wx_today").replies, 3);
  assert.equal(map.get("wx_old").replies, 0);
  assert.equal(map.get("wx_old").inputTokens, 0);
  assert.equal(map.has("broken"), false);
});

test("filterEvents 支持用户/类型/时间过滤、倒序与上限", () => {
  const events = [
    event({ ts: "2026-10-30T01:00:00.000Z", userId: "u1", type: "message_received" }),
    event({ ts: "2026-10-30T03:00:00.000Z", userId: "u2", type: "message_completed" }),
    event({ ts: "2026-10-30T02:00:00.000Z", userId: "u1", type: "message_completed" }),
  ];
  assert.deepEqual(filterEvents(events, { userId: "u1" }).map((e) => e.ts), [
    "2026-10-30T02:00:00.000Z",
    "2026-10-30T01:00:00.000Z",
  ]);
  assert.equal(filterEvents(events, { type: "message_completed" }).length, 2);
  assert.equal(filterEvents(events, { since: "2026-10-30T02:30:00.000Z" }).length, 1);
  assert.equal(filterEvents(events, { limit: 1 }).length, 1);
  assert.equal(filterEvents(events, { limit: 9999 }).length, 3);
});

test("firstSeenMap 取每个用户最早出现的日期文件", () => {
  const dir = tempDir();
  writeEvents(dir, "2026-10-28", [event({ userId: "u1", day: "2026-10-28" })]);
  writeEvents(dir, "2026-10-30", [event({ userId: "u1", day: "2026-10-30" }), event({ userId: "u2", day: "2026-10-30" })]);
  const map = firstSeenMap(dir);
  assert.equal(map.u1, "2026-10-28");
  assert.equal(map.u2, "2026-10-30");
});

test("readRejectedLog 去重计数并保留最近时间", () => {
  const dir = tempDir();
  const file = path.join(dir, "rejected-users.log");
  fs.writeFileSync(
    file,
    "2026-10-30T01:00:00.000Z\tu1\n2026-10-31T01:00:00.000Z\tu1\n2026-10-30T02:00:00.000Z\tu2\n坏行没有制表符\n",
  );
  const rows = readRejectedLog(file);
  assert.equal(rows.length, 2);
  const u1 = rows.find((r) => r.userId === "u1");
  assert.equal(u1.count, 2);
  assert.equal(u1.lastTs, "2026-10-31T01:00:00.000Z");
});
