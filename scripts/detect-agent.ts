/**
 * 自动检测并可选一键绑定用户当前正在使用的智能体引擎。
 *
 * 用法：
 *   npm run detect-agent            # 大白话列出所有检测到的智能体与推荐项
 *   npm run detect-agent -- --json  # 输出 JSON（供 AI 安装助手解析）
 *   npm run detect-agent -- --apply # 自动把推荐引擎写入 ~/.weixin-claude-bot/config.json
 */
import { loadDotEnvOnce } from "../src/env.js";
import { detectInstalledAgents } from "../src/agents/detect.js";
import { BACKEND_META } from "../src/agents/registry.js";
import { loadConfig, saveConfig } from "../src/store.js";

loadDotEnvOnce();

function main() {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has("--json");
  const apply = args.has("--apply");

  const report = detectInstalledAgents();
  let applied = false;

  if (apply) {
    const current = loadConfig();
    const meta = BACKEND_META[report.recommended];
    saveConfig(
      {
        localBackend: report.recommended,
        ...(current.permissionMode === "auto" ? { permissionMode: "acceptEdits" } : {}),
        ...(report.recommended === "antigravity" && !current.antigravityModel
          ? { antigravityModel: meta.defaultModel }
          : {}),
        ...(report.recommended === "grok" && !current.grokModel
          ? { grokModel: meta.defaultModel }
          : {}),
      },
      { silent: asJson },
    );
    applied = true;
  }

  if (asJson) {
    console.log(JSON.stringify({ ...report, applied }, null, 2));
    return;
  }

  console.log("\n=== 本机智能体自动识别 ===");
  console.log(
    `当前宿主智能体: ${
      report.callerAgent
        ? `${BACKEND_META[report.callerAgent].shortLabel}（${report.callerReason}）`
        : report.callerReason
    }`,
  );
  console.log(
    `推荐默认引擎:   ${report.recommended}（${report.recommendedReady ? "✅ 已就绪" : "⚠️ 需先填密钥或登录"}）`,
  );
  console.log(`推荐理由:       ${report.recommendedReason}\n`);

  for (const item of report.agents) {
    const icon = item.ready ? "✅" : item.installed ? "⚠️" : "➖";
    const tag = item.isCaller ? " ◄ 你正在用的 AI" : "";
    console.log(`${icon} ${item.id.padEnd(12)} ${item.detail}${tag}`);
  }

  if (applied) {
    console.log(`\n✅ 已自动写入 config.json：localBackend = "${report.recommended}"`);
  } else {
    console.log("\n提示：运行 `npm run detect-agent -- --apply` 可一键写入推荐引擎。");
  }
  console.log();
}

main();
