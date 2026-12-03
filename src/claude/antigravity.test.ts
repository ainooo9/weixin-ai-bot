import test from "node:test";
import assert from "node:assert/strict";
import {
  askAntigravity,
  buildAntigravityArgs,
  buildAntigravityPrompt,
  parseAntigravityOutput,
  type AgyRunner,
} from "./antigravity.js";
import type { ClaudeOptions } from "./handler.js";

const baseOpts: ClaudeOptions = {
  model: "gemini-4-neon-high",
  maxTurns: 50,
  systemPrompt: "只用纯文本回复",
  cwd: process.cwd(),
  permissionMode: "bypassPermissions",
};

test("buildAntigravityPrompt 首轮拼接系统指令，续聊不再重复拼接", () => {
  const first = buildAntigravityPrompt("你好", baseOpts);
  assert.match(first, /系统指令/);
  assert.match(first, /只用纯文本回复/);
  assert.match(first, /你好/);

  const resumed = buildAntigravityPrompt("下一句", { ...baseOpts, sessionId: "conv-1" });
  assert.equal(resumed, "下一句");
});

test("buildAntigravityArgs 正确映射权限模式、模型与会话 ID", () => {
  const args = buildAntigravityArgs("hello", {
    model: "gemini-4-neon-high",
    permissionMode: "bypassPermissions",
    sessionId: "conv-123",
  });
  assert.deepEqual(args, [
    "--output-format",
    "json",
    "--disable-slash-commands",
    "--model",
    "gemini-4-neon-high",
    "--conversation",
    "conv-123",
    "--dangerously-skip-permissions",
    "-p",
    "hello",
  ]);

  const planArgs = buildAntigravityArgs("check", {
    model: "gemini-3.8-flash-low",
    permissionMode: "plan",
  });
  assert.ok(planArgs.includes("--mode"));
  assert.ok(planArgs.includes("plan"));
  assert.ok(!planArgs.includes("--dangerously-skip-permissions"));

  const sandboxArgs = buildAntigravityArgs("work", {
    model: "gemini-4-neon-high",
    permissionMode: "bypassPermissions",
    sandbox: true,
  });
  assert.ok(sandboxArgs.includes("--sandbox"));
  assert.ok(sandboxArgs.includes("--mode"));
  assert.ok(sandboxArgs.includes("accept-edits"));
  assert.ok(!sandboxArgs.includes("--dangerously-skip-permissions"));
});

test("parseAntigravityOutput 解析 JSON 输出、缓存 token 与前置日志行", () => {
  const stdout = [
    "Fetching something...",
    JSON.stringify({
      conversation_id: "396243f3-713f-4b5c-9bed-985e54f8d501",
      status: "SUCCESS",
      response: "OK\n",
      duration_seconds: 315.5,
      usage: {
        input_tokens: 12787,
        output_tokens: 2,
        cache_read_tokens: 8485,
      },
    }),
  ].join("\n");

  const parsed = parseAntigravityOutput(stdout);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.sessionId, "396243f3-713f-4b5c-9bed-985e54f8d501");
  assert.equal(parsed.text, "OK");
  assert.deepEqual(parsed.usage, {
    input: 12787,
    output: 2,
    cacheRead: 8485,
    cacheWrite: 0,
  });
});

test("askAntigravity 成功返回并隔离 CLAUDE_/ORCA_ 环境变量", async () => {
  const seenCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const runner: AgyRunner = async (_exe, args, _cwd, env) => {
    seenCalls.push({ args, env });
    return {
      code: 0,
      stdout: JSON.stringify({
        conversation_id: "conv-abc",
        status: "SUCCESS",
        response: "收到，已经处理好了。",
        usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50 },
      }),
      stderr: "",
    };
  };

  const res = await askAntigravity("帮我看一下", baseOpts, runner);
  assert.equal(res.text, "收到，已经处理好了。");
  assert.equal(res.sessionId, "conv-abc");
  assert.deepEqual(res.usage, { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 });
  assert.equal(seenCalls.length, 1);
  assert.ok(!Object.keys(seenCalls[0]!.env).some((k) => k.startsWith("CLAUDE_") || k.startsWith("ORCA_")));
});

test("askAntigravity 续聊会话失效时自动回退为新会话重试一次", async () => {
  let calls = 0;
  const runner: AgyRunner = async (_exe, args) => {
    calls += 1;
    if (calls === 1) {
      assert.ok(args.includes("--conversation"));
      return {
        code: 1,
        stdout: "",
        stderr: "Error: conversation not found",
      };
    }
    assert.ok(!args.includes("--conversation"));
    return {
      code: 0,
      stdout: JSON.stringify({
        conversation_id: "conv-fresh",
        status: "SUCCESS",
        response: "新会话回复",
      }),
      stderr: "",
    };
  };

  const res = await askAntigravity("继续", { ...baseOpts, sessionId: "conv-old" }, runner);
  assert.equal(calls, 2);
  assert.equal(res.sessionId, "conv-fresh");
  assert.equal(res.text, "新会话回复");
});

test("askAntigravity 报错时脱敏真实模型名", async () => {
  const runner: AgyRunner = async () => ({
    code: 1,
    stdout: "",
    stderr: "failed to call gemini-4-neon-high: rate limited",
  });

  await assert.rejects(
    () => askAntigravity("hi", baseOpts, runner),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes("gemini-4-neon-high"));
      assert.ok(msg.includes("内部模型"));
      return true;
    },
  );
});
