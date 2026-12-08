import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  askGrok,
  buildGrokArgs,
  parseGrokOutput,
  resolveGrokHome,
  type GrokRunner,
} from "./grok.js";
import type { ClaudeOptions } from "./handler.js";

const baseOpts: ClaudeOptions = {
  model: "grok-4.7-build-fast",
  maxTurns: 50,
  systemPrompt: "只用纯文本回复",
  cwd: process.cwd(),
  permissionMode: "bypassPermissions",
};

test("buildGrokArgs 固定 Fast 模型、默认 medium，沙箱不给整机权限", () => {
  const trusted = buildGrokArgs({
    model: "grok-4.7-build-fast",
    reasoningEffort: "nope",
    maxTurns: 50,
    cwd: "D:\\work",
    promptFile: "D:\\tmp\\prompt.txt",
    systemPromptFile: "D:\\tmp\\system.txt",
    sessionId: "sess-1",
    permissionMode: "bypassPermissions",
  });
  assert.ok(trusted.includes("--model"));
  assert.ok(trusted.includes("grok-4.7-build-fast"));
  assert.ok(trusted.includes("--reasoning-effort"));
  assert.ok(trusted.includes("medium"));
  assert.ok(trusted.includes("--no-memory"));
  assert.ok(trusted.includes("--prompt-file"));
  assert.ok(trusted.includes("--system-prompt-file"));
  assert.ok(trusted.includes("--resume"));
  assert.ok(trusted.includes("sess-1"));
  assert.ok(trusted.includes("--permission-mode"));
  assert.ok(trusted.includes("bypassPermissions"));
  assert.ok(!trusted.includes("--sandbox"));

  const sandbox = buildGrokArgs({
    model: "grok-4.7-build-fast",
    reasoningEffort: "xhigh",
    maxTurns: 12,
    cwd: "D:\\sandbox\\u",
    promptFile: "D:\\tmp\\p.txt",
    permissionMode: "bypassPermissions",
    sandbox: true,
  });
  assert.ok(sandbox.includes("--sandbox"));
  assert.ok(sandbox.includes("workspace"));
  assert.ok(sandbox.includes("acceptEdits"));
  assert.ok(!sandbox.includes("bypassPermissions"));
  assert.deepEqual(
    sandbox.slice(sandbox.indexOf("--max-turns"), sandbox.indexOf("--max-turns") + 2),
    ["--max-turns", "12"],
  );
});

test("parseGrokOutput 解析 JSON、用量和费用", () => {
  const stdout = [
    "booting",
    JSON.stringify({
      text: "好的\n",
      sessionId: "sess-ok",
      total_cost_usd: 0.02,
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
      },
    }),
  ].join("\n");
  const parsed = parseGrokOutput(stdout);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.text, "好的");
  assert.equal(parsed.sessionId, "sess-ok");
  assert.equal(parsed.costUsd, 0.02);
  assert.deepEqual(parsed.usage, { input: 10, output: 4, cacheRead: 3, cacheWrite: 1 });
});

test("askGrok 成功返回并隔离 CLAUDE_/ORCA_ 环境变量", async () => {
  const seen: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const runner: GrokRunner = async (_exe, args, _cwd, env) => {
    seen.push({ args, env });
    const promptFile = args[args.indexOf("--prompt-file") + 1]!;
    const systemFile = args[args.indexOf("--system-prompt-file") + 1]!;
    assert.equal(fs.readFileSync(promptFile, "utf8"), "帮我看一下");
    assert.match(fs.readFileSync(systemFile, "utf8"), /只用纯文本/);
    return {
      code: 0,
      stdout: JSON.stringify({
        text: "收到，已经处理好了。",
        session_id: "sess-abc",
        usage: { inputTokens: 8, outputTokens: 2 },
      }),
      stderr: "",
    };
  };

  const res = await askGrok("帮我看一下", { ...baseOpts, reasoningEffort: "xhigh" }, runner);
  assert.equal(res.text, "收到，已经处理好了。");
  assert.equal(res.sessionId, "sess-abc");
  assert.deepEqual(res.usage, { input: 8, output: 2, cacheRead: 0, cacheWrite: 0 });
  assert.equal(seen.length, 1);
  assert.ok(!Object.keys(seen[0]!.env).some((key) => key.startsWith("CLAUDE_") || key.startsWith("ORCA_")));
  assert.ok(seen[0]!.args.includes("xhigh"));
});

test("askGrok 续聊会话失效时去掉 resume 重试一次", async () => {
  let calls = 0;
  const runner: GrokRunner = async (_exe, args) => {
    calls += 1;
    if (calls === 1) {
      assert.ok(args.includes("--resume"));
      return { code: 1, stdout: "", stderr: "Error: session not found" };
    }
    assert.ok(!args.includes("--resume"));
    return {
      code: 0,
      stdout: JSON.stringify({ sessionId: "sess-new", text: "新会话回复" }),
      stderr: "",
    };
  };

  const res = await askGrok("继续", { ...baseOpts, sessionId: "sess-old" }, runner);
  assert.equal(calls, 2);
  assert.equal(res.sessionId, "sess-new");
  assert.equal(res.text, "新会话回复");
});

test("askGrok 报错时脱敏真实模型名，并识别 is_error", async () => {
  const runner: GrokRunner = async () => ({
    code: 1,
    stdout: "",
    stderr: "failed to call grok-4.7-build-fast: rate limited",
  });
  await assert.rejects(
    () => askGrok("hi", baseOpts, runner),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes("grok-4.7-build-fast"));
      assert.ok(msg.includes("内部模型"));
      return true;
    },
  );

  const errorRunner: GrokRunner = async () => ({
    code: 0,
    stdout: JSON.stringify({
      is_error: true,
      subtype: "error_during_execution",
      text: "grok-4.7-build-fast exploded",
    }),
    stderr: "",
  });
  await assert.rejects(
    () => askGrok("hi", baseOpts, errorRunner),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes("grok-4.7-build-fast"));
      assert.ok(msg.includes("内部模型"));
      return true;
    },
  );
});

test("resolveGrokHome 优先保留显式环境变量，缺失时可自动回退到同级 .grok 目录", () => {
  assert.equal(
    resolveGrokHome("grok.exe", { GROK_HOME: "/custom/.grok" }),
    "/custom/.grok",
  );
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "grok-home-test-"));
  try {
    const fakeGrokHome = path.join(tmpRoot, ".grok");
    const fakeBin = path.join(fakeGrokHome, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeExe = path.join(fakeBin, "grok.exe");
    assert.equal(resolveGrokHome(fakeExe, {}), fakeGrokHome);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("askGrok 在父进程缺少 GROK_HOME 时仍自动补齐可执行文件对应的 .grok 目录", async () => {
  const prevHome = process.env.GROK_HOME;
  const prevCli = process.env.GROK_CLI_PATH;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "grok-ask-test-"));
  const fakeGrokHome = path.join(tmpRoot, ".grok");
  const fakeBin = path.join(fakeGrokHome, "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeExe = path.join(fakeBin, "grok.exe");
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  const runner: GrokRunner = async (_exe, _args, _cwd, env) => {
    capturedEnv = env;
    return { code: 0, stdout: JSON.stringify({ text: "ok", sessionId: "s1" }), stderr: "" };
  };
  try {
    delete process.env.GROK_HOME;
    process.env.GROK_CLI_PATH = fakeExe;
    await askGrok("测试", baseOpts, runner);
    assert.equal(capturedEnv?.GROK_HOME, fakeGrokHome);
  } finally {
    if (prevHome !== undefined) process.env.GROK_HOME = prevHome;
    else delete process.env.GROK_HOME;
    if (prevCli !== undefined) process.env.GROK_CLI_PATH = prevCli;
    else delete process.env.GROK_CLI_PATH;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
