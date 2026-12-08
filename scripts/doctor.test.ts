import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateStaticChecks,
  isPlaceholderSecret,
  type StaticProbeSnapshot,
} from "./doctor.js";

function baseSnap(overrides: Partial<StaticProbeSnapshot> = {}): StaticProbeSnapshot {
  return {
    nodeMajor: 22,
    nodeVersion: "v22.14.0",
    hasCredentials: true,
    primaryUserId: "owner@im.wechat",
    primaryAccountId: "primary@im.bot",
    configExists: true,
    config: {
      model: "claude-sonnet-4-6",
      localBackend: "claude",
      antigravityModel: "gemini-4-neon-high",
      grokModel: "grok-4.7-build-fast",
      grokReasoningEffort: "xhigh",
      maxTurns: 50,
      systemPrompt: "",
      cwd: "/work",
      permissionMode: "acceptEdits",
      multiTurn: true,
      allowedUsers: ["owner@im.wechat"],
      trustedUsers: ["owner@im.wechat"],
      sandboxMode: true,
      userPolicies: {},
      defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
      chatQuery: { enabled: false, users: [], defaultLimit: 20, maxLimit: 50 },
      identityAliases: {},
    },
    localBackend: "claude",
    bundledSdkCliExists: true,
    claudeExeResolved: undefined,
    claudeAuthConfigured: true,
    claudeAuthSource: "环境变量/.env",
    claudeKeyIsPlaceholder: false,
    antigravityAvailable: false,
    grokAvailable: false,
    grokHomeExists: false,
    sandboxDir: "/repo/sandbox",
    sandboxConfigExists: true,
    sandboxImage: "claude-sandbox:3",
    sandboxBaseUrlConfigured: true,
    sandboxKeyConfigured: true,
    sandboxKeyIsPlaceholder: false,
    dockerReady: true,
    sandboxImageBuilt: true,
    heartbeatOnline: true,
    heartbeatDetail: "在线",
    adminOnline: true,
    adminUrl: "http://127.0.0.1:8787/",
    pythonAvailable: true,
    ffmpegAvailable: true,
    ...overrides,
  };
}

test("isPlaceholderSecret 识别常见示例占位符密钥", () => {
  assert.equal(isPlaceholderSecret("REPLACE_WITH_YOUR_ANTHROPIC_COMPATIBLE_API_KEY"), true);
  assert.equal(isPlaceholderSecret("sk-ant-your-real-api-key"), true);
  assert.equal(isPlaceholderSecret("填你的真实 API Key"), true);
  assert.equal(isPlaceholderSecret("actual_token_9f8e7d6c5b4a"), false);
});

test("完整健康环境在 --full --running 下全部通过", () => {
  const checks = evaluateStaticChecks(baseSnap(), { full: true, running: true });
  assert.equal(checks.filter((c) => c.level === "fail").length, 0);
  assert.equal(checks.filter((c) => c.level === "warn").length, 0);
});

test("缺少密钥或使用占位符密钥时直接 fail", () => {
  const checks = evaluateStaticChecks(
    baseSnap({ claudeAuthConfigured: false, claudeKeyIsPlaceholder: true }),
    { full: false, running: false },
  );
  const auth = checks.find((c) => c.id === "ai_backend_auth");
  assert.equal(auth?.level, "fail");
  assert.match(auth?.detail || "", /占位符/);
});

test("单人模式下未装 Docker 为 warn，但在 --full 模式下强制 fail", () => {
  const snap = baseSnap({
    dockerReady: false,
    sandboxImageBuilt: false,
    sandboxConfigExists: false,
    sandboxBaseUrlConfigured: false,
    sandboxKeyConfigured: false,
  });
  snap.config.sandboxMode = false;

  const single = evaluateStaticChecks(snap, { full: false, running: false });
  assert.equal(single.filter((c) => c.level === "fail").length, 0);
  assert.equal(single.find((c) => c.id === "sandbox_mode")?.level, "warn");

  const full = evaluateStaticChecks(snap, { full: true, running: false });
  assert.equal(full.find((c) => c.id === "sandbox_mode")?.level, "fail");
  assert.equal(full.find((c) => c.id === "sandbox_config")?.level, "fail");
  assert.equal(full.find((c) => c.id === "sandbox_docker")?.level, "fail");
});

test("permissionMode=auto 给出降级警告，避免非 Team 账号直接崩溃", () => {
  const snap = baseSnap();
  snap.config.permissionMode = "auto";
  const checks = evaluateStaticChecks(snap, { full: false, running: false });
  assert.equal(checks.find((c) => c.id === "permission_mode")?.level, "warn");
});

test("首次空环境（尚无 config.json 且非 --full）不因缺 Docker 误报红灯", () => {
  const snap = baseSnap({
    configExists: false,
    dockerReady: false,
    sandboxImageBuilt: false,
    sandboxConfigExists: false,
    sandboxBaseUrlConfigured: false,
    sandboxKeyConfigured: false,
  });
  const checks = evaluateStaticChecks(snap, { full: false, running: false });
  assert.equal(checks.find((c) => c.id === "sandbox_config")?.level, "warn");
  assert.equal(checks.find((c) => c.id === "sandbox_docker")?.level, "warn");
});

test("免 Docker 纯 API 多人模式缺少 openai-api 鉴权时直接 fail", () => {
  const snap = baseSnap({
    dockerReady: false,
    sandboxImageBuilt: false,
    agentReport: {
      hostHint: null,
      recommended: "claude",
      recommendedReady: true,
      agents: [
        {
          id: "openai-api",
          label: "OpenAI 兼容 API",
          installed: false,
          ready: false,
          detail: "未配置 OPENAI_API_KEY",
        },
      ],
    },
  });
  snap.config.defaultPolicy = {
    tier: "sandbox",
    network: "gateway",
    dailyReplies: 100,
    dailyTokens: 500000,
    backend: "openai-api",
  };
  const checks = evaluateStaticChecks(snap, { full: false, running: false });
  assert.equal(checks.find((c) => c.id === "external_openai_api")?.level, "fail");
});
