import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createInvite,
  extractInviteCodeFromText,
  formatCanonicalChannelUserId,
  isInviteAllowedForConfig,
  listInvites,
  redeemInvite,
  revokeInvite,
} from "./invites.js";
import {
  generateMultiPlatformInviteBundle,
  inspectConfiguredChannels,
} from "./qr-bundle.js";
import { splitTelegramText } from "./telegram.js";
import { parseFeishuTextContent, splitFeishuText } from "./feishu.js";

test("extractInviteCodeFromText 识别 /start /bind 邀请码与纯码，忽略普通聊天", () => {
  assert.equal(extractInviteCodeFromText("/start inv-2345abcd"), "INV-2345ABCD");
  assert.equal(extractInviteCodeFromText("/bind INV-7K4M9P2Q"), "INV-7K4M9P2Q");
  assert.equal(extractInviteCodeFromText("邀请码：INV-7K4M9P2Q"), "INV-7K4M9P2Q");
  assert.equal(extractInviteCodeFromText("绑定 INV-7K4M9P2Q"), "INV-7K4M9P2Q");
  assert.equal(extractInviteCodeFromText("INV-7K4M9P2Q"), "INV-7K4M9P2Q");
  assert.equal(extractInviteCodeFromText("/start"), null);
  assert.equal(extractInviteCodeFromText("你好，请问怎么用？"), null);
  assert.equal(formatCanonicalChannelUserId("telegram", "12345"), "tg:12345");
  assert.equal(formatCanonicalChannelUserId("feishu", "ou_abc"), "fs:ou_abc");
  assert.equal(formatCanonicalChannelUserId("wechat", "u1@im.wechat"), "u1@im.wechat");
});

test("createInvite / redeemInvite / revokeInvite 完整覆盖单次核销、幂等、用尽、过期与撤销", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-invite-test-"));
  const t0 = new Date("2026-12-05T00:00:00.000Z");
  try {
    const inv = createInvite({ remark: "客户王小明", ttlHours: 24, maxUses: 1, stateDir: dir, now: t0 });
    assert.match(inv.code, /^INV-[23456789A-HJ-NP-Z]{8}$/);
    assert.equal(listInvites({ stateDir: dir, now: t0 }).length, 1);

    // 首次核销成功
    const r1 = redeemInvite(inv.code, {
      platform: "telegram",
      externalUserId: "9001",
      displayHint: "Ming",
      stateDir: dir,
      now: t0,
    });
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.canonicalUserId, "tg:9001");
      assert.equal(r1.alreadyRedeemed, false);
    }

    // 同一用户重复发同一个邀请码幂等成功
    const rSame = redeemInvite(inv.code, {
      platform: "telegram",
      externalUserId: "9001",
      stateDir: dir,
      now: t0,
    });
    assert.equal(rSame.ok, true);
    if (rSame.ok) assert.equal(rSame.alreadyRedeemed, true);

    // 第二个人再扫同一单次码被拒绝
    const r2 = redeemInvite(inv.code, {
      platform: "feishu",
      externalUserId: "ou_other",
      stateDir: dir,
      now: t0,
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.reason, "exhausted");

    // 过期码被拒绝
    const expInv = createInvite({ ttlHours: 1, stateDir: dir, now: t0 });
    const later = new Date(t0.getTime() + 2 * 3600_000);
    const rExp = redeemInvite(expInv.code, {
      platform: "feishu",
      externalUserId: "ou_late",
      stateDir: dir,
      now: later,
    });
    assert.equal(rExp.ok, false);
    if (!rExp.ok) assert.equal(rExp.reason, "expired");

    // 撤销码被拒绝
    // 撤销码被拒绝（即使同一用户之前已核销过也不得绕过）
    assert.equal(revokeInvite(inv.code, dir), true);
    const rRevSame = redeemInvite(inv.code, {
      platform: "telegram",
      externalUserId: "9001",
      stateDir: dir,
      now: t0,
    });
    assert.equal(rRevSame.ok, false);
    if (!rRevSame.ok) assert.equal(rRevSame.reason, "revoked");

    // 单人无沙箱模式禁止生成/核销邀请码（纯对话 openai-api 除外）
    assert.equal(isInviteAllowedForConfig({ sandboxMode: false }), false);
    assert.equal(isInviteAllowedForConfig({ sandboxMode: true }), true);
    assert.equal(
      isInviteAllowedForConfig({ sandboxMode: false, defaultPolicy: { backend: "openai-api" } }),
      true,
    );

    const revInv = createInvite({ ttlHours: 24, stateDir: dir, now: t0 });
    assert.equal(revokeInvite(revInv.code, dir), true);
    const rRev = redeemInvite(revInv.code, {
      platform: "telegram",
      externalUserId: "9002",
      stateDir: dir,
      now: t0,
    });
    assert.equal(rRev.ok, false);
    if (!rRev.ok) assert.equal(rRev.reason, "revoked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generateMultiPlatformInviteBundle 生成微信+Telegram+飞书+QQ多平台 PNG 与单文件离线 HTML 邀请卡", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-qr-bundle-"));
  try {
    // 准备一个伪造的微信 PNG 二维码文件（合法 PNG 头）
    const fakeWxPng = path.join(dir, "wx.png");
    fs.writeFileSync(
      fakeWxPng,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );

    const env: NodeJS.ProcessEnv = {
      TELEGRAM_BOT_TOKEN: "123456:real_token_demo",
      TELEGRAM_BOT_USERNAME: "@demo_ai_bot",
      FEISHU_APP_ID: "cli_a1b2c3d4",
      FEISHU_APP_SECRET: "secret_value_demo",
      QQ_BOT_QR_URL: "https://qun.qq.com/qunpro/robot/qunshare?robot_uin=123456",
      QQ_BOT_NAME: "官方示例QQ助手",
    };

    const summary = inspectConfiguredChannels({ env, hasWechatCreds: true });
    assert.equal(summary.filter((c) => c.enabled).length, 4);

    const bundle = await generateMultiPlatformInviteBundle({
      remark: "新客户",
      wechatQrPngPath: fakeWxPng,
      stateDir: dir,
      env,
    });

    assert.equal(bundle.items.length, 4);
    assert.ok(fs.existsSync(bundle.htmlCardPath));
    for (const item of bundle.items) {
      assert.equal(fs.existsSync(item.pngPath), true);
      assert.ok(fs.statSync(item.pngPath).size > 8);
      assert.ok(item.dataUrl.startsWith("data:image/png;base64,"));
    }

    const tgItem = bundle.items.find((i) => i.platform === "telegram");
    assert.equal(tgItem?.joinUrl, `https://t.me/demo_ai_bot?start=${bundle.invite.code}`);
    assert.equal(tgItem?.needsCodeReply, false);

    const fsItem = bundle.items.find((i) => i.platform === "feishu");
    assert.equal(
      fsItem?.joinUrl,
      "https://applink.feishu.cn/client/bot/open?appId=cli_a1b2c3d4",
    );
    assert.equal(fsItem?.needsCodeReply, true);

    const html = fs.readFileSync(bundle.htmlCardPath, "utf8");
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes(bundle.invite.code));
    // 单文件离线：不含外部 CDN 脚本或样式表
    assert.equal(/<script[^>]+src="https?:\/\//i.test(html), false);
    assert.equal(/<link[^>]+href="https?:\/\//i.test(html), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Telegram / 飞书消息解析与安全分段", () => {
  assert.equal(
    parseFeishuTextContent(JSON.stringify({ text: "@_user_1  你好世界 " })),
    "你好世界",
  );
  assert.equal(parseFeishuTextContent("not json"), "");
  assert.equal(splitTelegramText("a".repeat(8500), 4000).length, 3);
  assert.equal(splitFeishuText("line1\nline2\nline3", 10).length, 3);
});
