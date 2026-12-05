/**
 * CLI config tool: `npm run config -- --model claude-opus-4-6`
 *
 * Usage:
 *   npm run config                                  # Show current config
 *   npm run config -- --model claude-opus-4-6       # Set model
 *   npm run config -- --permission-mode auto        # Set permission mode
 *   npm run config -- --max-turns 5                 # Set max turns
 *   npm run config -- --system-prompt "..."         # Set system prompt
 *   npm run config -- --cwd /path/to/dir            # Set working directory
 *   npm run config -- --multi-turn true             # Enable multi-turn conversations
 *   npm run config -- --sandbox-mode true           # Enable/disable Docker multi-user sandbox
 *   npm run config -- --local-backend auto          # 自动识别当前/本机可用智能体
 *   npm run config -- --local-backend claude        # 手动指定引擎 (claude/antigravity/grok/codex/gemini/opencode/hermes/cursor/openai-api/custom)
 *   npm run config -- --default-backend openai-api  # 可选：设置外部新用户默认引擎（传 clear 恢复默认 Docker 沙箱）
 *   npm run config -- --allowed-users id1,id2       # Set allowed user IDs (comma-separated)
 *   npm run config -- --trusted-users id1           # Set trusted admin user IDs (comma-separated)
 */
import { ALL_LOCAL_BACKENDS, loadConfig, saveConfig, type LocalBackend, type PermissionMode } from "./store.js";
import { detectInstalledAgents } from "./agents/detect.js";

/** Full model IDs */
const KNOWN_MODELS = [
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-opus-4-1",
];

/** Claude Code model aliases — resolved by the Claude Code subprocess */
const MODEL_ALIASES: { alias: string; desc: string }[] = [
  { alias: "sonnet",     desc: "→ claude-sonnet-4-6" },
  { alias: "opus",       desc: "→ claude-opus-4-6" },
  { alias: "haiku",      desc: "→ claude-haiku-4-5-20251001" },
  { alias: "opusplan",   desc: "→ 规划用 Opus，执行用 Sonnet（推荐复杂任务）" },
  { alias: "sonnet[1m]", desc: "→ Sonnet + 100万 token 扩展上下文" },
  { alias: "opus[1m]",   desc: "→ Opus + 100万 token 扩展上下文" },
];

const PERMISSION_MODES: { mode: PermissionMode; desc: string }[] = [
  { mode: "acceptEdits",       desc: "通用推荐：自动批准文件编辑，兼容普通账号与第三方兼容 API" },
  { mode: "bypassPermissions", desc: "跳过所有检查（自动执行命令，适合全托管或容器隔离环境）" },
  { mode: "auto",              desc: "后台分类器检查每个操作（仅限 Claude Team/Enterprise 订阅）" },
  { mode: "plan",              desc: "只读模式，不执行修改" },
  { mode: "default",           desc: "每次操作都需确认（不适合 Bot）" },
  { mode: "dontAsk",           desc: "仅允许预设白名单工具" },
];

const VALID_MODES = PERMISSION_MODES.map((p) => p.mode);
const VALID_BACKENDS: readonly LocalBackend[] = ALL_LOCAL_BACKENDS;

function printConfig() {
  const config = loadConfig();
  console.log("\n=== 当前配置 ===");
  console.log(`本机引擎 (--local-backend):     ${config.localBackend}`);
  console.log(`模型 (--model):                 ${config.model}`);
  console.log(`权限模式 (--permission-mode):   ${config.permissionMode}`);
  console.log(`沙箱隔离 (--sandbox-mode):      ${config.sandboxMode ? "开启（支持添加多用户）" : "关闭（仅单人本机）"}`);
  console.log(`最大轮次 (--max-turns):         ${config.maxTurns}`);
  console.log(`工作目录 (--cwd):               ${config.cwd}`);
  console.log(`系统提示 (--system-prompt):     ${config.systemPrompt || "(无)"}`);
  console.log(`多轮对话 (--multi-turn):        ${config.multiTurn ? "开启" : "关闭"}`);
  console.log(`白名单 (--allowed-users):       ${config.allowedUsers?.length ? config.allowedUsers.join(", ") : "(空 — 危险，请尽快设置)"}`);
  console.log(`管理员 (--trusted-users):       ${config.trustedUsers?.length ? config.trustedUsers.join(", ") : "(无)"}`);
  console.log(`\n可用模型: ${KNOWN_MODELS.join(", ")}`);
  console.log("\n模型别名（Claude Code 子进程解析）:");
  for (const { alias, desc } of MODEL_ALIASES) {
    console.log(`  ${alias.padEnd(14)} ${desc}`);
  }
  console.log("\n权限模式:");
  for (const { mode, desc } of PERMISSION_MODES) {
    const marker = mode === config.permissionMode ? " ◄ 当前" : "";
    console.log(`  ${mode.padEnd(20)} ${desc}${marker}`);
  }
  console.log();
}

function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    printConfig();
    return;
  }

  let hasChanges = false;
  const updates: Record<string, unknown> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];

    switch (arg) {
      case "--model":
        if (!next) { console.error("--model 需要参数"); process.exit(1); }
        updates.model = next;
        i++;
        hasChanges = true;
        break;
      case "--permission-mode":
        if (!next) { console.error("--permission-mode 需要参数"); process.exit(1); }
        if (!VALID_MODES.includes(next as PermissionMode)) {
          console.error(`无效的权限模式: ${next}`);
          console.error(`可用模式: ${VALID_MODES.join(", ")}`);
          process.exit(1);
        }
        updates.permissionMode = next;
        i++;
        hasChanges = true;
        break;
      case "--max-turns":
        if (!next) { console.error("--max-turns 需要参数"); process.exit(1); }
        updates.maxTurns = parseInt(next, 10);
        if (isNaN(updates.maxTurns as number)) { console.error("--max-turns 必须是数字"); process.exit(1); }
        i++;
        hasChanges = true;
        break;
      case "--system-prompt":
        if (!next) { console.error("--system-prompt 需要参数"); process.exit(1); }
        updates.systemPrompt = next;
        i++;
        hasChanges = true;
        break;
      case "--cwd":
        if (!next) { console.error("--cwd 需要参数"); process.exit(1); }
        updates.cwd = next;
        i++;
        hasChanges = true;
        break;
      case "--multi-turn":
        if (!next || (next !== "true" && next !== "false")) {
          console.error("--multi-turn 需要参数 (true/false)");
          process.exit(1);
        }
        updates.multiTurn = next === "true";
        i++;
        hasChanges = true;
        break;
      case "--sandbox-mode":
        if (!next || (next !== "true" && next !== "false")) {
          console.error("--sandbox-mode 需要参数 (true/false)");
          process.exit(1);
        }
        updates.sandboxMode = next === "true";
        i++;
        hasChanges = true;
        break;
      case "--local-backend":
        if (next === "auto") {
          const detected = detectInstalledAgents();
          updates.localBackend = detected.recommended;
          if (loadConfig().permissionMode === "auto") {
            updates.permissionMode = "acceptEdits";
          }
          console.log(
            `🤖 自动识别引擎：${detected.recommended}（${detected.recommendedReason}）`,
          );
          i++;
          hasChanges = true;
          break;
        }
        if (!next || !VALID_BACKENDS.includes(next as LocalBackend)) {
          console.error(`无效的本机引擎: ${next ?? "(空)"}`);
          console.error(`可用引擎: auto, ${VALID_BACKENDS.join(", ")}`);
          process.exit(1);
        }
        updates.localBackend = next;
        i++;
        hasChanges = true;
        break;
      case "--default-backend": {
        if (!next) {
          console.error("--default-backend 需要参数（引擎名或 clear）");
          process.exit(1);
        }
        const curDefault = { ...(loadConfig().defaultPolicy || {}) };
        if (next === "clear" || next === "docker" || next === "none") {
          delete curDefault.backend;
        } else if (VALID_BACKENDS.includes(next as LocalBackend)) {
          curDefault.backend = next as LocalBackend;
        } else {
          console.error(`无效的默认引擎: ${next}`);
          console.error(`可用值: clear, ${VALID_BACKENDS.join(", ")}`);
          process.exit(1);
        }
        updates.defaultPolicy = curDefault;
        i++;
        hasChanges = true;
        break;
      }
      case "--allowed-users": {
        if (!next) { console.error("--allowed-users 需要参数（逗号分隔的微信 userId）"); process.exit(1); }
        const list = next.split(",").map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) { console.error("--allowed-users 不能为空列表"); process.exit(1); }
        updates.allowedUsers = [...new Set(list)];
        i++;
        hasChanges = true;
        break;
      }
      case "--trusted-users": {
        if (!next) { console.error("--trusted-users 需要参数（逗号分隔的微信 userId）"); process.exit(1); }
        const list = next.split(",").map((s) => s.trim()).filter(Boolean);
        updates.trustedUsers = [...new Set(list)];
        i++;
        hasChanges = true;
        break;
      }
      default:
        console.error(`未知参数: ${arg}`);
        process.exit(1);
    }
  }

  if (hasChanges) {
    saveConfig(updates);
    printConfig();
  }
}

main();
