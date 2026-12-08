import test from "node:test";
import assert from "node:assert/strict";
import {
  describeFailure,
  formatAdminFailureHint,
  shouldResetStaleCursor,
} from "./index.js";

test("shouldResetStaleCursor 仅在非空游标连续 2 次 ret=-1 且无 errcode 时触发重置", () => {
  assert.equal(shouldResetStaleCursor({ ret: -1 }, "abc123", 1), false);
  assert.equal(shouldResetStaleCursor({ ret: -1 }, "abc123", 2), true);
  assert.equal(shouldResetStaleCursor({ ret: -1 }, "", 2), false);
  assert.equal(shouldResetStaleCursor({ ret: -1, errcode: -14 }, "abc123", 2), false);
  assert.equal(shouldResetStaleCursor({ ret: 500 }, "abc123", 3), false);
});

test("402 余额用尽与消费上限在 describeFailure 与管理员提示中准确归类", () => {
  const err = new Error(
    "API error (status 402 Payment Required): permission-denied: Your team has either used all available credits or reached its monthly spending limit.",
  );
  const info = describeFailure(err);
  assert.equal(info.label, "额度不足");
  const adminTip = formatAdminFailureHint(err);
  assert.match(adminTip, /余额用完|消费上限/);
  assert.match(adminTip, /8787/);
});

test("401 鉴权失败与 Docker 故障返回对应管理员排查提示", () => {
  assert.match(formatAdminFailureHint(new Error("401 invalid api key")), /API 密钥无效|登录已过期/);
  assert.match(formatAdminFailureHint(new Error("Cannot connect to the Docker daemon")), /sandbox-mode false/);
  assert.match(formatAdminFailureHint(new Error("request timed out")), /新对话/);
});
