import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildUsageGuide,
  hasSentUsageGuide,
  isAutoUsageGuideEnabled,
  isSimpleGreeting,
  isUsageGuideCommand,
  markUsageGuideSent,
  pickUsageGuideVariant,
  shouldAutoSendUsageGuide,
} from "./usage-guide.js";

const tempDirs: string[] = [];

function tempFile(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bot-usage-guide-${label}-`));
  tempDirs.push(dir);
  return path.join(dir, "usage-guide-state.json");
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 忽略临时目录清理错误 */
    }
  }
});

test("识别主动请求使用说明的常见说法和引用回复", () => {
  for (const text of [
    "使用说明",
    "使用手册",
    "帮助",
    "怎么用？",
    "功能",
    "你有什么功能?",
    "你支持哪些功能？",
    "/help",
    "HELP!",
    "[引用: 欢迎]\n使用说明",
  ]) {
    assert.equal(isUsageGuideCommand(text), true, text);
  }
  assert.equal(isUsageGuideCommand("帮我写一份产品使用说明"), false);
  assert.equal(isUsageGuideCommand("你好"), false);
});

test("识别简单打招呼，不把真实任务当成招呼", () => {
  for (const text of ["你好", "你好！", "在吗？", "hi", "Hello!", "测试", "开始"]) {
    assert.equal(isSimpleGreeting(text), true, text);
  }
  assert.equal(isSimpleGreeting("你好，帮我总结这篇文章"), false);
  assert.equal(isSimpleGreeting("帮我写一段文案"), false);
});

test("按用户权限档位选择对应版本，正文不含 Markdown 或内部词", () => {
  assert.equal(
    pickUsageGuideVariant({ isTrusted: true, useSandbox: false, network: "open" }),
    "trusted",
  );
  assert.equal(
    pickUsageGuideVariant({ isTrusted: false, useSandbox: true, network: "open" }),
    "sandbox-open",
  );
  assert.equal(
    pickUsageGuideVariant({ isTrusted: false, useSandbox: true, network: "gateway" }),
    "sandbox-gateway",
  );

  for (const variant of ["trusted", "sandbox-open", "sandbox-gateway"] as const) {
    const text = buildUsageGuide(variant);
    assert.ok(text.length > 100);
    assert.doesNotMatch(text, /\*\*|##|```/);
    assert.match(text, /使用说明/);
  }

  // 普通用户说明不暴露内部术语与管理员命令
  for (const variant of ["sandbox-open", "sandbox-gateway"] as const) {
    const text = buildUsageGuide(variant);
    assert.doesNotMatch(text, /sandbox|gateway|claude|grok|antigravity|添加用户|8787/i);
  }

  // 管理员版本包含“添加用户”与管理后台提示，并按 sandboxMode 区分文案
  const adminText = buildUsageGuide("trusted", { sandboxMode: true });
  assert.match(adminText, /添加用户/);
  assert.match(adminText, /直接.*二维码|生成二维码/);
  assert.match(adminText, /8787/);

  const adminSingle = buildUsageGuide("trusted", { sandboxMode: false });
  assert.match(adminSingle, /单人模式/);
  assert.match(adminSingle, /--sandbox-mode true/);
});

test("去重状态读写与 selftest 账号豁免", () => {
  const file = tempFile("state");
  assert.equal(hasSentUsageGuide("u1@im.wechat", file), false);
  assert.equal(shouldAutoSendUsageGuide("u1@im.wechat", file, {}), true);
  assert.equal(shouldAutoSendUsageGuide("selftest_1", file, {}), false);
  assert.equal(shouldAutoSendUsageGuide("u1@im.wechat", file, { BOT_AUTO_USAGE_GUIDE: "0" }), false);
  assert.equal(isAutoUsageGuideEnabled({ BOT_AUTO_USAGE_GUIDE: "false" }), false);
  assert.equal(isAutoUsageGuideEnabled({}), true);

  markUsageGuideSent("u1@im.wechat", "trusted", file, new Date("2026-12-03T12:00:00.000Z"));
  assert.equal(hasSentUsageGuide("u1@im.wechat", file), true);
  assert.equal(shouldAutoSendUsageGuide("u1@im.wechat", file, {}), false);
  assert.equal(hasSentUsageGuide("u2@im.wechat", file), false);
});

test("损坏的状态文件按未发送处理，不抛异常", () => {
  const file = tempFile("corrupt");
  fs.writeFileSync(file, "{broken json", "utf8");
  assert.equal(hasSentUsageGuide("u1@im.wechat", file), false);
});
