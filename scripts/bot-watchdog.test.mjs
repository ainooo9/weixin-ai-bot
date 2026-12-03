import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateBotHealth,
  loadConfiguredAccounts,
  syncBufPathFor,
} from "./bot-watchdog.mjs";

function makeTempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-watchdog-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "telemetry"), { recursive: true });
  return dir;
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
}

function touchWithMtime(filePath, mtimeMs) {
  fs.writeFileSync(filePath, "buf", "utf8");
  const d = new Date(mtimeMs);
  fs.utimesSync(filePath, d, d);
}

function setupHealthyFixture(dir, now) {
  writeJson(path.join(dir, "credentials.json"), {
    accountId: "primary@im.bot",
    userId: "u_primary",
    baseUrl: "https://ilinkai.weixin.qq.com",
    botToken: "secret-never-logged",
  });
  writeJson(path.join(dir, "accounts.json"), [
    {
      accountId: "extra1@im.bot",
      userId: "u_extra1",
      baseUrl: "https://ilinkai.weixin.qq.com",
      botToken: "secret-1",
    },
    {
      accountId: "extra2@im.bot",
      userId: "u_extra2",
      baseUrl: "https://ilinkai.weixin.qq.com",
      botToken: "secret-2",
    },
  ]);
  writeJson(path.join(dir, "user-profiles.json"), {
    version: 1,
    users: {
      u_primary: { displayName: "主号陈" },
      u_extra1: { displayName: "测试甲" },
      u_extra2: { displayName: "测试乙" },
    },
  });
  writeJson(path.join(dir, "telemetry", "heartbeat.json"), {
    ts: new Date(now - 10_000).toISOString(),
    pid: 12345,
    uptimeSec: 3600,
    lastPollAt: new Date(now - 15_000).toISOString(),
    accounts: 3,
  });
  touchWithMtime(syncBufPathFor(dir, "primary@im.bot", true), now - 20_000);
  touchWithMtime(syncBufPathFor(dir, "extra1@im.bot", false), now - 25_000);
  touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), now - 30_000);
}

describe("bot-watchdog evaluateBotHealth", () => {
  const NOW = Date.parse("2026-12-01T04:00:00.000Z");

  it("loads primary + deduplicated extra accounts without leaking botToken", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    const { primaryMissing, accounts } = loadConfiguredAccounts(dir);
    assert.equal(primaryMissing, false);
    assert.equal(accounts.length, 3);
    assert.equal(accounts[0].isPrimary, true);
    assert.equal(accounts[0].displayName, "主号陈");
    assert.equal(accounts[1].displayName, "测试甲");
    assert.equal("botToken" in accounts[0], false);
  });

  it("reports healthy when process, heartbeat, primary and all extra accounts are fresh", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.healthy, true);
    assert.equal(res.action, "healthy");
    assert.equal(res.shouldRestart, false);
    assert.equal(res.accounts.length, 3);
    assert.equal(res.offlineAccounts.length, 0);
  });

  it("triggers restart when Bot process is dead", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: () => false,
      findBotPidsFn: () => [],
    });
    assert.equal(res.healthy, false);
    assert.equal(res.action, "restart");
    assert.equal(res.shouldRestart, true);
    assert.ok(res.reasons.some((r) => r.includes("进程已退出")));
  });

  it("triggers restart when heartbeat is stale", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    writeJson(path.join(dir, "telemetry", "heartbeat.json"), {
      ts: new Date(NOW - 240_000).toISOString(),
      pid: 12345,
      uptimeSec: 3600,
      accounts: 3,
    });
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.shouldRestart, true);
    assert.ok(res.reasons.some((r) => r.includes("心跳已超时")));
  });

  it("triggers restart when configured account count mismatches heartbeat.accounts", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    writeJson(path.join(dir, "telemetry", "heartbeat.json"), {
      ts: new Date(NOW - 10_000).toISOString(),
      pid: 12345,
      uptimeSec: 3600,
      accounts: 2,
    });
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.shouldRestart, true);
    assert.ok(res.reasons.some((r) => r.includes("不一致")));
  });

  it("triggers restart when primary account sync-buf is stale even if extra accounts are fresh", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "primary@im.bot", true), NOW - 400_000);
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.shouldRestart, true);
    assert.equal(res.offlineAccounts.length, 1);
    assert.equal(res.offlineAccounts[0].accountId, "primary@im.bot");
    assert.equal(res.offlineAccounts[0].isPrimary, true);
  });

  it("triggers restart when a single extra account sync-buf is stale", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), NOW - 420_000);
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.shouldRestart, true);
    assert.equal(res.offlineAccounts.length, 1);
    assert.equal(res.offlineAccounts[0].accountId, "extra2@im.bot");
    assert.equal(res.offlineAccounts[0].displayName, "测试乙");
  });

  it("alerts without restart-loop when an account is session_expired and others are online", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "extra1@im.bot", false), NOW - 600_000);
    const evLine = JSON.stringify({
      ts: new Date(NOW - 500_000).toISOString(),
      type: "session_expired",
      accountId: "extra1@im.bot",
      errcode: -14,
    });
    fs.writeFileSync(
      path.join(dir, "telemetry", "events-2026-12-01.jsonl"),
      evLine + "\n",
      "utf8",
    );
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.action, "alert_session_expired");
    assert.equal(res.shouldRestart, false);
    assert.equal(res.expiredAccounts.length, 1);
    assert.equal(res.expiredAccounts[0].accountId, "extra1@im.bot");
  });

  it("still restarts if one account is expired AND another is offline", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "extra1@im.bot", false), NOW - 600_000);
    touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), NOW - 400_000);
    const evLine = JSON.stringify({
      ts: new Date(NOW - 500_000).toISOString(),
      type: "session_expired",
      accountId: "extra1@im.bot",
      errcode: -14,
    });
    fs.writeFileSync(
      path.join(dir, "telemetry", "events-2026-12-01.jsonl"),
      evLine + "\n",
      "utf8",
    );
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.action, "restart");
    assert.equal(res.shouldRestart, true);
    assert.equal(res.expiredAccounts.length, 1);
    assert.equal(res.offlineAccounts.length, 1);
  });

  it("skips restart during active QR add-user flow", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), NOW - 400_000);
    writeJson(path.join(dir, "add-user-flow.json"), {
      version: 1,
      pid: 99999,
      ownerUserId: "u_extra1",
      startedAt: new Date(NOW - 60_000).toISOString(),
    });
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345 || pid === 99999,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.action, "skip_add_flow_active");
    assert.equal(res.shouldRestart, false);
  });

  it("respects startup grace window right after Bot starts", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    writeJson(path.join(dir, "telemetry", "heartbeat.json"), {
      ts: new Date(NOW - 5_000).toISOString(),
      pid: 12345,
      uptimeSec: 45,
      accounts: 3,
    });
    touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), NOW - 900_000);
    const res = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(res.action, "starting");
    assert.equal(res.shouldRestart, false);
  });

  it("enforces restart cooldown for live process and shorter cooldown for dead process", (t) => {
    const dir = makeTempState(t);
    setupHealthyFixture(dir, NOW);
    touchWithMtime(syncBufPathFor(dir, "extra2@im.bot", false), NOW - 400_000);
    writeJson(path.join(dir, "telemetry", "watchdog-status.json"), {
      lastRestartAt: new Date(NOW - 240_000).toISOString(), // 4 min ago
    });

    // Live process: 4 min < 10 min cooldown -> skip
    const liveRes = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: (pid) => pid === 12345,
      findBotPidsFn: () => [12345],
    });
    assert.equal(liveRes.action, "cooldown_skip");
    assert.equal(liveRes.shouldRestart, false);

    // Dead process: 4 min > 3 min dead cooldown -> restart
    const deadRes = evaluateBotHealth({
      stateDir: dir,
      now: NOW,
      pidAliveFn: () => false,
      findBotPidsFn: () => [],
    });
    assert.equal(deadRes.action, "restart");
    assert.equal(deadRes.shouldRestart, true);
  });
});
