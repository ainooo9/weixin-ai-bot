/**
 * 微信里“添加用户”固定流程的纯函数测试。
 * 不启动 Bot、不扫码、不访问网络；状态文件全部写在临时目录。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearAddFlowLock,
  clearPendingCandidate,
  clearPendingRemark,
  isAddFlowLockAlive,
  isAddUserCommand,
  isAddUserIntent,
  isCancelAddCommand,
  isConfirmRemarkCommand,
  isPendingRemarkExpired,
  isRejectRemarkCommand,
  isResendQrCommand,
  isSafeWechatId,
  isSkipRemarkCommand,
  markPendingPrompted,
  readAddFlowLock,
  readPendingRemark,
  setPendingCandidate,
  shouldPromptPendingRemark,
  stripQuotePrefix,
  validateRemark,
  writeAddFlowLock,
  writePendingRemark,
} from "./add-user.js";

const TEST_ROOT = process.env.BOT_TEST_TMP || os.tmpdir();
const tempDirs: string[] = [];

function tempDir(label: string): string {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, `bot-add-user-${label}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

test("识别添加用户命令的常见说法", () => {
  for (const text of [
    "添加用户",
    "添加一个用户",
    "添加微信用户",
    "添加一个微信用户",
    "帮我添加一个微信用户",
    "帮我加个微信用户吧",
    "添加一个微信bot用户",
    "添加一个微信机器人用户",
    "加个微信bot用户",
    "加一个微信",
    "新增用户",
    "新增一个微信用户",
    "请帮我添加新的微信用户。",
  ]) {
    assert.equal(isAddUserCommand(text), true, text);
  }
});

test("普通提问不触发添加用户", () => {
  for (const text of [
    "你好",
    "添加用户怎么弄",
    "添加微信bot用户怎么弄",
    "我要添加用户",
    "怎么添加微信用户",
    "查聊天 添加用户",
    "帮我看看这个文件",
  ]) {
    assert.equal(isAddUserCommand(text), false, text);
  }
});

test("自然说法也能识别为添加用户或附加账号", () => {
  for (const text of [
    "你帮我生成一个添加微信boot的新用户的二维码",
    "就是我需要添加一个微信BOT新用户的那个二维码",
    "就是我需要添加一个附加账号",
    "我需要添加一个附加账号来连接我的 Claude code",
    "添加微信bot新用户的skill失效了",
  ]) {
    assert.equal(isAddUserIntent(text), true, text);
  }
});

test("咨询、否定和只发二维码时不触发添加用户", () => {
  for (const text of [
    "添加用户怎么弄",
    "添加微信bot用户怎么弄",
    "怎么生成二维码",
    "二维码怎么弄",
    "不要添加用户",
    "取消添加",
    "把二维码发给我",
    "生成二维码",
    "微信二维码要多少钱",
  ]) {
    assert.equal(isAddUserIntent(text), false, text);
  }
});

test("识别重发二维码和取消添加", () => {
  for (const text of [
    "重发二维码",
    "重新发二维码",
    "二维码再发一次",
    "再发一遍二维码",
    "重新生成",
    "重新生成二维码",
    "再生成一张二维码",
  ]) {
    assert.equal(isResendQrCommand(text), true, text);
  }
  assert.equal(isResendQrCommand("二维码"), false);
  assert.equal(isResendQrCommand("重新输入"), false);

  for (const text of ["取消添加", "停止添加", "取消扫码"]) {
    assert.equal(isCancelAddCommand(text), true, text);
  }
  assert.equal(isCancelAddCommand("添加用户"), false);
});

test("识别跳过备注", () => {
  for (const text of ["跳过", "跳过备注", "不用了", "不设置", "不设置备注", "算了", "取消"]) {
    assert.equal(isSkipRemarkCommand(text), true, text);
  }
  assert.equal(isSkipRemarkCommand("张三-示例"), false);
});

test("识别备注确认和重新输入", () => {
  for (const text of ["是", "确认", "确认保存", "好的", "就这个"]) {
    assert.equal(isConfirmRemarkCommand(text), true, text);
  }
  for (const text of ["否", "不是", "重来", "重新输入", "换一个"]) {
    assert.equal(isRejectRemarkCommand(text), true, text);
  }
  assert.equal(isConfirmRemarkCommand("张三-示例"), false);
});

test("引用回复按去掉引用后的正文识别", () => {
  assert.equal(
    stripQuotePrefix("[引用: 新用户已经添加成功。]\n张三-示例"),
    "张三-示例",
  );
  assert.equal(stripQuotePrefix("[引用: 在吗]\n跳过"), "跳过");
  assert.equal(stripQuotePrefix("[引用: 添加用户]\n添加用户"), "添加用户");
  assert.equal(stripQuotePrefix("添加用户"), "添加用户");
});

test("微信 ID 只接受安全字符，且不能以短横线开头", () => {
  assert.equal(isSafeWechatId("o9cq800000000000000000000001@im.wechat"), true);
  assert.equal(isSafeWechatId("--share"), false);
  assert.equal(isSafeWechatId("-abc@im.wechat"), false);
  assert.equal(isSafeWechatId("a b@im.wechat"), false);
  assert.equal(isSafeWechatId(""), false);
});

test("备注名会去掉前缀和多余空白", () => {
  assert.deepEqual(validateRemark("  张三-示例  "), {
    ok: true,
    value: "张三-示例",
  });
  assert.deepEqual(validateRemark("备注：张三"), { ok: true, value: "张三" });
  assert.deepEqual(validateRemark("备注名：AI-OC"), { ok: true, value: "AI-OC" });
  assert.deepEqual(validateRemark("名字: 李四"), { ok: true, value: "李四" });
  assert.deepEqual(validateRemark("张三\n示例"), { ok: true, value: "张三 示例" });
});

test("备注名为空、超长或带控制字符时拒绝", () => {
  assert.deepEqual(validateRemark("   "), { ok: false, reason: "empty" });
  assert.deepEqual(validateRemark("备注："), { ok: false, reason: "empty" });
  assert.deepEqual(validateRemark("x".repeat(41)), { ok: false, reason: "too-long" });
  assert.deepEqual(validateRemark("张\u0000三"), { ok: false, reason: "control" });
});

test("待备注状态可以写入、读取、标记已询问并清除", () => {
  const file = path.join(tempDir("pending"), "pending.json");
  const now = new Date("2026-11-01T10:00:00.000Z");
  const written = writePendingRemark(
    {
      userId: "o9cqNEW@im.wechat",
      notifyUserId: "o9cqOWNER@im.wechat",
      accountId: "80new@im.bot",
    },
    file,
    now,
  );

  assert.equal(written.userId, "o9cqNEW@im.wechat");
  assert.equal(written.notifyUserId, "o9cqOWNER@im.wechat");
  assert.equal(written.accountId, "80new@im.bot");
  assert.equal(written.promptedAt, undefined);
  assert.equal(isPendingRemarkExpired(written, now), false);

  const read = readPendingRemark(file);
  assert.deepEqual(read, written);

  const prompted = markPendingPrompted(file, now);
  assert.equal(prompted?.promptedAt, now.toISOString());
  assert.equal(shouldPromptPendingRemark(prompted!, now), false);
  assert.equal(
    shouldPromptPendingRemark(prompted!, new Date(now.getTime() + 11 * 60 * 1000)),
    true,
  );

  clearPendingRemark(file);
  assert.equal(readPendingRemark(file), null);
});

test("待备注支持先存候选、再确认或重新输入", () => {
  const file = path.join(tempDir("candidate"), "pending.json");
  const now = new Date("2026-11-01T10:00:00.000Z");
  writePendingRemark(
    {
      userId: "o9cqNEW@im.wechat",
      notifyUserId: "o9cqOWNER@im.wechat",
    },
    file,
    now,
  );

  const withCandidate = setPendingCandidate("备注：张三-示例", file, now);
  assert.equal(withCandidate?.candidate, "张三-示例");
  assert.equal(withCandidate?.candidateAt, now.toISOString());
  // 已有候选时不再重复问“起个备注名”；10 分钟后才重新确认。
  assert.equal(shouldPromptPendingRemark(withCandidate!, now), false);
  assert.equal(
    shouldPromptPendingRemark(withCandidate!, new Date(now.getTime() + 11 * 60 * 1000)),
    true,
  );

  const cleared = clearPendingCandidate(file);
  assert.equal(cleared?.candidate, undefined);
  assert.equal(cleared?.candidateAt, undefined);
  assert.equal(readPendingRemark(file)?.userId, "o9cqNEW@im.wechat");

  assert.equal(setPendingCandidate("x".repeat(41), file, now), null);
  clearPendingRemark(file);
  assert.equal(readPendingRemark(file), null);
});

test("待备注超过 24 小时视为过期", () => {
  const file = path.join(tempDir("expired"), "pending.json");
  const now = new Date("2026-11-01T10:00:00.000Z");
  const pending = writePendingRemark(
    {
      userId: "o9cqNEW@im.wechat",
      notifyUserId: "o9cqOWNER@im.wechat",
    },
    file,
    now,
  );

  assert.equal(
    isPendingRemarkExpired(pending, new Date(now.getTime() + 23 * 60 * 60 * 1000)),
    false,
  );
  assert.equal(
    isPendingRemarkExpired(pending, new Date(now.getTime() + 25 * 60 * 60 * 1000)),
    true,
  );
});

test("添加流程锁可以写入、读取并清除", () => {
  const file = path.join(tempDir("lock"), "lock.json");
  const now = new Date("2026-11-01T10:00:00.000Z");
  writeAddFlowLock({ pid: process.pid, ownerUserId: "o9cqOWNER@im.wechat" }, file, now);

  const lock = readAddFlowLock(file);
  assert.equal(lock?.pid, process.pid);
  assert.equal(lock?.ownerUserId, "o9cqOWNER@im.wechat");
  assert.equal(lock?.startedAt, now.toISOString());

  clearAddFlowLock(file);
  assert.equal(readAddFlowLock(file), null);
});

test("添加流程锁超过时限按失效处理", () => {
  const file = path.join(tempDir("lock-old"), "lock.json");
  const old = new Date(Date.now() - 13 * 60 * 1000);
  writeAddFlowLock({ pid: process.pid, ownerUserId: "o9cqOWNER@im.wechat" }, file, old);

  const lock = readAddFlowLock(file);
  assert.ok(lock);
  assert.equal(isAddFlowLockAlive(lock!), false);
});

test("非法状态文件按空处理，不把坏数据当命令", () => {
  const file = path.join(tempDir("bad"), "bad.json");
  fs.writeFileSync(file, "{not json", "utf-8");
  assert.equal(readPendingRemark(file), null);
  assert.equal(readAddFlowLock(file), null);
});
