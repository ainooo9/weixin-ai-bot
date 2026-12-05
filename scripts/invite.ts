/**
 * 多平台邀请二维码合集一键生成工具。
 *
 * 用法：
 *   npm run invite                                  # 生成 1 份 24 小时单次有效的多平台邀请码与二维码合集
 *   npm run invite -- --remark "客户小王" --hours 48 # 带备注与有效期
 *   npm run invite -- --max-uses 5                  # 允许 5 人使用
 *   npm run invite -- --list                        # 查看所有有效邀请码
 *   npm run invite -- --revoke INV-XXXXXXXX         # 撤销某个邀请码
 *   npm run invite -- --json                        # JSON 格式输出
 */
import { loadDotEnvOnce } from "../src/env.js";
import {
  INVITE_BLOCKED_BY_SANDBOX_MSG,
  isInviteAllowedForConfig,
  listInvites,
  revokeInvite,
} from "../src/channels/invites.js";
import { loadConfig } from "../src/store.js";
import {
  generateMultiPlatformInviteBundle,
  inspectConfiguredChannels,
} from "../src/channels/qr-bundle.js";

loadDotEnvOnce();

async function main() {
  const args = process.argv.slice(2);
  let remark: string | undefined;
  let ttlHours = 24;
  let maxUses = 1;
  let asJson = false;
  let doList = false;
  let revokeCode: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = args[i + 1];
    if (a === "--remark" && next) {
      remark = next;
      i++;
    } else if (a === "--hours" && next) {
      ttlHours = Number(next) || 24;
      i++;
    } else if (a === "--max-uses" && next) {
      maxUses = Number(next) || 1;
      i++;
    } else if (a === "--revoke" && next) {
      revokeCode = next;
      i++;
    } else if (a === "--list") {
      doList = true;
    } else if (a === "--json") {
      asJson = true;
    }
  }

  if (revokeCode) {
    const ok = revokeInvite(revokeCode);
    if (asJson) {
      console.log(JSON.stringify({ ok, code: revokeCode }));
    } else {
      console.log(ok ? `✅ 已撤销邀请码：${revokeCode}` : `⚠️ 未找到有效邀请码：${revokeCode}`);
    }
    return;
  }

  if (doList) {
    const list = listInvites();
    const channels = inspectConfiguredChannels();
    if (asJson) {
      console.log(JSON.stringify({ channels, invites: list }, null, 2));
      return;
    }
    console.log("\n=== 当前有效邀请码 ===");
    if (list.length === 0) {
      console.log("（暂无有效邀请码，运行 `npm run invite` 生成）\n");
      return;
    }
    for (const item of list) {
      console.log(
        `· ${item.code}  已用 ${item.uses}/${item.maxUses}  过期 ${item.expiresAt}${item.remark ? `  备注: ${item.remark}` : ""}`,
      );
    }
    console.log();
    return;
  }

  const cfg = loadConfig();
  if (!isInviteAllowedForConfig(cfg)) {
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: INVITE_BLOCKED_BY_SANDBOX_MSG }));
    } else {
      console.error(`❌ ${INVITE_BLOCKED_BY_SANDBOX_MSG}`);
    }
    process.exit(1);
  }

  const bundle = await generateMultiPlatformInviteBundle({
    remark,
    ttlHours,
    maxUses,
    createdBy: "cli",
  });

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          invite: bundle.invite,
          outputDir: bundle.outputDir,
          htmlCardPath: bundle.htmlCardPath,
          items: bundle.items.map(({ dataUrl: _omit, ...rest }) => rest),
          unconfigured: bundle.unconfigured,
          shareText: bundle.shareText,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log("\n=== 多平台邀请二维码合集已生成 ===");
  console.log(`邀请码:       ${bundle.invite.code}`);
  if (bundle.invite.remark) console.log(`备注:         ${bundle.invite.remark}`);
  console.log(`有效期至:     ${bundle.invite.expiresAt}`);
  console.log(`离线选择卡片: ${bundle.htmlCardPath}`);
  console.log(`\n已生成二维码的平台 (${bundle.items.length} 个):`);
  if (bundle.items.length === 0) {
    console.log("  （暂无 Telegram / 飞书 / QQ 静态二维码；微信请在聊天里发「添加用户」或运行 npm run add-account 动态生成）");
  } else {
    for (const item of bundle.items) {
      console.log(`  ✅ ${item.name}: ${item.pngPath}`);
      if (item.joinUrl) console.log(`     链接: ${item.joinUrl}`);
    }
  }
  if (bundle.unconfigured.length > 0) {
    console.log("\n尚未启用的平台（可按 INSTALL-GUIDE.html 按需开启）:");
    for (const ch of bundle.unconfigured) {
      console.log(`  ➖ ${ch.name}: ${ch.detail}`);
    }
  }
  console.log("\n--- 可直接复制转发的文字 ---");
  console.log(bundle.shareText);
  console.log();
}

void main();
