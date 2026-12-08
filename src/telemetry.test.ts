/**
 * 遥测模块单元测试。只写临时目录，不碰真实状态。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyFailure,
  countTools,
  localDayKey,
  normalizeCost,
  normalizeUsage,
  recordEvent,
  writeHeartbeat,
} from "./telemetry.js";

test("normalizeUsage 支持 snake_case 与 camelCase，缺失/负数归零", () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 10, output_tokens: 2 }), {
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
  });

  assert.deepEqual(
    normalizeUsage({
      inputTokens: 5,
      outputTokens: 6,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 8,
    }),
    { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 },
  );

  assert.deepEqual(
    normalizeUsage({
      input_tokens: 12,
      output_tokens: 3,
      cache_read_tokens: 9,
    }),
    { input: 12, output: 3, cacheRead: 9, cacheWrite: 0 },
  );

  assert.deepEqual(normalizeUsage({ input_tokens: -1, output_tokens: "x" }), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });

  assert.deepEqual(normalizeUsage(null), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("normalizeCost 优先 total，缺失时汇总 modelUsage，仍无则 null", () => {
  assert.equal(normalizeCost(0.25, undefined), 0.25);
  assert.equal(
    normalizeCost(0, {
      "a-model": { costUSD: 0.1 },
      "b-model": { costUSD: 0.2 },
    }),
    0.30000000000000004,
  );
  assert.equal(normalizeCost(undefined, {}), null);
  assert.equal(normalizeCost(0, { "a-model": { costUSD: 0 } }), null);
});

test("classifyFailure 同时识别英文错误与沙箱中文文案", () => {
  assert.equal(classifyFailure(new Error("Request timed out")), "timeout");
  assert.equal(classifyFailure(new Error("quota exceeded")), "quota");
  assert.equal(
    classifyFailure(
      new Error(
        "API error (status 402 Payment Required): permission-denied: Your team has either used all available credits or reached its monthly spending limit.",
      ),
    ),
    "quota",
  );
  assert.equal(classifyFailure(new Error("401 unauthorized")), "auth");
  assert.equal(classifyFailure(new Error("permission-denied: invalid key")), "auth");
  assert.equal(classifyFailure(new Error("ENOENT: not found")), "missing");
  assert.equal(classifyFailure(new Error("Cannot connect to the Docker daemon")), "sandbox");
  assert.equal(classifyFailure(new Error("ECONNREFUSED")), "network");
  assert.equal(classifyFailure(new Error("⏱️ 超时：处理超过 180 秒")), "timeout");
  assert.equal(classifyFailure(new Error("📦 沙箱故障：Docker 没有运行")), "sandbox");
  assert.equal(classifyFailure(new Error("🌐 连接断开：容器里连不上模型服务")), "network");
  assert.equal(classifyFailure(new Error("something odd")), "unknown");
});

test("countTools 汇总工具调用次数", () => {
  assert.equal(countTools({ Bash: 2, Read: 1 }), 3);
  assert.equal(countTools(undefined), 0);
});

test("localDayKey 使用本地日期", () => {
  assert.equal(localDayKey(new Date(2026, 9, 31, 23, 59)), "2026-10-31");
  assert.equal(localDayKey(new Date(2026, 0, 1, 0, 1)), "2026-01-01");
});

test("recordEvent 写入按天切分的 JSONL，字段完整", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-telemetry-"));
  const now = new Date(2026, 9, 31, 14, 5, 12);
  recordEvent(
    {
      type: "message_completed",
      userId: "wx_demo",
      tokens: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 },
      costUsd: 0.01,
      durationMs: 123,
    },
    { dir, now },
  );

  const file = path.join(dir, "events-2026-10-31.jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]!);
  assert.equal(event.v, 1);
  assert.equal(event.type, "message_completed");
  assert.equal(event.day, "2026-10-31");
  assert.equal(event.hour, 14);
  assert.equal(event.dow, 6);
  assert.equal(event.userId, "wx_demo");
  assert.equal(event.tokens.cacheRead, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("事件写入失败不抛异常（遥测不能影响主流程）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-telemetry-fail-"));
  const blocker = path.join(dir, "telemetry");
  fs.writeFileSync(blocker, "i am a file, not a directory");
  assert.doesNotThrow(() => {
    recordEvent({ type: "bot_started" }, { dir: blocker });
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("writeHeartbeat 原子写并保留字段", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-heartbeat-"));
  writeHeartbeat({ pid: 123, model: "demo" }, { dir });
  const data = JSON.parse(fs.readFileSync(path.join(dir, "heartbeat.json"), "utf8"));
  assert.equal(data.pid, 123);
  assert.equal(data.model, "demo");
  fs.rmSync(dir, { recursive: true, force: true });
});
