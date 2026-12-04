import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnvContent, loadEnvFile } from "../env.js";
import { resolveClaudeExecutable } from "./handler.js";
import { classifyFailure } from "../telemetry.js";

test("resolveClaudeExecutable 优先使用显式 CLAUDE_CODE_PATH", () => {
  const exe = resolveClaudeExecutable({
    env: { CLAUDE_CODE_PATH: "/custom/bin/claude" },
    bundledCliPath: "/fake/cli.js",
    exists: () => true,
  });
  assert.equal(exe, "/custom/bin/claude");
});

test("resolveClaudeExecutable 存在内置 SDK cli.js 时返回 undefined（免单独装全局 claude.exe）", () => {
  const exe = resolveClaudeExecutable({
    env: {},
    platform: "win32",
    homeDir: "C:\\Users\\demo",
    bundledCliPath: "/repo/node_modules/@anthropic-ai/claude-agent-sdk/cli.js",
    exists: (p) => p === "/repo/node_modules/@anthropic-ai/claude-agent-sdk/cli.js",
  });
  assert.equal(exe, undefined);
});

test("resolveClaudeExecutable 在 Windows 无内置 cli.js 时自动探测官方 native 安装路径", () => {
  const nativeExe = path.join("C:\\Users\\demo", ".local", "bin", "claude.exe");
  const exe = resolveClaudeExecutable({
    env: {},
    platform: "win32",
    homeDir: "C:\\Users\\demo",
    bundledCliPath: "/missing/cli.js",
    exists: (p) => p === nativeExe,
  });
  assert.equal(exe, nativeExe);
});

test("classifyFailure 将 Not logged in 与 missing api key 识别为 auth", () => {
  assert.equal(classifyFailure(new Error("Claude Code exited with code 1 | stderr: Not logged in")), "auth");
  assert.equal(classifyFailure(new Error("Please run /login to authenticate")), "auth");
  assert.equal(classifyFailure(new Error("invalid x-api-key")), "auth");
});

test("parseEnvContent 与 loadEnvFile 正确解析 .env 且不覆盖已有环境变量", () => {
  const parsed = parseEnvContent([
    "# comment",
    "ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic # inline note",
    "export ANTHROPIC_AUTH_TOKEN=\"test-token-value\"",
    "SINGLE_QUOTED='hello world'",
    "INVALID LINE",
  ].join("\n"));

  assert.equal(parsed.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
  assert.equal(parsed.ANTHROPIC_AUTH_TOKEN, "test-token-value");
  assert.equal(parsed.SINGLE_QUOTED, "hello world");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-env-test-"));
  try {
    const file = path.join(dir, ".env");
    fs.writeFileSync(file, "FOO=from_file\nBAR=from_file\n", "utf8");
    const target: NodeJS.ProcessEnv = { FOO: "already_set" };
    assert.equal(loadEnvFile(file, target), true);
    assert.equal(target.FOO, "already_set");
    assert.equal(target.BAR, "from_file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
