/**
 * 外部聊天平台（Telegram / 飞书）统一消息路由。
 *
 * 复用与微信完全一致的：
 *   - config.json 白名单（allowedUsers）、管理员（trustedUsers）、身份映射（identityAliases）
 *   - 安全隔离：外部用户默认走 Docker 一户一容器强隔离（sandboxMode=true），
 *     若管理员单独指定了 userPolicies[id].backend 或 defaultPolicy.backend 则按软隔离工作目录 + 每日配额运行；
 *     单人本机模式（sandboxMode=false 且默认非纯对话 openai-api）禁止生成或核销邀请码
 *   - 一次性邀请码自助核销（仅加入 allowedUsers，绝不授予 trusted；被管理员移除的用户不可凭旧码自助复活）
 *   - 首次对话自动下发纯文本使用说明（src/usage-guide.ts）
 *   - 统一事件遥测（与管理后台一致：message_completed / message_failed / message_blocked / quota_denied / balance_denied / session_reset）
 */
import fs from "node:fs";
import path from "node:path";
import { askBackend } from "../agents/dispatch.js";
import { clearApiHistory } from "../agents/openai-api.js";
import { resolveLocalBackend, type LocalBackend } from "../agents/registry.js";
import { ANTIGRAVITY_SANDBOX_BOUNDARY_PROMPT, DEFAULT_ANTIGRAVITY_MODEL } from "../claude/antigravity.js";
import { applyModelPrivacyPrompt } from "../claude/concealment.js";
import { DEFAULT_GROK_MODEL, DEFAULT_GROK_REASONING_EFFORT } from "../claude/grok.js";
import {
  askInSandbox,
  checkSandboxQuota,
  recordSandboxUsage,
  resetSandboxFor,
  sandboxUserId,
} from "../claude/sandbox.js";
import {
  clearSessionId,
  getSessionId,
  loadConfig,
  setSessionId,
  STATE_DIR,
  type UserPolicy,
} from "../store.js";
import { classifyFailure, normalizeCost, normalizeUsage, recordEvent } from "../telemetry.js";
import {
  buildUsageGuide,
  isSimpleGreeting,
  isUsageGuideCommand,
  markUsageGuideSent,
  pickUsageGuideVariant,
  shouldAutoSendUsageGuide,
} from "../usage-guide.js";
import { toPlainText } from "../wechat-text.js";
import {
  extractInviteCodeFromText,
  formatCanonicalChannelUserId,
  grantInvitedUserAccess,
  INVITE_BLOCKED_BY_SANDBOX_MSG,
  isInviteAllowedForConfig,
  redeemInvite,
  type ChannelPlatform,
} from "./invites.js";

export type IncomingChannelMessage = {
  platform: ChannelPlatform;
  externalUserId: string;
  text: string;
  displayHint?: string;
  isPrivate: boolean;
};

export type ChannelReplySink = {
  sendText: (text: string) => Promise<void>;
  sendInviteBundle?: (remark?: string, createdBy?: string) => Promise<void>;
};

export type ChannelHandlerOptions = {
  /** 仅包裹实际模型调用的并发槽位执行器，避免鉴权/口令占用并发名额 */
  runWithSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
};

const RESET_SET = new Set(["新对话", "/reset", "/clear"]);
const INVITE_CMD_RE = /^(?:\/invite|多平台二维码|生成邀请码|添加多平台用户|添加用户)(?:\s+(.+))?$/i;
const LOCAL_TIMEOUT_MS = 10 * 60 * 1000;
const SANDBOX_TIMEOUT_MS = 5 * 60 * 1000;
const GROK_TIMEOUT_MS = 10 * 60 * 1000;

function raceTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label}超时（超过 ${Math.round(ms / 1000)} 秒）`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isEnvTelegramAdmin(platform: ChannelPlatform, externalUserId: string): boolean {
  if (platform !== "telegram") return false;
  const raw = process.env.TELEGRAM_ADMIN_IDS?.trim() || "";
  if (!raw) return false;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(externalUserId);
}

/** 处理来自 Telegram / 飞书 的一条文本消息。 */
export async function handleExternalChannelMessage(
  msg: IncomingChannelMessage,
  sink: ChannelReplySink,
  opts: ChannelHandlerOptions = {},
): Promise<void> {
  const canonicalId = formatCanonicalChannelUserId(msg.platform, msg.externalUserId);
  const config = loadConfig();
  const actorId = config.identityAliases?.[canonicalId] ?? canonicalId;
  const text = msg.text.trim();
  if (!text) return;

  const allowedUsers = config.allowedUsers ?? [];
  const trustedUsers = config.trustedUsers ?? [];
  const isTrusted =
    trustedUsers.includes(actorId) ||
    trustedUsers.includes(canonicalId) ||
    isEnvTelegramAdmin(msg.platform, msg.externalUserId);

  // 1. 一次性邀请码自助核销（支持 /start INV-XXXX、/bind INV-XXXX、邀请码 INV-XXXX）
  const inviteCode = extractInviteCodeFromText(text);
  if (inviteCode) {
    if (!isInviteAllowedForConfig(config)) {
      await sink.sendText(`❌ ${INVITE_BLOCKED_BY_SANDBOX_MSG}`);
      return;
    }
    const res = redeemInvite(inviteCode, {
      platform: msg.platform,
      externalUserId: msg.externalUserId,
      displayHint: msg.displayHint,
    });
    if (!res.ok) {
      await sink.sendText(`❌ ${res.message}`);
      return;
    }
    // 安全校验：已核销过的旧用户若已被管理员移出白名单，禁止凭旧邀请码自助复活
    if (res.alreadyRedeemed) {
      const stillAllowed =
        isTrusted ||
        allowedUsers.length === 0 ||
        allowedUsers.includes(actorId) ||
        allowedUsers.includes(canonicalId);
      if (!stillAllowed) {
        recordEvent({
          type: "message_blocked",
          platform: msg.platform,
          userId: canonicalId,
          reason: "revoked_user_reused_invite",
        });
        await sink.sendText("❌ 你的使用权限已被管理员移除，旧邀请码不可重复使用，请联系管理员重新开通。");
        return;
      }
      await sink.sendText("✅ 你已开通使用权限，直接发问题就可以开始聊！");
      return;
    }

    await grantInvitedUserAccess(canonicalId, res.invite.remark || msg.displayHint);
    const guide = buildUsageGuide("sandbox-gateway", { sandboxMode: config.sandboxMode });
    markUsageGuideSent(actorId, "sandbox-gateway");
    recordEvent({
      type: "invite_redeemed",
      platform: msg.platform,
      userId: canonicalId,
      code: res.invite.code,
    });
    const modeDesc = config.sandboxMode ? "独立隔离空间" : "纯对话模式";
    await sink.sendText(`✅ 邀请码核销成功，已为你自动开通 AI 助手（${modeDesc}）！\n\n${guide}`);
    return;
  }

  const isBareStart = /^\/start$/i.test(text);

  // 2. 权限校验（与微信一致：allowedUsers 为空时放行，非空时必须在名单或为管理员）
  const isAllowed =
    isTrusted ||
    allowedUsers.length === 0 ||
    allowedUsers.includes(actorId) ||
    allowedUsers.includes(canonicalId);

  if (!isAllowed) {
    recordEvent({
      type: "message_blocked",
      platform: msg.platform,
      userId: canonicalId,
      reason: "not_in_allowlist",
    });
    await sink.sendText(
      `你还没有使用权限。请联系管理员获取专属邀请码，收到后发送「/bind 邀请码」即可自动开通。\n你的平台 ID：${canonicalId}`,
    );
    return;
  }

  const policy: UserPolicy = {
    ...(config.defaultPolicy ?? { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 }),
    ...(config.userPolicies?.[actorId] ?? config.userPolicies?.[canonicalId] ?? {}),
  };
  const tier = isTrusted ? "trusted" : (policy.tier ?? "sandbox");
  const network = policy.network ?? "gateway";
  // 纯对话 openai-api 外部用户同样视为隔离档位（不碰宿主机文件）
  const pureApiSandbox = !isTrusted && tier !== "trusted" && policy.backend === "openai-api";
  const useSandbox = (config.sandboxMode || pureApiSandbox) && tier !== "trusted";
  const variant = pickUsageGuideVariant({ isTrusted, network, useSandbox });

  // 3. 管理员一键生成多平台邀请二维码合集
  const inviteMatch = INVITE_CMD_RE.exec(text);
  if (inviteMatch && isTrusted && sink.sendInviteBundle) {
    if (!isInviteAllowedForConfig(config)) {
      await sink.sendText(`❌ ${INVITE_BLOCKED_BY_SANDBOX_MSG}`);
      return;
    }
    const remark = inviteMatch[1]?.trim();
    await sink.sendInviteBundle(remark, canonicalId);
    return;
  }

  // 4. 清空会话（无论 multiTurn 开关如何都清干净 api-history）
  if (RESET_SET.has(text.toLowerCase()) || RESET_SET.has(text)) {
    clearSessionId(actorId);
    clearApiHistory(actorId);
    if (useSandbox && (!policy.backend || policy.backend === "claude")) {
      try {
        await resetSandboxFor(actorId);
      } catch (err) {
        console.error("[channel] 清理沙箱会话失败:", err instanceof Error ? err.message : err);
      }
    }
    recordEvent({
      type: "session_reset",
      platform: msg.platform,
      userId: canonicalId,
      tier,
    });
    await sink.sendText("✅ 已开启新对话，之前的聊天记忆已清空。");
    return;
  }

  // 5. 使用说明 / 首次打招呼
  if (isBareStart || isUsageGuideCommand(text)) {
    markUsageGuideSent(actorId, variant);
    await sink.sendText(buildUsageGuide(variant, { sandboxMode: config.sandboxMode }));
    return;
  }

  if (shouldAutoSendUsageGuide(actorId)) {
    markUsageGuideSent(actorId, variant);
    await sink.sendText(buildUsageGuide(variant, { sandboxMode: config.sandboxMode }));
    if (isSimpleGreeting(text)) return;
  }

  // 6. 引擎解析与执行
  const hasExplicitNonDockerBackend =
    useSandbox && Boolean(policy.backend) && policy.backend !== "claude";
  const useDockerSandbox = useSandbox && !hasExplicitNonDockerBackend;
  const activeBackend: LocalBackend = resolveLocalBackend(policy.backend, config.localBackend);
  const explicitPolicyModel = typeof policy.model === "string" && policy.model.trim() ? policy.model.trim() : "";
  // 非 claude/agy/grok 的新 CLI 引擎在没有显式 policy.model 覆盖时传空串，避免 config.model("claude-sonnet-4-6") 遮盖 *_MODEL 环境变量
  const callModel =
    explicitPolicyModel ||
    (activeBackend === "antigravity"
      ? config.antigravityModel || DEFAULT_ANTIGRAVITY_MODEL
      : activeBackend === "grok"
        ? config.grokModel || DEFAULT_GROK_MODEL
        : activeBackend === "claude"
          ? config.model
          : "");
  const effectiveModel = callModel || config.model;

  const startedAt = Date.now();
  const baseEvent = {
    platform: msg.platform,
    userId: canonicalId,
    ...(actorId !== canonicalId ? { actorId } : {}),
    tier,
    network,
    effectiveMode: (useSandbox ? "sandbox" : "local") as "sandbox" | "local",
    source: (useSandbox ? "sandbox" : "local") as "sandbox" | "local",
    model: useDockerSandbox ? explicitPolicyModel || undefined : effectiveModel,
  };
  recordEvent({
    type: "message_received",
    ...baseEvent,
    messageChars: text.length,
  });

  const runSlot = opts.runWithSlot ?? (async <T>(fn: () => Promise<T>) => fn());

  try {
    let replyText = "";
    let usageObj: unknown;
    let costUsd: number | null = null;

    if (useDockerSandbox) {
      const r = await runSlot(() =>
        raceTimeout(askInSandbox(actorId, text, policy), SANDBOX_TIMEOUT_MS, "沙箱处理"),
      );
      if (r.status === "quota_denied" || r.status === "balance_denied") {
        recordEvent({
          type: r.status,
          ...baseEvent,
          reason: r.reason || r.text,
          durationMs: Date.now() - startedAt,
        });
        await sink.sendText(toPlainText(r.text || r.reason || "今日对话额度已用完。"));
        return;
      }
      if (r.status === "error") {
        throw new Error(r.reason || r.text || "沙箱执行失败");
      }
      replyText = r.text;
      usageObj = r.usage;
    } else if (hasExplicitNonDockerBackend) {
      const quota = await checkSandboxQuota(actorId, policy);
      if (!quota.allowed) {
        recordEvent({
          type: "quota_denied",
          ...baseEvent,
          reason: quota.reason || "daily quota exceeded",
          durationMs: Date.now() - startedAt,
        });
        await sink.sendText(quota.reason ?? "今日对话额度已用完，明天零点自动重置。");
        return;
      }
      const userWorkDir = path.join(STATE_DIR, "channel-workspaces", sandboxUserId(actorId));
      fs.mkdirSync(userWorkDir, { recursive: true });
      const sysPrompt = applyModelPrivacyPrompt(
        [config.systemPrompt, ANTIGRAVITY_SANDBOX_BOUNDARY_PROMPT].filter(Boolean).join("\n\n"),
        tier,
      );
      const timeoutMs = activeBackend === "grok" ? GROK_TIMEOUT_MS : SANDBOX_TIMEOUT_MS;
      const r = await runSlot(() =>
        raceTimeout(
          askBackend(activeBackend, text, {
            model: callModel,
            maxTurns: config.maxTurns,
            systemPrompt: sysPrompt,
            cwd: userWorkDir,
            permissionMode: "acceptEdits",
            sandbox: true,
            reasoningEffort:
              policy.reasoningEffort || config.grokReasoningEffort || DEFAULT_GROK_REASONING_EFFORT,
            timeoutMs,
            ...(config.multiTurn
              ? { userKey: actorId, sessionId: getSessionId(actorId, activeBackend) }
              : {}),
          }),
          timeoutMs + 15_000,
          `${activeBackend} 沙箱处理`,
        ),
      );
      if (config.multiTurn && r.sessionId) setSessionId(actorId, r.sessionId, activeBackend);
      await recordSandboxUsage(actorId, r.usage);
      replyText = r.text;
      usageObj = r.usage;
      costUsd = normalizeCost(r.costUsd, r.modelCosts);
    } else {
      const sysPrompt = applyModelPrivacyPrompt(config.systemPrompt || "", tier);
      const timeoutMs = activeBackend === "grok" ? GROK_TIMEOUT_MS : LOCAL_TIMEOUT_MS;
      const r = await runSlot(() =>
        raceTimeout(
          askBackend(activeBackend, text, {
            model: callModel,
            maxTurns: config.maxTurns,
            systemPrompt: sysPrompt,
            cwd: config.cwd,
            permissionMode: config.permissionMode,
            reasoningEffort:
              policy.reasoningEffort || config.grokReasoningEffort || DEFAULT_GROK_REASONING_EFFORT,
            timeoutMs,
            ...(config.multiTurn
              ? { userKey: actorId, sessionId: getSessionId(actorId, activeBackend) }
              : {}),
          }),
          timeoutMs + 15_000,
          `${activeBackend} 处理`,
        ),
      );
      if (config.multiTurn && r.sessionId) setSessionId(actorId, r.sessionId, activeBackend);
      replyText = r.text;
      usageObj = r.usage;
      costUsd = normalizeCost(r.costUsd, r.modelCosts);
    }

    const finalText = toPlainText(replyText || "（未生成回复内容）");
    await sink.sendText(finalText);
    recordEvent({
      type: "message_completed",
      ...baseEvent,
      durationMs: Date.now() - startedAt,
      tokens: normalizeUsage(usageObj),
      costUsd,
      responseChars: finalText.length,
    });
  } catch (err) {
    const kind = classifyFailure(err);
    const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 200);
    recordEvent({
      type: "message_failed",
      ...baseEvent,
      failure: kind,
      reason,
      durationMs: Date.now() - startedAt,
    });
    const adminExtra = isTrusted ? `\n（管理员诊断：${reason}）` : "";
    await sink.sendText(`❌ 处理失败，请稍后重试或发「新对话」重来。${adminExtra}`);
  }
}
