import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALL_LOCAL_BACKENDS,
  isLocalBackend,
  resolveLocalBackend,
} from "./registry.js";
import { detectCallerAgent, detectInstalledAgents, isPlaceholderValue } from "./detect.js";
import {
  askCustomAgent,
  buildCleanChildEnv,
  parseCodexJsonl,
  parseGenericJsonReply,
  tokenizeCommandTemplate,
} from "./cli-adapters.js";
import {
  askOpenAiApi,
  buildChatCompletionsUrl,
  clearApiHistory,
  loadApiHistory,
} from "./openai-api.js";

test("resolveLocalBackend 正确遵循个人覆盖 > 全局配置 > claude（含 grok 与新增引擎）", () => {
  assert.equal(ALL_LOCAL_BACKENDS.length, 10);
  assert.equal(isLocalBackend("codex"), true);
  assert.equal(isLocalBackend("openai-api"), true);
  assert.equal(isLocalBackend("nonexistent"), false);

  assert.equal(resolveLocalBackend(undefined, "grok"), "grok");
  assert.equal(resolveLocalBackend(undefined, "codex"), "codex");
  assert.equal(resolveLocalBackend("gemini", "codex"), "gemini");
  assert.equal(resolveLocalBackend("invalid", "opencode"), "opencode");
  assert.equal(resolveLocalBackend(undefined, undefined), "claude");
});

test("detectCallerAgent 按环境变量精准识别当前宿主智能体", () => {
  assert.equal(detectCallerAgent({ CODEX_SESSION: "1" }).agent, "codex");
  assert.equal(detectCallerAgent({ CLAUDECODE: "1" }).agent, "claude");
  assert.equal(detectCallerAgent({ GROK_SESSION: "abc" }).agent, "grok");
  assert.equal(detectCallerAgent({ GEMINI_CLI_ACTIVE: "1" }).agent, "gemini");
  assert.equal(detectCallerAgent({ OPENCODE_CLIENT: "cli" }).agent, "opencode");
  assert.equal(detectCallerAgent({ HERMES_AGENT: "1" }).agent, "hermes");
  assert.equal(detectCallerAgent({ CURSOR_AGENT: "1" }).agent, "cursor");
  assert.equal(
    detectCallerAgent({ USERPROFILE: "/opt/Antigravity/home" }).agent,
    "antigravity",
  );
  // 仅配置路径/静态目录变量不误判为宿主
  assert.equal(detectCallerAgent({ ANTIGRAVITY_CLI_PATH: "/bin/agy" }).agent, null);
  assert.equal(detectCallerAgent({ CODEX_HOME: "/tmp/codex" }).agent, null);
  assert.equal(detectCallerAgent({ HERMES_HOME: "/tmp/hermes" }).agent, null);
  assert.equal(detectCallerAgent({}).agent, null);

  // buildCleanChildEnv 剥离无下划线的 CLAUDECODE 与 CLAUDE_*（保留 CLAUDE_CODE_PATH）
  const cleaned = buildCleanChildEnv({
    CLAUDECODE: "1",
    CLAUDE_SESSION_ID: "abc",
    CLAUDE_CODE_PATH: "/opt/claude",
    ORCA_TOKEN: "x",
    PATH: "/bin",
  });
  assert.equal(cleaned.CLAUDECODE, undefined);
  assert.equal(cleaned.CLAUDE_SESSION_ID, undefined);
  assert.equal(cleaned.ORCA_TOKEN, undefined);
  assert.equal(cleaned.CLAUDE_CODE_PATH, "/opt/claude");

  // 占位符密钥识别覆盖中文“粘贴你的”与 sandbox-placeholder-token
  assert.equal(isPlaceholderValue("粘贴你的真实Key"), true);
  assert.equal(isPlaceholderValue("sandbox-placeholder-token"), true);
  assert.equal(isPlaceholderValue("live_token_9f8e7d6c"), false);
});

test("detectInstalledAgents 优先推荐当前正在使用的已就绪宿主智能体", () => {
  const report = detectInstalledAgents({
    env: { CODEX_SESSION: "s1", ANTHROPIC_API_KEY: "real_key_1234567890" },
    homeDir: "/fake/home",
    platform: "linux",
    bundledSdkCliPath: "/repo/cli.js",
    exists: (p) =>
      p === "/repo/cli.js" ||
      p === path.join("/fake/home", ".codex", "auth.json") ||
      p === path.join("/fake/home", ".codex"),
    readFile: () => "{}",
    commandExists: (cmd) => cmd === "codex",
  });
  assert.equal(report.callerAgent, "codex");
  assert.equal(report.recommended, "codex");
  assert.equal(report.recommendedReady, true);

  // 空环境回退到 claude 且标记未就绪
  const empty = detectInstalledAgents({
    env: {},
    homeDir: "/empty/home",
    platform: "linux",
    bundledSdkCliPath: "/repo/cli.js",
    exists: (p) => p === "/repo/cli.js",
    readFile: () => "{}",
    commandExists: () => false,
  });
  assert.equal(empty.recommended, "claude");
  assert.equal(empty.recommendedReady, false);

  // DeepSeek 等第三方 OPENAI_API_KEY 不得把 codex 误判为就绪并劫持推荐
  const ds = detectInstalledAgents({
    env: { OPENAI_BASE_URL: "https://api.deepseek.com/v1", OPENAI_API_KEY: "real_ds_key_123456" },
    homeDir: "/empty/home",
    platform: "linux",
    bundledSdkCliPath: "/missing",
    exists: (p) => p === path.join("/empty/home", ".gemini"),
    readFile: () => "{}",
    commandExists: (cmd) => cmd === "codex" || cmd === "gemini",
  });
  assert.equal(ds.recommended, "openai-api");
  assert.equal(ds.agents.find((a) => a.id === "codex")?.ready, false);
  assert.equal(ds.agents.find((a) => a.id === "gemini")?.ready, false);

  // 本地 Ollama 地址无需 OPENAI_API_KEY 也判定 openai-api 就绪
  const ollama = detectInstalledAgents({
    env: { OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" },
    homeDir: "/empty/home",
    platform: "linux",
    bundledSdkCliPath: "/missing",
    exists: () => false,
    readFile: () => "{}",
    commandExists: () => false,
  });
  assert.equal(ollama.recommended, "openai-api");
  assert.equal(ollama.recommendedReady, true);
});

test("tokenizeCommandTemplate 安全拆分引号参数并拒绝未闭合引号", () => {
  assert.deepEqual(
    tokenizeCommandTemplate('my-agent --model "gpt 5" --prompt-file {prompt_file}'),
    ["my-agent", "--model", "gpt 5", "--prompt-file", "{prompt_file}"],
  );
  assert.deepEqual(tokenizeCommandTemplate("'/opt/my app/bin' -p '{prompt}'"), [
    "/opt/my app/bin",
    "-p",
    "{prompt}",
  ]);
  assert.throws(() => tokenizeCommandTemplate('my-agent --msg "unclosed'));
});

test("parseCodexJsonl 与 parseGenericJsonReply 正确提取回复、会话 ID 与 token", () => {
  const codexOut = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_abc" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "你好，已收到" },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 120, output_tokens: 30 },
    }),
  ].join("\n");
  const c = parseCodexJsonl(codexOut);
  assert.equal(c.text, "你好，已收到");
  assert.equal(c.sessionId, "thr_abc");
  assert.equal(c.usage?.input, 120);
  assert.equal(c.usage?.output, 30);

  const gem = parseGenericJsonReply(
    JSON.stringify({
      session_id: "gem_1",
      response: "答案是 2",
      stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 10, candidates: 5 } } } },
    }),
  );
  assert.equal(gem.text, "答案是 2");
  assert.equal(gem.sessionId, "gem_1");
  assert.equal(gem.usage?.input, 10);
  assert.equal(gem.usage?.output, 5);
});

test("askCustomAgent 支持通过 {prompt_file} 与 stdin 两种模式安全执行外部脚本", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-custom-test-"));
  try {
    const echoScript = path.join(dir, "echo-agent.mjs");
    fs.writeFileSync(
      echoScript,
      [
        'import fs from "node:fs";',
        "const f = process.argv[2];",
        'const text = f ? fs.readFileSync(f, "utf8") : fs.readFileSync(0, "utf8");',
        'console.log(JSON.stringify({ session_id: "cust_1", result: "ECHO:" + text.trim() }));',
      ].join("\n"),
      "utf8",
    );
    const baseOpts = {
      model: "demo",
      maxTurns: 1,
      systemPrompt: "",
      cwd: dir,
      permissionMode: "acceptEdits" as const,
      timeoutMs: 15_000,
    };

    const r1 = await askCustomAgent(
      "hello; $(whoami)",
      baseOpts,
      `"${process.execPath}" "${echoScript}" "{prompt_file}"`,
    );
    assert.equal(r1.text, "ECHO:hello; $(whoami)");
    assert.equal(r1.sessionId, "cust_1");

    const r2 = await askCustomAgent(
      "via-stdin",
      baseOpts,
      `"${process.execPath}" "${echoScript}"`,
    );
    assert.equal(r2.text, "ECHO:via-stdin");

    // 非零退出码即使 stdout 有文字也必须抛错，不能当成正常 AI 回复
    const failScript = path.join(dir, "fail-agent.mjs");
    fs.writeFileSync(failScript, 'console.log("ERROR: bad auth"); process.exit(2);\n', "utf8");
    await assert.rejects(
      () => askCustomAgent("hi", baseOpts, `"${process.execPath}" "${failScript}"`),
      /退出码 2/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("askOpenAiApi 正确构造地址、持久化多轮历史并分类 401/429 错误", async () => {
  assert.equal(
    buildChatCompletionsUrl("https://api.deepseek.com/v1/"),
    "https://api.deepseek.com/v1/chat/completions",
  );
  assert.equal(
    buildChatCompletionsUrl("https://example.local/v1/chat/completions"),
    "https://example.local/v1/chat/completions",
  );

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-oai-test-"));
  const seenPayloads: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenPayloads.push(JSON.parse(String(init?.body || "{}")));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "回复 2" } }],
        usage: { prompt_tokens: 15, completion_tokens: 6 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const r1 = await askOpenAiApi("1+1?", {
      model: "deepseek-chat",
      maxTurns: 1,
      systemPrompt: "简短回答",
      cwd: stateDir,
      permissionMode: "acceptEdits",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "test-key-value",
      userKey: "u1",
      stateDir,
      fetchImpl: mockFetch,
    });
    assert.equal(r1.text, "回复 2");
    assert.equal(r1.usage?.input, 15);
    assert.equal(loadApiHistory("u1", stateDir).length, 2);

    await askOpenAiApi("再加1?", {
      model: "deepseek-chat",
      maxTurns: 1,
      systemPrompt: "简短回答",
      cwd: stateDir,
      permissionMode: "acceptEdits",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "test-key-value",
      sessionId: r1.sessionId,
      stateDir,
      fetchImpl: mockFetch,
    });
    assert.equal(seenPayloads[1].messages.length, 4); // system + prev user + prev assistant + user

    clearApiHistory("u1", stateDir);
    assert.equal(loadApiHistory("u1", stateDir).length, 0);

    // 401 鉴权错误包含 auth 便于 classifyFailure 分类
    await assert.rejects(
      () =>
        askOpenAiApi("hi", {
          model: "gpt-4o-mini",
          maxTurns: 1,
          systemPrompt: "",
          cwd: stateDir,
          permissionMode: "acceptEdits",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "bad",
          stateDir,
          fetchImpl: (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch,
        }),
      /auth/i,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
