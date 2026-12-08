import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createAdminServer } from "../server.mjs";
import { localDayKey, localMonthKey } from "../lib/paths.mjs";

function tempState() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-server-"));
  fs.mkdirSync(path.join(root, "telemetry"), { recursive: true });
  fs.mkdirSync(path.join(root, "sandbox"), { recursive: true });
  const today = localDayKey();
  const now = new Date();
  const events = [
    {
      v: 1,
      ts: now.toISOString(),
      day: today,
      hour: now.getHours(),
      dow: now.getDay(),
      type: "message_received",
      userId: "u1",
      sandboxId: "wx_test",
      tier: "sandbox",
      network: "gateway",
      effectiveMode: "sandbox",
      messageChars: 12,
    },
    {
      v: 1,
      ts: now.toISOString(),
      day: today,
      hour: now.getHours(),
      dow: now.getDay(),
      type: "message_completed",
      userId: "u1",
      sandboxId: "wx_test",
      tier: "sandbox",
      network: "gateway",
      effectiveMode: "sandbox",
      durationMs: 1500,
      queueWaitMs: 20,
      tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0 },
      costUsd: 0.002,
      toolCalls: { Read: 1 },
      toolsTotal: 1,
    },
    {
      v: 1,
      ts: now.toISOString(),
      day: today,
      hour: now.getHours(),
      dow: now.getDay(),
      type: "message_received",
      userId: "selftest_user",
      tier: "sandbox",
      effectiveMode: "sandbox",
      messageChars: 3,
    },
  ];
  fs.writeFileSync(
    path.join(root, "telemetry", `events-${today}.jsonl`),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify(
      {
        allowedUsers: ["u1"],
        trustedUsers: [],
        userPolicies: {
          u1: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
        },
        defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
        sandboxMode: true,
        permissionMode: "bypassPermissions",
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "telemetry", "heartbeat.json"),
    JSON.stringify({ ts: new Date().toISOString(), uptimeSec: 10, model: "test-model", sandboxMode: true }),
    "utf8",
  );
  return { root, today };
}

const FETCH_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

async function startServer(root, options = {}) {
  for (let attempt = 0; attempt < 15; attempt++) {
    const server = createAdminServer({
      stateDir: root,
      sandboxDir: path.join(root, "sandbox"),
      ...options,
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    if (!FETCH_BAD_PORTS.has(port)) {
      return { server, port, base: `http://127.0.0.1:${port}` };
    }
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error("Unable to bind a Fetch-allowed ephemeral port");
}

function rawRequest(port, { method = "GET", path: reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("后台 API：总览、静态页 CSP、PUT 权限、CSV、Host/Origin/Content-Type 防护", async (t) => {
  const { root } = tempState();
  const { server, port, base } = await startServer(root);
  t.after(() => server.close());

  // 总览
  const overview = await fetch(`${base}/api/overview?range=today`);
  assert.equal(overview.status, 200);
  const overviewBody = await overview.json();
  assert.equal(overviewBody.ok, true);
  assert.equal(overviewBody.data.messages, 1);
  assert.equal(overviewBody.data.completed, 1);
  assert.equal(overviewBody.data.ignoredTestUsers, 1);

  // 自测账号不进入用户表与汇总
  const usersBody = await (await fetch(`${base}/api/users?range=today`)).json();
  assert.equal(usersBody.data.summary.total, 1);
  assert.equal(usersBody.data.summary.configured, 1);
  assert.equal(usersBody.data.summary.unconfigured, 0);
  assert.equal(usersBody.data.summary.ignoredTest, 1);
  assert.equal(usersBody.data.users.length, 1);

  // 静态页与安全头
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");

  // 写接口要求 application/json
  const wrongType = await fetch(`${base}/api/users/u1/policy`, {
    method: "PUT",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ dailyReplies: 150 }),
  });
  assert.equal(wrongType.status, 415);

  // 跨站 Origin 拒绝
  const badOrigin = await fetch(`${base}/api/users/u1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", origin: "http://evil.example" },
    body: JSON.stringify({ dailyReplies: 150 }),
  });
  assert.equal(badOrigin.status, 403);

  // 正常修改
  const put = await fetch(`${base}/api/users/u1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dailyReplies: 150 }),
  });
  assert.equal(put.status, 200);
  const putBody = await put.json();
  assert.equal(putBody.ok, true);
  assert.equal(putBody.data.changed, true);
  assert.equal(putBody.data.after.dailyReplies, 150);

  const saved = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.equal(saved.userPolicies.u1.dailyReplies, 150);
  assert.ok(fs.existsSync(path.join(root, "telemetry", "config-backups")));

  const audit = await (await fetch(`${base}/api/audit?limit=5`)).json();
  assert.equal(audit.data.audit[0].patch.dailyReplies, 150);

  // 空名单保护：唯一白名单用户不能被移除
  const lastUser = await fetch(`${base}/api/users/u1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ allowed: false }),
  });
  assert.equal(lastUser.status, 400);
  const lastUserBody = await lastUser.json();
  assert.equal(lastUserBody.ok, false);
  assert.match(lastUserBody.error, /白名单为空/);
  const unchanged = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.deepEqual(unchanged.allowedUsers, ["u1"]);

  // CSV 导出带 BOM
  const csv = await fetch(`${base}/api/export?type=users&range=30d&format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  const csvBytes = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const csvText = csvBytes.toString("utf8");
  assert.match(csvText, /userId,displayName,tags,note,sandboxId/);

  // Host 校验（DNS rebinding）
  const evilHost = await rawRequest(port, { path: "/api/overview", headers: { host: "evil.example" } });
  assert.equal(evilHost.status, 403);
});

test("后台 API：默认模型与单人模型覆盖", async (t) => {
  const { root } = tempState();
  const { server, base } = await startServer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const putJson = (url, body, method = "PUT") =>
    fetch(`${base}${url}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  // 全局默认模型
  const setDefault = await putJson("/api/config/default-model", {
    model: "deepseek/deepseek-flash",
  });
  assert.equal(setDefault.status, 200);
  const setDefaultBody = await setDefault.json();
  assert.equal(setDefaultBody.data.changed, true);
  assert.equal(setDefaultBody.data.after.model, "deepseek/deepseek-flash");

  const config = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.equal(config.defaultPolicy.model, "deepseek/deepseek-flash");

  const configApi = await (await fetch(`${base}/api/config`)).json();
  assert.equal(configApi.data.defaultModel, "deepseek/deepseek-flash");
  assert.equal(configApi.data.localModel, config.model ?? null);

  // 非法模型、错误方法
  const badModel = await putJson("/api/config/default-model", { model: "bad model" });
  assert.equal(badModel.status, 400);
  const wrongMethod = await putJson("/api/config/default-model", {}, "POST");
  assert.equal(wrongMethod.status, 405);

  // 单人覆盖
  const setUser = await putJson("/api/users/u1/policy", { model: "claude-opus-4-6" });
  assert.equal(setUser.status, 200);
  const setUserBody = await setUser.json();
  assert.equal(setUserBody.data.after.model, "claude-opus-4-6");

  const list = await (await fetch(`${base}/api/users?range=today`)).json();
  const row = list.data.users.find((item) => item.userId === "u1");
  assert.equal(row.model, "claude-opus-4-6");
  assert.equal(row.personalModel, "claude-opus-4-6");

  // CSV 包含模型列
  const csv = await fetch(`${base}/api/export?type=users&range=30d&format=csv`);
  const csvText = Buffer.from(await csv.arrayBuffer()).toString("utf8");
  assert.match(csvText, /effectiveMode,model,dailyReplies/);

  // 清除单人覆盖：只删除 model 键，保留其他个人策略
  const clearUser = await putJson("/api/users/u1/policy", { model: null });
  assert.equal(clearUser.status, 200);
  const cleared = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.equal("model" in cleared.userPolicies.u1, false);
  assert.equal(cleared.userPolicies.u1.tier, "sandbox");

  // 清除默认模型
  const clearDefault = await putJson("/api/config/default-model", { model: "" });
  assert.equal(clearDefault.status, 200);
  const clearedConfig = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.equal("model" in clearedConfig.defaultPolicy, false);
});

test("后台 API：pendingRestart 只在 PID 变化或 bot_started 后消失", async (t) => {
  const { root } = tempState();
  const deletedAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(
    path.join(root, "deleted-users.json"),
    JSON.stringify({
      version: 1,
      users: {
        "gone-user": {
          deletedAt,
          displayName: "离职用户",
          restartRequired: true,
          heartbeatPidAtDelete: 100,
          cleanup: { status: "partial", removedAccountIds: ["acc-old"] },
        },
      },
    }),
    "utf8",
  );
  const heartbeatPath = path.join(root, "telemetry", "heartbeat.json");
  fs.writeFileSync(
    heartbeatPath,
    JSON.stringify({ ts: new Date().toISOString(), pid: 100 }),
    "utf8",
  );

  const { server, base } = await startServer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const readSummary = async () => {
    const res = await fetch(`${base}/api/users?range=7d&includeDeleted=1`);
    const body = await res.json();
    return body.data.summary;
  };

  const before = await readSummary();
  assert.equal(before.deleted, 1);
  assert.equal(before.pendingRestart.count, 1);
  assert.deepEqual(before.pendingRestart.userIds, ["gone-user"]);
  assert.deepEqual(before.pendingRestart.displayNames, ["离职用户"]);
  assert.deepEqual(before.pendingRestart.accountIds, ["acc-old"]);

  // 已删除用户不能编辑资料
  const profileRes = await fetch(`${base}/api/users/gone-user/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: "不应写入" }),
  });
  assert.equal(profileRes.status, 409);

  fs.writeFileSync(
    heartbeatPath,
    JSON.stringify({ ts: new Date().toISOString(), pid: 200 }),
    "utf8",
  );
  const after = await readSummary();
  assert.equal(after.pendingRestart, null);
});

test("后台 API：损坏的 credentials.json 不在删除预览泄露 token 片段", async (t) => {
  const { root } = tempState();
  fs.writeFileSync(
    path.join(root, "credentials.json"),
    '{"userId":"owner","botToken": SECRET_TOKEN_1234567890}',
    "utf8",
  );
  const { server, base } = await startServer(root, {
    runDocker: async () => ({ status: 1, stdout: "", stderr: "docker unavailable" }),
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`${base}/api/users/u1/deletion-preview`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes("SECRET_TOKEN"), false);
  const body = JSON.parse(text);
  assert.ok(body.data.warnings.some((item) => item.includes("credentials.json")));
  assert.ok(body.data.purgeBlockers.some((item) => item.includes("credentials.json")));
});

test("后台 API：资料、删除预览、移除权限与 typed confirm", async (t) => {
  const { root } = tempState();
  const configPath = path.join(root, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.allowedUsers = ["u1", "u2"];
  config.userPolicies.u2 = { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  fs.writeFileSync(
    path.join(root, "credentials.json"),
    JSON.stringify({ userId: "owner@im.wechat", accountId: "acc-main", botToken: "MAIN_TOKEN" }),
    "utf8",
  );
  fs.writeFileSync(path.join(root, "user-map.json"), JSON.stringify({ u1: "wx_aaaaaaaaaaaaaaaa" }), "utf8");

  const runDocker = async (args) => ({ status: 0, stdout: "", stderr: "" });
  const { server, base } = await startServer(root, { runDocker });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const putJson = (url, body) =>
    fetch(`${base}${url}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  // 资料写入
  const saved = await putJson("/api/users/u1/profile", {
    displayName: "张三",
    note: "市场部试用",
    tags: ["市场部", "试用"],
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.ok, true);
  assert.equal(savedBody.data.changed, true);
  const profileFile = JSON.parse(fs.readFileSync(path.join(root, "user-profiles.json"), "utf8"));
  assert.equal(profileFile.users.u1.displayName, "张三");

  // 列表合并资料与 summary
  const list = await fetch(`${base}/api/users?range=7d&includeDeleted=1`);
  const listBody = await list.json();
  assert.equal(listBody.ok, true);
  const row = listBody.data.users.find((item) => item.userId === "u1");
  assert.equal(row.displayName, "张三");
  assert.deepEqual(row.tags, ["市场部", "试用"]);
  assert.equal(listBody.data.summary.deleted, 0);
  assert.equal(listBody.data.summary.pendingRestart, null);

  const permissionsBody = await (await fetch(`${base}/api/permissions`)).json();
  const utilization = permissionsBody.data.utilization.find((item) => item.userId === "u1");
  assert.equal(utilization.displayName, "张三");
  assert.equal(permissionsBody.data.labels.u1, "张三");

  const eventsBody = await (await fetch(`${base}/api/events?limit=20`)).json();
  assert.ok(
    eventsBody.data.events.some((event) => event.userId === "u1" && event.displayName === "张三"),
  );

  const auditBody = await (await fetch(`${base}/api/audit?limit=20`)).json();
  assert.ok(
    auditBody.data.audit.some((entry) => entry.userId === "u1" && entry.displayName === "张三"),
  );

  const detailBody = await (await fetch(`${base}/api/users/u1?range=30d`)).json();
  assert.equal(detailBody.data.user.displayName, "张三");
  assert.ok(
    detailBody.data.recent.every((event) => event.userId !== "u1" || event.displayName === "张三"),
  );
  assert.ok(
    detailBody.data.audits.every((entry) => entry.userId !== "u1" || entry.displayName === "张三"),
  );

  const eventsCsvRes = await fetch(`${base}/api/export?type=events&range=30d&format=csv`);
  const eventsCsv = Buffer.from(await eventsCsvRes.arrayBuffer()).toString("utf8");
  assert.match(eventsCsv, /type,userId,displayName,sandboxId/);
  assert.ok(eventsCsv.split(/\r?\n/).some((line) => line.includes(",u1,张三,")));

  // 删除预览（只读）
  const preview = await fetch(`${base}/api/users/u1/deletion-preview`);
  assert.equal(preview.status, 200);
  const previewBody = await preview.json();
  assert.equal(previewBody.data.userId, "u1");
  assert.equal(previewBody.data.ownedAccountIds.length, 0);
  assert.equal(previewBody.data.dockerAvailable, true);
  assert.equal(previewBody.data.purgeBlockers.length, 0);
  assert.equal(JSON.stringify(previewBody.data).includes("MAIN_TOKEN"), false);

  // 仅移除权限，保留资料与事件
  const access = await fetch(`${base}/api/users/u1/access`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(access.status, 200);
  const accessBody = await access.json();
  assert.equal(accessBody.data.changed, true);
  const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(after.allowedUsers, ["u2"]);
  assert.ok(fs.existsSync(path.join(root, "user-profiles.json")));

  // 彻底删除的确认不匹配 → 400，且不写 tombstone
  const rejected = await fetch(`${base}/api/users/u1`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: "wrong" }),
  });
  assert.equal(rejected.status, 400);
  const rejectedBody = await rejected.json();
  assert.match(rejectedBody.error, /确认内容不匹配/);
  assert.equal(fs.existsSync(path.join(root, "deleted-users.json")), false);
});

test("后台 API：备注名贯穿权限、阻断、事件流与 CSV 公式防护", async (t) => {
  const { root, today } = tempState();
  const configPath = path.join(root, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.allowedUsers = ["u1", "intruder"];
  config.trustedUsers = ["u1"];
  config.userPolicies.u1 = { tier: "trusted", network: "open", dailyReplies: 0, dailyTokens: 0 };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  fs.writeFileSync(
    path.join(root, "user-profiles.json"),
    JSON.stringify({
      version: 1,
      users: {
        u1: { displayName: " 张三\u0007 " },
        intruder: { displayName: "=1+1" },
      },
    }),
    "utf8",
  );

  const now = new Date();
  fs.appendFileSync(
    path.join(root, "telemetry", `events-${today}.jsonl`),
    JSON.stringify({
      v: 1,
      ts: now.toISOString(),
      day: today,
      hour: now.getHours(),
      dow: now.getDay(),
      type: "message_blocked",
      userId: "intruder",
      tier: "sandbox",
      effectiveMode: "sandbox",
    }) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "telemetry", `admin-audit-${localMonthKey(now)}.jsonl`),
    JSON.stringify({
      ts: now.toISOString(),
      actor: "local-admin",
      action: "user_policy_updated",
      userId: "u1",
      before: { dailyReplies: 100 },
      after: { dailyReplies: 0 },
    }) + "\n",
    "utf8",
  );

  const { server, base } = await startServer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const permissions = await (await fetch(`${base}/api/permissions`)).json();
  assert.equal(permissions.data.labels.u1, "张三");
  assert.equal(
    permissions.data.utilization.find((item) => item.userId === "u1").displayName,
    "张三",
  );
  assert.equal(
    permissions.data.highRisk.find((item) => item.userId === "u1" && item.type === "trusted")
      .displayName,
    "张三",
  );
  const blocked = permissions.data.blocked.find((item) => item.userId === "intruder");
  assert.equal(blocked.displayName, "=1+1");

  const events = await (await fetch(`${base}/api/events?limit=20`)).json();
  assert.ok(
    events.data.events.some((event) => event.userId === "u1" && event.displayName === "张三"),
  );
  assert.ok(
    events.data.events.some(
      (event) => event.type === "admin_config_changed" && event.displayName === "张三",
    ),
  );
  assert.ok(
    events.data.events.some(
      (event) => event.userId === "intruder" && event.displayName === "=1+1",
    ),
  );

  const csvRes = await fetch(`${base}/api/export?type=events&range=30d&format=csv`);
  const csvText = Buffer.from(await csvRes.arrayBuffer()).toString("utf8");
  assert.match(csvText, /type,userId,displayName,sandboxId/);
  assert.ok(csvText.includes(",intruder,'=1+1,"));
});

test("后台 API：本机直连引擎全局与个人切换", async (t) => {
  const { root } = tempState();
  const { server, base } = await startServer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const beforeCfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(beforeCfg.data.localBackend, "claude");
  assert.equal(beforeCfg.data.antigravityModel, "gemini-4-neon-medium");

  const putGlobal = await fetch(`${base}/api/config/local-backend`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      localBackend: "antigravity",
      antigravityModel: "gemini-4-neon-high",
    }),
  });
  assert.equal(putGlobal.status, 200);
  assert.equal((await putGlobal.json()).data.changed, true);

  const afterCfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(afterCfg.data.localBackend, "antigravity");
  assert.equal(afterCfg.data.antigravityModel, "gemini-4-neon-high");

  const putUser = await fetch(`${base}/api/users/u1/policy`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ backend: "claude" }),
  });
  assert.equal(putUser.status, 200);
  const putUserBody = await putUser.json();
  assert.equal(putUserBody.data.after.backend, "claude");

  const badPut = await fetch(`${base}/api/config/local-backend`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ localBackend: "unknown" }),
  });
  assert.equal(badPut.status, 400);
});
