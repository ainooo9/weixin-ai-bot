import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdminError,
  effectivePolicy,
  readAudit,
  securityWarnings,
  updateDefaultModel,
  updateLocalBackend,
  updateUserPolicy,
  validateBackend,
  validateModelName,
  validatePolicyPatch,
  withStateWrite,
} from "../lib/policy-store.mjs";

const FIXED_NOW = new Date("2026-10-31T06:00:00.000Z");

function baseConfig(overrides = {}) {
  return {
    allowedUsers: ["u1", "u2"],
    trustedUsers: [],
    userPolicies: {},
    defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
    sandboxMode: true,
    permissionMode: "bypassPermissions",
    ...overrides,
  };
}

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-policy-"));
  const configPath = path.join(root, "config.json");
  const telemetryDir = path.join(root, "telemetry");
  const config = baseConfig(overrides);
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  return { root, configPath, telemetryDir, config };
}

function readConfigFile(configPath) {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

const opts = (ctx) => ({
  configPath: ctx.configPath,
  telemetryDir: ctx.telemetryDir,
  now: FIXED_NOW,
});

test("validatePolicyPatch 只接受用户级字段并校验取值范围", () => {
  assert.deepEqual(validatePolicyPatch({ tier: "trusted", network: "open", dailyReplies: 0 }), {
    tier: "trusted",
    network: "open",
    dailyReplies: 0,
  });
  for (const bad of [
    null,
    [],
    {},
    { tier: "root" },
    { network: "all" },
    { allowed: "yes" },
    { dailyReplies: -1 },
    { dailyReplies: 1.5 },
    { dailyTokens: 10_000_001 },
    { model: "bad model" },
    { model: "-x" },
    { model: 123 },
  ]) {
    assert.throws(() => validatePolicyPatch(bad), AdminError);
  }
});

test("effectivePolicy 与运行时合并规则一致", () => {
  const config = baseConfig({
    trustedUsers: ["u1"],
    userPolicies: { u1: { network: "open" }, u2: { tier: "trusted", dailyReplies: 7 } },
  });
  const u1 = effectivePolicy(config, "u1");
  assert.equal(u1.tier, "trusted");
  assert.equal(u1.network, "open");
  assert.equal(u1.effectiveMode, "local");
  assert.equal(u1.dailyReplies, 100);

  const u2 = effectivePolicy(config, "u2");
  assert.equal(u2.tier, "trusted");
  assert.equal(u2.dailyReplies, 7);

  const stranger = effectivePolicy(config, "u3");
  assert.equal(stranger.allowed, false);
  assert.equal(stranger.effectiveMode, "sandbox");

  const openWhitelist = effectivePolicy(baseConfig({ allowedUsers: [] }), "anyone");
  assert.equal(openWhitelist.allowed, true);

  const noSandbox = effectivePolicy(baseConfig({ sandboxMode: false }), "u1");
  assert.equal(noSandbox.effectiveMode, "local");
});

test("抖音评论开关：默认开放，显式 false 才关闭", () => {
  assert.equal(effectivePolicy(baseConfig(), "u1").douyinComments, true);
  const config = baseConfig({ userPolicies: { u1: { douyinComments: false } } });
  assert.equal(effectivePolicy(config, "u1").douyinComments, false);
  assert.equal(effectivePolicy(config, "u2").douyinComments, true);

  assert.deepEqual(validatePolicyPatch({ douyinComments: false }), { douyinComments: false });
  assert.throws(() => validatePolicyPatch({ douyinComments: "no" }), AdminError);
});

test("模型：个人覆盖优先于全局默认，留空回退", () => {
  assert.equal(validateModelName(" claude-sonnet-4-6 "), "claude-sonnet-4-6");
  assert.equal(validateModelName(""), null);
  assert.equal(validateModelName(null), null);
  for (const bad of ["bad model", "-x", "a=b", "x".repeat(129), 123]) {
    assert.throws(() => validateModelName(bad), AdminError);
  }

  const config = baseConfig({
    defaultPolicy: {
      tier: "sandbox",
      network: "gateway",
      dailyReplies: 100,
      dailyTokens: 500000,
      model: "deepseek/deepseek-flash",
    },
    userPolicies: { u1: { model: "claude-opus-4-6" } },
  });
  assert.equal(effectivePolicy(config, "u1").model, "claude-opus-4-6");
  assert.equal(effectivePolicy(config, "u2").model, "deepseek/deepseek-flash");
  assert.equal(effectivePolicy(baseConfig(), "u1").model, null);
});

test("securityWarnings 覆盖空白名单、关闭沙箱、bypass、trusted 与 open 网络", () => {
  const warnings = securityWarnings(
    baseConfig({
      allowedUsers: [],
      sandboxMode: false,
      trustedUsers: ["u1"],
      userPolicies: { u1: { network: "open" } },
      defaultPolicy: { tier: "trusted", network: "gateway" },
    }),
  );
  const codes = warnings.map((w) => w.code);
  assert.ok(codes.includes("whitelist_open"));
  assert.ok(codes.includes("sandbox_mode_off"));
  assert.ok(codes.includes("bypass_permissions"));
  assert.ok(codes.includes("default_tier_trusted"));
  assert.ok(codes.includes("trusted_users"));
  assert.ok(codes.includes("open_network"));
});

test("updateUserPolicy 提升 trusted：写配置、备份、审计，且实际模式变本机", async () => {
  const ctx = setup();
  const result = await updateUserPolicy("u1", { tier: "trusted" }, opts(ctx));

  assert.equal(result.changed, true);
  assert.equal(result.before.tier, "sandbox");
  assert.equal(result.after.tier, "trusted");
  assert.equal(result.after.effectiveMode, "local");

  const config = readConfigFile(ctx.configPath);
  assert.deepEqual(config.trustedUsers, ["u1"]);
  assert.equal(config.userPolicies.u1.tier, "trusted");
  assert.ok(fs.existsSync(`${ctx.configPath}.bak`));
  const backups = fs.readdirSync(path.join(ctx.telemetryDir, "config-backups"));
  assert.equal(backups.length, 1);
  assert.equal(fs.existsSync(`${ctx.configPath}.tmp`), false);

  const audit = readAudit({ telemetryDir: ctx.telemetryDir });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "user_policy_updated");
  assert.equal(audit[0].userId, "u1");
  assert.equal(audit[0].after.tier, "trusted");
});

test("无实际变化时不写配置、不记审计", async () => {
  const ctx = setup();
  const before = fs.readFileSync(ctx.configPath, "utf8");
  const result = await updateUserPolicy("u1", { tier: "sandbox" }, opts(ctx));
  assert.equal(result.changed, false);
  assert.equal(fs.readFileSync(ctx.configPath, "utf8"), before);
  assert.equal(readAudit({ telemetryDir: ctx.telemetryDir }).length, 0);
});

test("updateUserPolicy 只改模型也会落盘，清空后删除个人条目", async () => {
  const ctx = setup();
  const result = await updateUserPolicy("u1", { model: "claude-opus-4-6" }, opts(ctx));
  assert.equal(result.changed, true);
  assert.equal(result.after.model, "claude-opus-4-6");

  let config = readConfigFile(ctx.configPath);
  assert.equal(config.userPolicies.u1.model, "claude-opus-4-6");
  const audit = readAudit({ telemetryDir: ctx.telemetryDir });
  assert.equal(audit[0].patch.model, "claude-opus-4-6");

  const cleared = await updateUserPolicy("u1", { model: null }, opts(ctx));
  assert.equal(cleared.changed, true);
  config = readConfigFile(ctx.configPath);
  assert.equal(config.userPolicies.u1, undefined);
});

test("updateUserPolicy 把抖音评论开关写入个人策略", async () => {
  const ctx = setup();
  const result = await updateUserPolicy("u1", { douyinComments: false }, opts(ctx));
  assert.equal(result.changed, true);
  assert.equal(result.before.douyinComments, true);
  assert.equal(result.after.douyinComments, false);

  const config = readConfigFile(ctx.configPath);
  assert.equal(config.userPolicies.u1.douyinComments, false);
  const audit = readAudit({ telemetryDir: ctx.telemetryDir });
  assert.equal(audit[0].patch.douyinComments, false);
});

test("个人模型等于全局默认时，清除覆盖仍会写盘", async () => {
  const ctx = setup({
    defaultPolicy: {
      tier: "sandbox",
      network: "gateway",
      dailyReplies: 100,
      dailyTokens: 500000,
      model: "claude-sonnet-4-6",
    },
    userPolicies: { u1: { model: "claude-sonnet-4-6" } },
  });
  const result = await updateUserPolicy("u1", { model: null }, opts(ctx));
  assert.equal(result.changed, true);
  assert.equal(readConfigFile(ctx.configPath).userPolicies.u1, undefined);
});

test("updateDefaultModel 写入、清除并审计", async () => {
  const ctx = setup();
  const first = await updateDefaultModel({ model: "deepseek/deepseek-flash" }, opts(ctx));
  assert.equal(first.changed, true);
  assert.equal(readConfigFile(ctx.configPath).defaultPolicy.model, "deepseek/deepseek-flash");

  let audit = readAudit({ telemetryDir: ctx.telemetryDir });
  const entry = audit.find((item) => item.action === "default_model_updated");
  assert.ok(entry);
  assert.equal(entry.userId, null);
  assert.equal(entry.after.model, "deepseek/deepseek-flash");

  const same = await updateDefaultModel({ model: "deepseek/deepseek-flash" }, opts(ctx));
  assert.equal(same.changed, false);

  const cleared = await updateDefaultModel({ model: "" }, opts(ctx));
  assert.equal(cleared.changed, true);
  const config = readConfigFile(ctx.configPath);
  assert.equal("model" in config.defaultPolicy, false);

  audit = readAudit({ telemetryDir: ctx.telemetryDir });
  assert.ok(audit.some((item) => item.action === "default_model_updated"));

  await assert.rejects(() => updateDefaultModel({ model: "bad model" }, opts(ctx)), AdminError);
  await assert.rejects(() => updateDefaultModel({ model: "x", extra: 1 }, opts(ctx)), AdminError);
  await assert.rejects(() => updateDefaultModel({}, opts(ctx)), AdminError);
});

test("空名单保护：移除最后一个白名单用户被拒绝，配置不变", async () => {
  const ctx = setup({ allowedUsers: ["u1"] });
  const before = fs.readFileSync(ctx.configPath, "utf8");
  await assert.rejects(
    () => updateUserPolicy("u1", { allowed: false }, opts(ctx)),
    (err) => err instanceof AdminError && /白名单为空/.test(err.message),
  );
  assert.equal(fs.readFileSync(ctx.configPath, "utf8"), before);
  assert.equal(readAudit({ telemetryDir: ctx.telemetryDir }).length, 0);
});

test("取消授权：从三个名单移除，历史配置备份保留", async () => {
  const ctx = setup({
    allowedUsers: ["u1", "u2"],
    trustedUsers: ["u1"],
    userPolicies: { u1: { tier: "trusted", network: "open" } },
  });
  const result = await updateUserPolicy("u1", { allowed: false }, opts(ctx));
  assert.equal(result.changed, true);
  assert.equal(result.audit.action, "user_revoked");

  const config = readConfigFile(ctx.configPath);
  assert.deepEqual(config.allowedUsers, ["u2"]);
  assert.deepEqual(config.trustedUsers, []);
  assert.equal(config.userPolicies.u1, undefined);
  assert.ok(fs.existsSync(`${ctx.configPath}.bak`));
});

test("审计写入失败时中止权限修改，配置保持原样", async () => {
  const ctx = setup();
  const telemetryFile = path.join(ctx.root, "telemetry-is-a-file");
  fs.writeFileSync(telemetryFile, "x", "utf8");
  const before = fs.readFileSync(ctx.configPath, "utf8");

  await assert.rejects(
    () => updateUserPolicy("u1", { tier: "trusted" }, { ...opts(ctx), telemetryDir: telemetryFile }),
    (err) => err instanceof AdminError && /审计日志写入失败/.test(err.message),
  );
  assert.equal(fs.readFileSync(ctx.configPath, "utf8"), before);
});

test("用户 ID 与写入参数校验", async () => {
  const ctx = setup();
  for (const bad of ["", "x".repeat(129), "bad\u0000id"]) {
    await assert.rejects(() => updateUserPolicy(bad, { tier: "trusted" }, opts(ctx)), AdminError);
  }
  await assert.rejects(() => updateUserPolicy("u1", { tier: "root" }, opts(ctx)), AdminError);
});

test("withStateWrite：同一时刻只执行一个写任务，锁内嵌套立即拒绝", async () => {
  const order = [];
  const first = withStateWrite(async () => {
    order.push("first-start");
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push("first-end");
  });
  const second = withStateWrite(async () => {
    order.push("second");
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);

  await assert.rejects(
    withStateWrite(() => withStateWrite(() => "nested")),
    /写入操作不可嵌套调用/,
  );
});

test("直连引擎切换：全局与个人覆盖校验、落盘与审计", async () => {
  assert.equal(validateBackend("antigravity"), "antigravity");
  assert.equal(validateBackend("claude"), "claude");
  assert.equal(validateBackend("grok"), "grok");
  assert.equal(validateBackend("codex"), "codex");
  assert.equal(validateBackend("gemini"), "gemini");
  assert.equal(validateBackend("opencode"), "opencode");
  assert.equal(validateBackend("hermes"), "hermes");
  assert.equal(validateBackend("cursor"), "cursor");
  assert.equal(validateBackend("openai-api"), "openai-api");
  assert.equal(validateBackend("custom"), "custom");
  assert.equal(validateBackend(""), null);
  assert.equal(validateBackend(null), null);
  assert.throws(() => validateBackend("unknown-agent"), AdminError);

  const ctx = setup({ trustedUsers: ["u1"] });
  assert.equal(effectivePolicy(readConfigFile(ctx.configPath), "u1").backend, "claude");

  const globalRes = await updateLocalBackend(
    { localBackend: "antigravity", antigravityModel: "gemini-4-neon-high" },
    opts(ctx),
  );
  assert.equal(globalRes.changed, true);
  assert.equal(readConfigFile(ctx.configPath).localBackend, "antigravity");
  assert.equal(readConfigFile(ctx.configPath).antigravityModel, "gemini-4-neon-high");
  assert.equal(effectivePolicy(readConfigFile(ctx.configPath), "u1").backend, "antigravity");
  // 普通沙箱用户默认仍走 Docker（claude），不受全局 localBackend 影响；显式设置个人 backend 后才切到 antigravity
  assert.equal(effectivePolicy(readConfigFile(ctx.configPath), "u2").backend, "claude");
  const sandboxAgy = await updateUserPolicy("u2", { backend: "antigravity" }, opts(ctx));
  assert.equal(sandboxAgy.changed, true);
  assert.equal(sandboxAgy.after.tier, "sandbox");
  assert.equal(sandboxAgy.after.backend, "antigravity");
  const sandboxGrok = await updateUserPolicy("u2", { backend: "grok" }, opts(ctx));
  assert.equal(sandboxGrok.changed, true);
  assert.equal(sandboxGrok.after.tier, "sandbox");
  assert.equal(sandboxGrok.after.backend, "grok");
  assert.equal(sandboxGrok.after.effectiveMode, "sandbox");

  // 个人覆盖回 claude，再清除个人覆盖回退到全局 antigravity
  const overrideRes = await updateUserPolicy("u1", { backend: "claude" }, opts(ctx));
  assert.equal(overrideRes.changed, true);
  assert.equal(overrideRes.after.backend, "claude");

  const clearRes = await updateUserPolicy("u1", { backend: null }, opts(ctx));
  assert.equal(clearRes.changed, true);
  assert.equal(clearRes.after.backend, "antigravity");
  assert.equal("backend" in (readConfigFile(ctx.configPath).userPolicies.u1 || {}), false);

  const audit = readAudit({ telemetryDir: ctx.telemetryDir });
  assert.ok(audit.some((item) => item.action === "local_backend_updated"));
  await assert.rejects(
    () => updateLocalBackend({ localBackend: "invalid" }, opts(ctx)),
    AdminError,
  );
  const codexGlobal = await updateLocalBackend({ localBackend: "codex" }, opts(ctx));
  assert.equal(codexGlobal.changed, true);
  assert.equal(readConfigFile(ctx.configPath).localBackend, "codex");
  assert.equal(effectivePolicy(readConfigFile(ctx.configPath), "u1").backend, "codex");
  // 普通沙箱用户未单独覆盖时仍走 Docker（claude）
  const ctxFresh = setup({ trustedUsers: ["u1"], localBackend: "codex" });
  assert.equal(effectivePolicy(readConfigFile(ctxFresh.configPath), "u2").backend, "claude");
});
