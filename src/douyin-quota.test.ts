import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beijingDayKey, consumeDouyinQuota } from "./douyin-quota.js";

test("北京时间日期在 UTC 16:00 跨天", () => {
  assert.equal(beijingDayKey(Date.parse("2026-11-01T15:59:00Z")), "2026-11-01");
  assert.equal(beijingDayKey(Date.parse("2026-11-01T16:00:00Z")), "2026-11-02");
});

test("同一用户每天 3 次，跨天清零，其他用户不受影响", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-quota-"));
  const day1 = Date.parse("2026-11-02T02:00:00Z");
  const day2 = Date.parse("2026-11-03T02:00:00Z");

  assert.deepEqual(consumeDouyinQuota("u1", 3, { dir, now: day1 }), {
    allowed: true,
    used: 1,
    limit: 3,
  });
  assert.equal(consumeDouyinQuota("u1", 3, { dir, now: day1 }).used, 2);
  assert.equal(consumeDouyinQuota("u1", 3, { dir, now: day1 }).used, 3);

  const denied = consumeDouyinQuota("u1", 3, { dir, now: day1 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.used, 3);

  // 另一个人是独立计数
  assert.equal(consumeDouyinQuota("u2", 3, { dir, now: day1 }).allowed, true);

  // 第二天同一用户恢复
  const nextDay = consumeDouyinQuota("u1", 3, { dir, now: day2 });
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.used, 1);
});

test("limit 为 0 或负数时视为不限", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-quota-"));
  const now = Date.parse("2026-11-02T02:00:00Z");
  for (let i = 0; i < 10; i += 1) {
    assert.equal(consumeDouyinQuota("u1", 0, { dir, now }).allowed, true);
  }
});
