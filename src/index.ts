/**
 * weixin-claude-bot — Bridge WeChat messages to Claude Code via iLink protocol.
 *
 * Flow: WeChat → ILinkClient.poll() → Claude Code SDK → ILinkClient.sendTextChunked() → WeChat
 */
import {
  ILinkClient,
  MessageType,
  MessageItemType,
  type WeixinMessage,
} from "weixin-ilink";
import { pathToFileURL, fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { askClaude, type ClaudeOptions, type ClaudeResponse } from "./claude/handler.js";
import {
  ANTIGRAVITY_SANDBOX_BOUNDARY_PROMPT,
  DEFAULT_ANTIGRAVITY_MODEL,
} from "./claude/antigravity.js";
import {
  DEFAULT_GROK_MODEL,
  DEFAULT_GROK_REASONING_EFFORT,
} from "./claude/grok.js";
import { askBackend } from "./agents/dispatch.js";
import { clearApiHistory } from "./agents/openai-api.js";
import { getBackendLabel, resolveLocalBackend } from "./agents/registry.js";
import {
  generateMultiPlatformInviteBundle,
  inspectConfiguredChannels,
} from "./channels/qr-bundle.js";
import {
  formatCanonicalChannelUserId,
  INVITE_BLOCKED_BY_SANDBOX_MSG,
  isInviteAllowedForConfig,
} from "./channels/invites.js";
import { handleExternalChannelMessage } from "./channels/runner.js";
import { startTelegramChannel } from "./channels/telegram.js";
import { startFeishuChannel } from "./channels/feishu.js";
import { applyModelPrivacyPrompt } from "./claude/concealment.js";
import { toPlainText } from "./wechat-text.js";
import {
  ADD_FLOW_LOCK_PATH,
  clearAddFlowLock,
  clearPendingCandidate,
  clearPendingRemark,
  isAddFlowLockAlive,
  isAddUserIntent,
  isCancelAddCommand,
  isConfirmRemarkCommand,
  isPendingRemarkExpired,
  isProcessAlive,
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
  type PendingRemark,
} from "./add-user.js";
import {
  canUseChatQuery,
  formatChatQueryResult,
  parseChatQuery,
  parseChatQueryFollowUp,
  type ChatQueryRequest,
  type ChatQueryResult,
} from "./chat-query.js";
import {
  attachSidecars,
  buildAttachmentPrompt,
  buildFilePrompt,
  buildLocalKnowledgePrompt,
  cleanupEmptyOutboxTurns,
  createOutboxTurn,
  downloadAttachments,
  extractAttachments,
  extractFinalTranscriptReply,
  listOutboxFiles,
  removeOutboxTurnIfEmpty,
  resolveWorkspace,
  sendOutboxFiles,
  type DownloadedAttachment,
  type UserWorkspace,
} from "./media.js";
import {
  askInSandbox,
  checkSandboxQuota,
  recordSandboxUsage,
  resetSandboxFor,
  sandboxUserId,
  shouldWarmupDockerSandbox,
  warmupSandbox,
  type SandboxResult,
} from "./claude/sandbox.js";
import {
  loadCredentials,
  loadConfig,
  loadExtraAccounts,
  loadSyncBufFor,
  saveSyncBufFor,
  loadContextTokens,
  getContextToken,
  setContextToken,
  loadSessionIds,
  getSessionId,
  setSessionId,
  clearSessionId,
  getConfigMtime,
  STATE_DIR,
  type BotConfig,
  type ChatQueryConfig,
  type Credentials,
  type LocalBackend,
  type UserPolicy,
} from "./store.js";
import {
  buildUsageGuide,
  isSimpleGreeting,
  isUsageGuideCommand,
  markUsageGuideSent,
  pickUsageGuideVariant,
  shouldAutoSendUsageGuide,
} from "./usage-guide.js";
import { consumeDouyinQuota } from "./douyin-quota.js";
import {
  classifyFailure,
  countTools,
  normalizeCost,
  normalizeUsage,
  recordEvent,
  writeHeartbeat,
} from "./telemetry.js";

const SESSION_EXPIRED_ERRCODE = -14;
const SESSION_PAUSE_MS = 60 * 60 * 1000; // 1 hour
const RESET_COMMANDS = new Set(["新对话", "/reset", "/clear"]);

// 所有会话都遵守：语音/视频转文案时只给最终成稿，不展示处理过程。
const TRANSCRIPT_OUTPUT_RULE =
  "当用户要求提取、整理或转写视频/语音文案时，只输出整理后的最终文案；不要输出时间戳、原始转写、识别存疑、纠错表、处理过程、工具或文件路径说明、标题、下一步建议或文件提议。";

// 慢请求提醒：超过这两个时间还没出结果，就先给用户发一条消息
const SLOW_NOTICE_MS = 10_000; // 10 秒还没回复（10 秒内答完不发等待提醒）
const LONG_NOTICE_MS = 45_000; // 45 秒还在跑

// 版本号写进心跳，后台用它确认跑的是哪一版
const BOT_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
})();

// --- 微信里“添加用户”固定流程 ---

const BOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADD_ACCOUNT_QR_PATH = path.join(STATE_DIR, "add-account-qr.png");
const ADD_ACCOUNT_RESULT_PATH = path.join(STATE_DIR, "add-account-result.json");
const ADD_FLOW_QR_WAIT_MS = 20_000;
// 扫码本身最多 8 分钟，重启还要等新 Bot 心跳（最多约 80 秒）；
// 监控必须比这两段都长，避免在重启途中把子进程杀掉。
const ADD_FLOW_TOTAL_MS = 11 * 60 * 1000;

const PENDING_REMARK_PROMPT =
  "新用户已经添加成功。请给这个新用户起个备注名，例如：姓名-用途。直接回复备注名就行；如果暂时不想设置，回“跳过”。";
const pendingRemarkConfirmPrompt = (name: string) =>
  `确认把“${name}”设为这个新用户的备注吗？回“是”保存，回“否”重新输入，回“跳过”不设置。`;

const ADD_QR_CAPTION =
  "用【要添加的那个微信】扫码，并在手机上点确认。二维码 8 分钟内有效。扫码成功后机器人会自动重启，然后我问你备注名。这张码只给这个微信扫，不要转发。";

const ADD_QR_REFRESH_CAPTION = "二维码已刷新，请用最新这张扫。";

type ActiveAddFlow = {
  ownerUserId: string;
  child: ChildProcess;
  startedAt: number;
  /** 已经处理过的二维码版本；初始为流程开始时间，只接受更新的图。 */
  qrMtime: number;
  logPath: string;
  cancelled: boolean;
};

let activeAddFlow: ActiveAddFlow | null = null;

// --- Message text extraction ---

function extractText(msg: WeixinMessage): string {
  if (!msg.item_list?.length) return "";
  for (const item of msg.item_list) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text) {
      const ref = item.ref_msg;
      if (ref?.title) {
        return `[引用: ${ref.title}]\n${item.text_item.text}`;
      }
      return item.text_item.text;
    }
    // Voice ASR transcript
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return item.voice_item.text;
    }
  }
  return "";
}

/** 这条消息里有没有语音（只记布尔值，不记转写文案）。 */
function hasVoiceMessage(msg: WeixinMessage): boolean {
  return !!msg.item_list?.some((item) => item.type === MessageItemType.VOICE);
}

/** 拒绝原因/错误文案截断，避免把长文本写进账本。 */
function truncateReason(text: string): string {
  return String(text || "").replace(/\s+/g, " ").slice(0, 200);
}

/** 配置热加载时只记录变化的顶层键名，不记录值。 */
function changedTopLevelKeys(before: object, after: object): string[] {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  return [...keys]
    .filter((key) => JSON.stringify(b[key]) !== JSON.stringify(a[key]))
    .sort();
}

function buildClaudeOptions(config: Required<BotConfig>): ClaudeOptions {
  return {
    model: config.model,
    maxTurns: config.maxTurns,
    systemPrompt: [config.systemPrompt, TRANSCRIPT_OUTPUT_RULE].filter(Boolean).join("\n\n"),
    cwd: config.cwd,
    permissionMode: config.permissionMode,
  };
}

// --- 慢请求提醒：先告诉用户"收到了"，避免以为机器人没反应 ---

function startSlowNotice(
  client: ILinkClient,
  userId: string,
  contextToken: string,
): { cancel: () => void } {
  let cancelled = false;
  const timers = [
    setTimeout(() => {
      if (cancelled) return;
      client
        .sendText(
          userId,
          "收到，正在处理中…这个问题可能要花几十秒，处理完我马上回给你。",
          contextToken,
        )
        .catch(() => {});
    }, SLOW_NOTICE_MS),
    setTimeout(() => {
      if (cancelled) return;
      client
        .sendText(
          userId,
          "还在处理，请再等我一会儿——复杂问题可能要几分钟，做完就发给你。",
          contextToken,
        )
        .catch(() => {});
    }, LONG_NOTICE_MS),
  ];
  return {
    cancel() {
      cancelled = true;
      for (const t of timers) clearTimeout(t);
    },
  };
}

// --- 并发控制：不同用户互不阻塞，同一个人的消息按顺序处理 ---

const MAX_CONCURRENT = 4;
const LOCAL_TIMEOUT_MS = 10 * 60 * 1000; // 本机直连最多跑 10 分钟
const SANDBOX_TIMEOUT_MS = 5 * 60 * 1000; // 沙箱最多等 5 分钟（容器自己 3 分钟就停）
const GROK_TIMEOUT_MS = 10 * 60 * 1000; // xhigh 经常超过沙箱的 5 分钟；到点由 grok 进程树自己结束

export class Limiter {
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  get busy(): boolean {
    return this.running >= this.max;
  }

  get pending(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<void> {
    if (this.running < this.max) {
      this.running += 1;
      return;
    }
    // 名额由 release() 直接转交，这里拿到时已经算在 running 里
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.running -= 1;
  }
}

const limiter = new Limiter(MAX_CONCURRENT);
const execFileAsync = promisify(execFile);

// 受控聊天查询的固定入口（可选插件）；路径通过环境变量配置。
const CHAT_QUERY_PYTHON =
  process.env.WECHAT_QUERY_PYTHON ||
  (process.platform === "win32" ? "python" : "python3");
const CHAT_QUERY_SCRIPT = (process.env.WECHAT_QUERY_SCRIPT || "").trim();
const CHAT_QUERY_TIMEOUT_MS = 30_000;
const CHAT_QUERY_PENDING_MS = 120_000;

// 抖音评论固定入口（可选插件）：脚本直接调外部接口，不经过模型，也不抓回复。
const DOUYIN_COMMENTS_SCRIPT =
  process.env.DOUYIN_COMMENTS_SCRIPT ||
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "scripts",
    "douyin-comments.py",
  );
const DOUYIN_TIMEOUT_MS = 300_000;
// 普通用户每天最多抓 3 次；直连本机的管理员账号不受这个限制。
const DOUYIN_DAILY_LIMIT = 3;
const DOUYIN_URL_PATTERN =
  /https?:\/\/(?:v\.douyin\.com\/[A-Za-z0-9_-]+\/?|(?:www\.)?douyin\.com\/(?:video\/\d+|share\/video\/\d+|[^\s]*[?&]modal_id=\d+))/i;

type PendingChatQuery = { limit: number; expiresAt: number };
// 已经问过“要查谁”的本人用户；只保存条数和过期时间，不保存聊天内容。
const pendingChatQueries = new Map<string, PendingChatQuery>();

const PENDING_FILES_MS = 24 * 60 * 60 * 1000;
const CANCEL_PENDING_FILES = new Set([
  "取消",
  "算了",
  "不用了",
  "先不处理",
  "先不处理了",
  "不处理了",
  "别处理了",
]);

type PendingFiles = { files: DownloadedAttachment[]; expiresAt: number };
// 用户只发了文件、还没说要做什么时，先把文件挂在这里；等要求到了再解析和调用模型。
const pendingFiles = new Map<string, PendingFiles>();

// --- 多账号：主账号（credentials.json）+ 附加账号（accounts.json） ---
//
// 微信平台一个机器人只绑定一个扫码微信号，所以"多个微信号"在微信这一层
// 必然是多个机器人账号。这里让它们共用一个进程、一套配置；再通过
// config.identityAliases 把附加账号映射到主身份，就能共用同一个
// Claude 会话、沙箱目录和配额。

type AccountContext = {
  accountId: string;
  baseUrl: string;
  botToken: string;
  isPrimary: boolean;
  /** 扫码绑定这个机器人的微信号 */
  ownerUserId?: string;
  client: ILinkClient;
};

function makeAccount(creds: Credentials, primary: boolean): AccountContext {
  const client = new ILinkClient({ baseUrl: creds.baseUrl, token: creds.botToken });
  client.cursor = loadSyncBufFor(creds.accountId, primary);
  return {
    accountId: creds.accountId,
    baseUrl: creds.baseUrl,
    botToken: creds.botToken,
    isPrimary: primary,
    ownerUserId: creds.userId,
    client,
  };
}

function loadAccounts(): AccountContext[] {
  const primary = loadCredentials();
  if (!primary) {
    return [];
  }

  const accounts = [makeAccount(primary, true)];
  const seen = new Set([primary.accountId]);
  for (const extra of loadExtraAccounts()) {
    if (seen.has(extra.accountId)) continue;
    seen.add(extra.accountId);
    accounts.push(makeAccount(extra, false));
  }
  return accounts;
}

const MULTI_QR_CMD_RE = /^(?:\/invite|(?:请)?(?:帮我)?(?:生成|发|来)?(?:多平台二维码|多平台邀请|邀请二维码|生成邀请码|添加多平台用户))(?:\s+(.+))?$/i;

/** 若同时配置了 Telegram / 飞书 / QQ 官方入口，随微信扫码一起发送多平台二维码供顾客任选。 */
async function sendCompanionPlatformQrs(
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
  accountCtx: MessageAccountContext,
  opts?: { wechatQrPngPath?: string; remark?: string; notifyWhenEmpty?: boolean },
): Promise<void> {
  if (!accountCtx.baseUrl || !accountCtx.botToken) return;
  const channels = inspectConfiguredChannels();
  const hasOther = channels.some((c) => c.platform !== "wechat" && c.enabled && c.joinUrl);
  if (!hasOther) {
    if (opts?.notifyWhenEmpty) {
      await client
        .sendText(
          fromUser,
          "当前仅启用了微信平台。如需同时发出 Telegram / 飞书 / QQ 二维码，请参考仓库 INSTALL-GUIDE.html 在 .env 中填入对应配置后重启。",
          contextToken,
        )
        .catch(() => {});
    }
    return;
  }

  try {
    const bundle = await generateMultiPlatformInviteBundle({
      remark: opts?.remark,
      createdBy: fromUser,
      wechatQrPngPath: opts?.wechatQrPngPath,
      includeWechatSlot: Boolean(opts?.wechatQrPngPath),
    });
    const extraItems = bundle.items.filter((i) => i.platform !== "wechat");
    if (extraItems.length === 0) {
      if (opts?.notifyWhenEmpty) {
        await client
          .sendText(
            fromUser,
            `当前仅启用了微信平台（邀请码 ${bundle.invite.code}）。如需同时发出 Telegram / 飞书 / QQ 二维码，请参考仓库 INSTALL-GUIDE.html 在 .env 中填入对应配置后重启。`,
            contextToken,
          )
          .catch(() => {});
      }
      return;
    }

    const outFiles = extraItems
      .filter((item) => fs.existsSync(item.pngPath))
      .slice(0, 4)
      .map((item) => ({
        path: item.pngPath,
        name: item.fileName,
        size: fs.statSync(item.pngPath).size,
        mediaType: 1 as const,
      }));
    if (outFiles.length > 0) {
      await sendOutboxFiles({
        baseUrl: accountCtx.baseUrl,
        token: accountCtx.botToken,
        toUser: fromUser,
        contextToken,
        files: outFiles,
      });
    }
    await client
      .sendText(
        fromUser,
        `同步附上其他已启用平台的二维码（共 ${extraItems.length} 个），顾客用哪个软件就扫哪个：\n\n${bundle.shareText}`,
        contextToken,
      )
      .catch(() => {});
  } catch (err) {
    console.error(
      "  [invite] 生成/发送多平台二维码失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** 配置热加载的共享状态：两个账号轮询都读这一份。 */
class ConfigState {
  config: Required<BotConfig>;
  claudeOpts: ClaudeOptions;
  private mtime: number;

  constructor() {
    this.config = loadConfig();
    this.mtime = getConfigMtime();
    this.claudeOpts = buildClaudeOptions(this.config);
  }

  reloadIfChanged(): void {
    const mtime = getConfigMtime();
    if (mtime === this.mtime) return;
    const prev = this.config;
    this.config = loadConfig();
    this.claudeOpts = buildClaudeOptions(this.config);
    this.mtime = mtime;
    const changed = changedTopLevelKeys(prev, this.config);
    console.log(`  🔄 配置已重新加载${changed.length ? `（变更：${changed.join(", ")}）` : ""}`);
    recordEvent({
      type: "config_reloaded",
      configMtime: mtime,
      changedKeys: changed,
    });
  }
}

/** 心跳里的最后轮询时间，两个账号共用。 */
let lastPollAt: string | null = null;

/** 同一个人的消息串行处理，避免两轮对话抢同一个会话 */
const userChains = new Map<string, Promise<void>>();

function enqueueForUser(userId: string, job: () => Promise<void>): void {
  const prev = userChains.get(userId) ?? Promise.resolve();
  const next = prev.then(job, job).catch((err) => {
    console.error("[queue] 任务异常:", err instanceof Error ? err.message : err);
  });
  userChains.set(userId, next);
  void next.then(() => {
    if (userChains.get(userId) === next) userChains.delete(userId);
  });
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label}超时（超过 ${Math.round(ms / 1000)} 秒）`)),
      ms,
    );
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// --- 失败原因分类：每种情况都回一条，并说清楚是哪一类 ---

type FailureInfo = { icon: string; label: string; hint: string };

/** 仅发给本机直连管理员的直白排查提示（不泄露密钥、Token 或真实模型名）。 */
export function formatAdminFailureHint(err: unknown): string {
  switch (classifyFailure(err)) {
    case "quota":
      return "（管理员提示：当前 AI 账号余额用完、触发月消费上限或频控，请充值/调高限额，或在 http://127.0.0.1:8787 切换其他引擎）";
    case "auth":
      return "（管理员提示：API 密钥无效或本机 AI 登录已过期，请核对 .env 密钥或重新登录后跑 npm run doctor -- --smoke）";
    case "sandbox":
      return "（管理员提示：Docker 未运行或沙箱镜像未就绪；单人免 Docker 可运行 npm run config -- --sandbox-mode false）";
    case "timeout":
      return "（管理员提示：当前模型响应超时，可换用更轻量/低推理模型，或发「新对话」清空旧上下文）";
    default:
      return "（管理员排查：请在电脑项目目录运行 npm run doctor -- --smoke 查看具体原因）";
  }
}

/** 微信服务端作废旧同步游标时持续返回 ret=-1（不带 errcode）；连续 2 次失败后应自动清空游标重连。 */
export function shouldResetStaleCursor(
  resp: { ret?: number; errcode?: number },
  cursor: string | undefined,
  consecutiveFailures: number,
): boolean {
  return resp.ret === -1 && !resp.errcode && Boolean(cursor) && consecutiveFailures >= 2;
}

export function describeFailure(err: unknown): FailureInfo {
  switch (classifyFailure(err)) {
    case "timeout":
      return {
        icon: "⏱️",
        label: "超时",
        hint: "这次跑得太久，我已经中断了。可以把问题拆小一点，或者发「新对话」重来。",
      };
    case "quota":
      return {
        icon: "💰",
        label: "额度不足",
        hint: "这是账户余额或频率额度的问题，需要管理员处理，稍后再试。",
      };
    case "auth":
      return {
        icon: "🔑",
        label: "授权失败",
        hint: "模型服务的密钥或权限有问题，需要管理员处理。",
      };
    case "missing":
      return {
        icon: "⚙️",
        label: "程序缺失",
        hint: "要运行的程序没找到（比如 Claude Code 或沙箱启动器），需要管理员检查安装。",
      };
    case "sandbox":
      return {
        icon: "📦",
        label: "沙箱故障",
        hint: "隔离容器启动失败，需要管理员检查 Docker 是否在运行。",
      };
    case "network":
      return {
        icon: "🌐",
        label: "连接断开",
        hint: "连不上模型服务，可能是网络或网关断了，稍后再试一次。",
      };
    default:
      return {
        icon: "❌",
        label: "处理失败",
        hint: "可以再发一次；如果一直失败，请联系管理员。",
      };
  }
}

/** 给管理员（trustedUsers）发通知，用他们最近一次的消息上下文。
 *  多账号时按"谁拥有这个微信号"选择发消息的机器人。 */
function accountForUser(
  accounts: AccountContext[],
  userId: string,
): AccountContext | undefined {
  return (
    accounts.find((item) => item.ownerUserId === userId) ??
    accounts.find((item) => item.isPrimary) ??
    accounts[0]
  );
}

async function notifyAdmins(
  accounts: AccountContext[],
  ids: string[],
  text: string,
): Promise<void> {
  for (const id of ids) {
    const token = getContextToken(id);
    if (!token) continue;
    const account = accountForUser(accounts, id);
    if (!account) continue;
    try {
      await account.client.sendText(id, text, token);
      console.log(`  📣 已通知管理员: ${id}`);
    } catch (err) {
      console.error(`  [notify] 通知 ${id} 失败:`, err instanceof Error ? err.message : err);
    }
  }
}

// --- 微信里“添加用户”固定流程 ---

type AddAccountResult = {
  status?: string;
  accountId?: string;
  userId?: string;
  updated?: boolean;
  shared?: boolean;
  alias?: string;
  displayName?: string | null;
  profileSaved?: boolean;
  pendingRemark?: boolean;
  restarted?: boolean;
  error?: string;
};

type QrFileInfo = { mtimeMs: number; size: number };

function readAddAccountResult(sinceMs = 0): AddAccountResult | null {
  try {
    const stat = fs.statSync(ADD_ACCOUNT_RESULT_PATH);
    if (stat.mtimeMs < sinceMs) return null;
    const parsed = JSON.parse(
      fs.readFileSync(ADD_ACCOUNT_RESULT_PATH, "utf-8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as AddAccountResult;
  } catch {
    return null;
  }
}

function isPngFile(file: string): boolean {
  let fd = -1;
  try {
    fd = fs.openSync(file, "r");
    const header = Buffer.alloc(8);
    const read = fs.readSync(fd, header, 0, 8, 0);
    return (
      read === 8 &&
      header.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 关不掉也不影响判断 */
      }
    }
  }
}

function qrFileInfo(file: string): QrFileInfo | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1000) return null;
    if (!isPngFile(file)) return null;
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/** 等二维码写完：连续两次看到相同大小和修改时间才发给用户，避免发半张图。 */
async function waitForQrFile(
  file: string,
  afterMtime: number,
  timeoutMs: number,
  shouldStop?: () => boolean,
): Promise<QrFileInfo | null> {
  const deadline = Date.now() + timeoutMs;
  let last: QrFileInfo | null = null;
  while (Date.now() <= deadline) {
    if (shouldStop?.()) return null;
    const info = qrFileInfo(file);
    if (info && info.mtimeMs > afterMtime) {
      if (last && last.mtimeMs === info.mtimeMs && last.size === info.size) return info;
      last = info;
      await sleep(300);
      continue;
    }
    last = null;
    if (Date.now() >= deadline) break;
    await sleep(250);
  }
  return null;
}

/** 把二维码当图片发到微信；失败时告诉本人可以重发，不把内部路径发出去。 */
async function sendQrToUser(
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
  accountCtx: MessageAccountContext,
  caption: string,
): Promise<boolean> {
  if (!accountCtx.baseUrl || !accountCtx.botToken) {
    await client
      .sendText(
        fromUser,
        "二维码发送功能没有配置好，暂时不能在微信里添加用户。",
        contextToken,
      )
      .catch(() => {});
    return false;
  }

  // 先复制一份再上传：二维码过期刷新时，避免读到写了一半的图。
  let snapshotDir = "";
  let snapshotPath = "";
  try {
    fs.mkdirSync(path.join(STATE_DIR, "tmp"), { recursive: true });
    snapshotDir = fs.mkdtempSync(path.join(STATE_DIR, "tmp", "add-user-qr-"));
    snapshotPath = path.join(snapshotDir, "qr.png");
    fs.copyFileSync(ADD_ACCOUNT_QR_PATH, snapshotPath);
  } catch {
    if (snapshotDir) {
      try {
        fs.rmSync(snapshotDir, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响回复 */
      }
    }
    await client
      .sendText(fromUser, "二维码还没生成好，稍等再回“重发二维码”。", contextToken)
      .catch(() => {});
    return false;
  }

  let size = 0;
  try {
    size = fs.statSync(snapshotPath).size;
  } catch {
    size = 0;
  }
  if (size < 1000 || !isPngFile(snapshotPath)) {
    try {
      fs.rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响回复 */
    }
    await client
      .sendText(fromUser, "二维码还没生成好，稍等再回“重发二维码”。", contextToken)
      .catch(() => {});
    return false;
  }

  try {
    const sent = await sendOutboxFiles({
      baseUrl: accountCtx.baseUrl,
      token: accountCtx.botToken,
      toUser: fromUser,
      contextToken,
      files: [
        {
          path: snapshotPath,
          name: "添加用户二维码.png",
          size,
          mediaType: 1,
        },
      ],
    });
    if (sent.sent > 0) {
      await client.sendText(fromUser, caption, contextToken).catch(() => {});
      return true;
    }
    const reason = sent.errors.join("；") || "未知原因";
    await client
      .sendText(
        fromUser,
        `二维码发送失败：${reason}。可以回“重发二维码”再试。`,
        contextToken,
      )
      .catch(() => {});
    return false;
  } catch (err) {
    console.error(
      "  [add-user] 二维码发送失败:",
      err instanceof Error ? err.message : err,
    );
    await client
      .sendText(fromUser, "二维码发送失败，可以回“重发二维码”再试。", contextToken)
      .catch(() => {});
    return false;
  } finally {
    try {
      fs.rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      /* 临时图删不掉也不影响主流程 */
    }
  }
}

function pendingRemarkForOwner(ownerUserId: string): PendingRemark | null {
  const pending = readPendingRemark();
  if (!pending) return null;
  if (isPendingRemarkExpired(pending)) {
    clearPendingRemark();
    return null;
  }
  return pending.notifyUserId === ownerUserId ? pending : null;
}

/** 机器人重启后主动问备注；没有发起人的消息上下文时，等他下次发消息再问。 */
async function maybePromptPendingRemark(
  accounts: AccountContext[],
  trustedUsers: string[],
  aliases: Record<string, string>,
): Promise<void> {
  const pending = readPendingRemark();
  if (!pending) return;
  if (isPendingRemarkExpired(pending)) {
    clearPendingRemark();
    return;
  }
  if (!isSafeWechatId(pending.notifyUserId) || !isSafeWechatId(pending.userId)) {
    console.error("  [add-user] 待备注状态里的 ID 不合法，已清除。");
    clearPendingRemark();
    return;
  }

  // 发起人必须是受信任的本人；身份别名也认。
  const alias = aliases[pending.notifyUserId];
  const notifyTrusted =
    trustedUsers.includes(pending.notifyUserId) ||
    (typeof alias === "string" && trustedUsers.includes(alias));
  if (!notifyTrusted) {
    console.error("  [add-user] 待备注的发起人不在信任名单，已清除。");
    clearPendingRemark();
    return;
  }

  // 新用户必须确实是这次扫码新增的机器人账号，防止伪造状态文件给任意用户改备注。
  if (!accounts.some((item) => item.ownerUserId === pending.userId)) {
    console.error("  [add-user] 待备注的新用户不在账号列表，已清除。");
    clearPendingRemark();
    return;
  }

  if (!shouldPromptPendingRemark(pending)) return;

  const token = getContextToken(pending.notifyUserId);
  if (!token) {
    console.log("  [add-user] 有待备注的新用户，但暂时没有发起人的消息上下文，等他下次发消息再问。");
    return;
  }
  const account = accountForUser(accounts, pending.notifyUserId);
  if (!account) return;

  const prompt = pending.candidate
    ? pendingRemarkConfirmPrompt(pending.candidate)
    : PENDING_REMARK_PROMPT;
  try {
    await account.client.sendText(pending.notifyUserId, prompt, token);
    markPendingPrompted();
    console.log(`  📝 已通过微信询问新用户备注: ${pending.userId}`);
  } catch (err) {
    console.error(
      "  [add-user] 询问备注失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

async function saveUserRemark(userId: string, displayName: string): Promise<boolean> {
  try {
    const mod = (await import(
      new URL("../admin/lib/profiles.mjs", import.meta.url).href
    )) as {
      updateUserProfile: (
        id: string,
        patch: { displayName: string },
        opts: { actor: string },
      ) => Promise<unknown>;
    };
    await mod.updateUserProfile(userId, { displayName }, { actor: "wechat-owner" });
    return true;
  } catch (err) {
    console.error(
      "  [add-user] 保存备注失败:",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

function killChild(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    execFile(
      "taskkill",
      ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true },
      () => {},
    );
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* 已经退出就忽略 */
  }
}

function killPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* 已经退出就忽略 */
  }
}

/** 锁里的 PID 必须确实是扫码子进程，避免 PID 被复用后误杀无关进程。 */
function isAddAccountProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "win32") return isProcessAlive(pid);
  try {
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}";`,
      "if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -like '*add-account.ts*') { '1' } else { '0' }",
    ].join(" ");
    const out = execFileSync("powershell", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    return out.trim() === "1";
  } catch {
    return false;
  }
}

function addResultFailureMessage(status: string | undefined): string {
  switch (status) {
    case "already-bound":
      return "这个微信之前已经绑定过机器人，没有新增账号。";
    case "same-account":
      return "扫的是主账号自己的机器人，没有新增账号。请用要添加的那个微信扫。";
    case "need_verifycode":
    case "verify_code_blocked":
      return "微信要求验证码，这次没有添加上，请稍后再试。";
    case "expired":
      return "二维码多次过期，流程结束。请重新发“添加用户”。";
    case "timeout":
      return "等待超时，流程结束。请重新发“添加用户”。";
    case "confirmed-without-credentials":
      return "扫码成功但微信没有返回完整凭证，请重新发“添加用户”再试。";
    case "config-unsafe":
      return "机器人没有开启沙箱隔离，为了安全没有添加这个用户。请先在后台开启沙箱，再重新发“添加用户”。";
    case "config-unreadable":
      return "机器人配置读取失败，为了不覆盖原有权限，已停止添加。请到后台检查配置后再试。";
    case "error":
      return "添加失败，请重新发“添加用户”再试；如果反复失败，需要看电脑日志。";
    default:
      return "添加流程没有完成，请重新发“添加用户”再试。";
  }
}

async function finishAddFlow(
  flow: ActiveAddFlow,
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
): Promise<void> {
  if (activeAddFlow === flow) activeAddFlow = null;
  if (flow.child.pid) clearAddFlowLock(ADD_FLOW_LOCK_PATH, flow.child.pid);
  try {
    fs.rmSync(ADD_ACCOUNT_QR_PATH, { force: true });
  } catch {
    /* 二维码删不掉时下次开始新流程还会再删 */
  }
  if (flow.cancelled) return;

  const result = readAddAccountResult(flow.startedAt - 1000);
  if (!result) {
    recordEvent({
      type: "add_user_finished",
      userId: fromUser,
      status: "missing-result",
    });
    await client
      .sendText(
        fromUser,
        "添加流程异常结束，没有拿到结果。请再发一次“添加用户”；如果反复失败，需要看电脑日志。",
        contextToken,
      )
      .catch(() => {});
    return;
  }
  recordEvent({
    type: "add_user_finished",
    userId: fromUser,
    status: result.status,
    restarted: result.restarted === true,
  });

  if (result.status === "added") {
    if (result.restarted) {
      // 正常成功时旧机器人已被停掉，这条通常发不出去；
      // 新机器人启动后会根据待备注状态继续问备注名。
      await client
        .sendText(fromUser, "新用户已添加，机器人正在重启；稍后会问你备注名。", contextToken)
        .catch(() => {});
    } else {
      await client
        .sendText(
          fromUser,
          "新用户已经写入，但机器人没有自动重启。需要管理员启动机器人后才能使用。",
          contextToken,
        )
        .catch(() => {});
    }
    return;
  }

  if (result.status === "error" && result.error) {
    console.error("  [add-user] 扫码流程报错:", result.error);
  }
  await client
    .sendText(fromUser, addResultFailureMessage(result.status), contextToken)
    .catch(() => {});
}

async function monitorAddFlow(
  flow: ActiveAddFlow,
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
  accountCtx: MessageAccountContext,
): Promise<void> {
  let exited = false;
  const onExit = () => {
    exited = true;
  };
  flow.child.once("exit", onExit);

  try {
    const first = await waitForQrFile(
      ADD_ACCOUNT_QR_PATH,
      flow.startedAt - 1000,
      ADD_FLOW_QR_WAIT_MS,
      () => exited,
    );
    if (activeAddFlow !== flow || flow.cancelled) return;
    if (exited) {
      await finishAddFlow(flow, client, fromUser, contextToken);
      return;
    }
    if (first) {
      flow.qrMtime = first.mtimeMs;
      await sendQrToUser(client, fromUser, contextToken, accountCtx, ADD_QR_CAPTION);
      await sendCompanionPlatformQrs(client, fromUser, contextToken, accountCtx, {
        wechatQrPngPath: ADD_ACCOUNT_QR_PATH,
      });
    } else {
      await client
        .sendText(fromUser, "二维码生成得有点慢，稍等一下。", contextToken)
        .catch(() => {});
    }

    const deadline = flow.startedAt + ADD_FLOW_TOTAL_MS;
    while (Date.now() < deadline) {
      if (activeAddFlow !== flow || flow.cancelled) return;
      if (exited) {
        await finishAddFlow(flow, client, fromUser, contextToken);
        return;
      }

      const next = await waitForQrFile(
        ADD_ACCOUNT_QR_PATH,
        flow.qrMtime,
        1000,
        () => exited,
      );
      if (activeAddFlow !== flow || flow.cancelled) return;
      if (next) {
        flow.qrMtime = next.mtimeMs;
        await sendQrToUser(
          client,
          fromUser,
          contextToken,
          accountCtx,
          ADD_QR_REFRESH_CAPTION,
        );
      }
    }

    if (activeAddFlow === flow) {
      flow.cancelled = true;
      activeAddFlow = null;
      killChild(flow.child);
      if (flow.child.pid) clearAddFlowLock(ADD_FLOW_LOCK_PATH, flow.child.pid);
      try {
        fs.rmSync(ADD_ACCOUNT_QR_PATH, { force: true });
      } catch {
        /* 删不掉也不影响结束流程 */
      }
      recordEvent({
        type: "add_user_finished",
        userId: fromUser,
        status: "timeout",
      });
      await client
        .sendText(fromUser, "添加流程超时，已经结束。请重新发“添加用户”。", contextToken)
        .catch(() => {});
    }
  } catch (err) {
    console.error(
      "  [add-user] 监控扫码流程失败:",
      err instanceof Error ? err.message : err,
    );
    if (activeAddFlow === flow) {
      activeAddFlow = null;
      if (flow.child.pid) clearAddFlowLock(ADD_FLOW_LOCK_PATH, flow.child.pid);
      try {
        fs.rmSync(ADD_ACCOUNT_QR_PATH, { force: true });
      } catch {
        /* 删不掉也不影响结束流程 */
      }
      recordEvent({
        type: "add_user_finished",
        userId: fromUser,
        status: "error",
      });
      await client
        .sendText(
          fromUser,
          "添加流程出了点问题，已经停下。请重新发“添加用户”再试。",
          contextToken,
        )
        .catch(() => {});
    }
  }
}

async function startAddUserFlow(
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
  accountCtx: MessageAccountContext,
): Promise<void> {
  if (!isSafeWechatId(fromUser)) {
    await client
      .sendText(fromUser, "这个账号标识不合法，不能通过这里添加用户。", contextToken)
      .catch(() => {});
    return;
  }
  if (!accountCtx.baseUrl || !accountCtx.botToken) {
    await client
      .sendText(
        fromUser,
        "二维码发送功能没有配置好，暂时不能在微信里添加用户。",
        contextToken,
      )
      .catch(() => {});
    return;
  }

  if (activeAddFlow) {
    await client
      .sendText(
        fromUser,
        "已经有一个添加流程在进行。要重发二维码回“重发二维码”，要停止回“取消添加”。",
        contextToken,
      )
      .catch(() => {});
    return;
  }

  const lock = readAddFlowLock();
  if (lock) {
    if (isAddFlowLockAlive(lock) && isAddAccountProcess(lock.pid)) {
      await client
        .sendText(
          fromUser,
          "已经有一个添加流程在进行。要重发二维码回“重发二维码”，要停止回“取消添加”。",
          contextToken,
        )
        .catch(() => {});
      return;
    }
    clearAddFlowLock(ADD_FLOW_LOCK_PATH, lock.pid);
  }

  const pending = readPendingRemark();
  if (pending) {
    if (isPendingRemarkExpired(pending)) {
      clearPendingRemark();
    } else if (pending.notifyUserId === fromUser) {
      await client
        .sendText(
          fromUser,
          "先把上一个新用户的备注设置好，或者回“跳过”，再加下一个。",
          contextToken,
        )
        .catch(() => {});
      return;
    }
  }

  // 清掉上一次的二维码和结果，避免把旧图或旧结果当成这次的成功。
  for (const file of [ADD_ACCOUNT_RESULT_PATH, ADD_ACCOUNT_QR_PATH]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 删不掉时后面的 mtime 判断仍会区分新旧 */
    }
  }

  const startedAt = Date.now();
  let logPath = "";
  try {
    const logDir = path.join(STATE_DIR, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    logPath = path.join(
      logDir,
      `add-user-${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}.log`,
    );
    const fd = fs.openSync(logPath, "a");
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        key === "CLAUDECODE" ||
        (key.startsWith("CLAUDE_") && key !== "CLAUDE_CODE_PATH") ||
        key.startsWith("ORCA_")
      ) {
        delete env[key];
      }
    }

    let child: ChildProcess | null = null;
    try {
      child = spawn(
        process.execPath,
        ["--import", "tsx", "src/add-account.ts", "--notify", fromUser, "--quiet", "--keep-terminal"],
        {
          cwd: BOT_ROOT,
          env,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", fd, fd],
        },
      );
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* 子进程已复制句柄，父进程这份关掉即可 */
      }
    }
    if (!child) throw new Error("扫码进程没有启动");

    const flow: ActiveAddFlow = {
      ownerUserId: fromUser,
      child,
      startedAt,
      qrMtime: startedAt - 1000,
      logPath,
      cancelled: false,
    };
    activeAddFlow = flow;
    recordEvent({
      type: "add_user_started",
      userId: fromUser,
      accountId: accountCtx.accountId,
    });
    console.log(`  [add-user] 扫码流程日志: ${logPath}`);

    if (child.pid) {
      try {
        writeAddFlowLock({ pid: child.pid, ownerUserId: fromUser });
      } catch (err) {
        console.error(
          "  [add-user] 写流程锁失败:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    child.once("error", (err) => {
      console.error("  [add-user] 启动扫码进程失败:", err.message);
      if (activeAddFlow !== flow) return;
      activeAddFlow = null;
      if (child?.pid) clearAddFlowLock(ADD_FLOW_LOCK_PATH, child.pid);
      client
        .sendText(
          fromUser,
          "启动扫码流程失败，请稍后重试；如果反复失败，需要管理员看日志。",
          contextToken,
        )
        .catch(() => {});
    });

    await client
      .sendText(fromUser, "正在生成二维码，马上发给你。", contextToken)
      .catch(() => {});
    void monitorAddFlow(flow, client, fromUser, contextToken, accountCtx);
  } catch (err) {
    activeAddFlow = null;
    console.error(
      "  [add-user] 启动扫码流程失败:",
      err instanceof Error ? err.message : err,
    );
    await client
      .sendText(fromUser, "启动扫码流程失败，请稍后重试。", contextToken)
      .catch(() => {});
  }
}

async function cancelAddFlow(
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
): Promise<void> {
  // 扫码已经成功、待备注已落盘：子进程正在重启 Bot，
  // 这时再杀进程树可能连新 Bot 一起杀掉，只能等它重启完。
  const pending = readPendingRemark();
  if (pending && pending.notifyUserId === fromUser && !isPendingRemarkExpired(pending)) {
    await client
      .sendText(
        fromUser,
        "已经扫码成功，机器人正在重启，不能再取消了。重启后会问你备注名。",
        contextToken,
      )
      .catch(() => {});
    return;
  }

  const flow = activeAddFlow;
  if (flow && flow.ownerUserId === fromUser) {
    flow.cancelled = true;
    activeAddFlow = null;
    killChild(flow.child);
    if (flow.child.pid) clearAddFlowLock(ADD_FLOW_LOCK_PATH, flow.child.pid);
    try {
      fs.rmSync(ADD_ACCOUNT_QR_PATH, { force: true });
    } catch {
      /* 删不掉也不影响取消 */
    }
    recordEvent({ type: "add_user_cancelled", userId: fromUser });
    await client.sendText(fromUser, "已取消添加流程。", contextToken).catch(() => {});
    return;
  }

  const lock = readAddFlowLock();
  if (lock && lock.ownerUserId === fromUser) {
    if (isAddFlowLockAlive(lock) && isAddAccountProcess(lock.pid)) {
      killPid(lock.pid);
      clearAddFlowLock(ADD_FLOW_LOCK_PATH, lock.pid);
      try {
        fs.rmSync(ADD_ACCOUNT_QR_PATH, { force: true });
      } catch {
        /* 删不掉也不影响取消 */
      }
      recordEvent({ type: "add_user_cancelled", userId: fromUser });
      await client.sendText(fromUser, "已取消添加流程。", contextToken).catch(() => {});
      return;
    }
    clearAddFlowLock(ADD_FLOW_LOCK_PATH, lock.pid);
  }
  await client
    .sendText(fromUser, "现在没有正在进行的添加流程。要加新用户，发“添加用户”。", contextToken)
    .catch(() => {});
}

async function resendAddQr(
  client: ILinkClient,
  fromUser: string,
  contextToken: string,
  accountCtx: MessageAccountContext,
): Promise<void> {
  const flow = activeAddFlow;
  let sinceMs = 0;
  if (flow && flow.ownerUserId === fromUser) {
    sinceMs = flow.startedAt - 1000;
  } else {
    // Bot 意外重启后内存里的流程没了，但子进程和锁还在，仍允许重发。
    const lock = readAddFlowLock();
    if (
      !lock ||
      lock.ownerUserId !== fromUser ||
      !isAddFlowLockAlive(lock) ||
      !isAddAccountProcess(lock.pid)
    ) {
      await client
        .sendText(fromUser, "现在没有正在进行的添加流程。要加新用户，发“添加用户”。", contextToken)
        .catch(() => {});
      return;
    }
    const started = Date.parse(lock.startedAt);
    sinceMs = Number.isFinite(started) ? started - 1000 : 0;
  }

  const info = await waitForQrFile(ADD_ACCOUNT_QR_PATH, sinceMs, 2000);
  if (!info) {
    await client
      .sendText(fromUser, "二维码还没生成好，稍等一下再回“重发二维码”。", contextToken)
      .catch(() => {});
    return;
  }
  await sendQrToUser(
    client,
    fromUser,
    contextToken,
    accountCtx,
    "重发的二维码，请用最新这张扫。",
  );
}

/**
 * 受控聊天查询：只在调用人通过白名单检查后执行，直接读本机微信库。
 * 不经过模型，也不进入沙箱；查询结果只发给发起人。
 */
async function handleChatQuery(
  client: ILinkClient,
  userId: string,
  contextToken: string,
  request: ChatQueryRequest,
): Promise<void> {
  if (!CHAT_QUERY_SCRIPT || !fs.existsSync(CHAT_QUERY_SCRIPT)) {
    await client
      .sendText(
        userId,
        "本地聊天记录查询插件尚未配置（请设置环境变量 WECHAT_QUERY_SCRIPT）。",
        contextToken,
      )
      .catch(() => {});
    return;
  }
  const tmpRoot = path.join(STATE_DIR, "tmp");
  let tmpDir = "";
  try {
    fs.mkdirSync(tmpRoot, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(tmpRoot, "chat-query-"));
    const outFile = path.join(tmpDir, "result.json");
    await execFileAsync(
      CHAT_QUERY_PYTHON,
      [
        CHAT_QUERY_SCRIPT,
        "--contact",
        request.contact,
        "--limit",
        String(request.limit),
        "--out",
        outFile,
      ],
      {
        timeout: CHAT_QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );

    let data: ChatQueryResult;
    try {
      data = JSON.parse(fs.readFileSync(outFile, "utf8")) as ChatQueryResult;
    } catch {
      data = { ok: false, error: "exception" };
    }

    const reply = formatChatQueryResult(data, request);
    await client.sendTextChunked(userId, reply, contextToken).catch(() => {});
    recordEvent({
      type: "chat_query",
      userId,
      tier: "trusted",
      effectiveMode: "local",
      source: "local",
      chatQueryOk: data.ok === true,
      chatQueryCount: data.count ?? 0,
      chatQueryLimit: request.limit,
    });
  } catch {
    // 不记录命令、联系人、路径或底层错误，避免把敏感信息写进日志。
    console.error("[chat-query] 查询失败");
    recordEvent({
      type: "chat_query",
      userId,
      tier: "trusted",
      effectiveMode: "local",
      source: "local",
      chatQueryOk: false,
      chatQueryLimit: request.limit,
    });
    await client
      .sendText(
        userId,
        "查询失败：本机微信库暂时读不到。请确认微信已登录、没有锁屏，然后再试。",
        contextToken,
      )
      .catch(() => {});
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* 临时文件清理失败不影响回复 */
      }
    }
  }
}

// --- Process a single inbound message ---

export type MessageAccountContext = {
  /** 这条消息来自哪个机器人账号 */
  accountId?: string;
  /** 这个账号的 iLink 地址和 token，发文件时申请上传地址要用 */
  baseUrl?: string;
  botToken?: string;
  /** 身份别名：把 from_user_id 映射到主身份 */
  identityAliases?: Record<string, string>;
  /** 全局默认的本机直连执行引擎 */
  localBackend?: LocalBackend;
  /** 全局默认的 Antigravity 模型 */
  antigravityModel?: string;
  /** backend=grok 时的默认模型和推理档位 */
  grokModel?: string;
  grokReasoningEffort?: string;
};

type DouyinScriptResult = {
  ok?: boolean;
  rows?: number;
  topLevelRows?: number;
  replyRows?: number;
  replyComments?: number;
  pages?: number;
  replyPages?: number;
  total?: number;
  failedPages?: number;
  replyFailedPages?: number;
  capped?: boolean;
  replyCapped?: boolean;
  timedOut?: boolean;
  replyTimedOut?: boolean;
  stalled?: boolean;
  exhausted?: boolean;
  timeLimitSec?: number;
  elapsedSec?: number;
  costUsd?: number;
  error?: string;
  out?: string;
};

function extractDouyinUrl(text: string): string | null {
  const match = text.match(DOUYIN_URL_PATTERN);
  return match ? match[0].replace(/[，。；！？、）】」』]+$/u, "") : null;
}

function isDouyinCommentRequest(text: string): boolean {
  return /评论|评论区|留言|excel|xlsx|表格|整理|导出/i.test(text);
}

/** 用户明确说“前 200 条”才限制条数；没说就抓全部可访问评论。 */
function parseDouyinLimit(text: string): number | null {
  const match = text.match(/(?:前|只要|先抓|抓|要)\s*(\d{1,4})\s*条/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 默认 120 秒上限；用户说“多抓一会儿”放宽到 180 秒，“不限时”传 0。 */
function parseDouyinTimeLimit(text: string): number | null {
  if (/不限时|抓到完|抓完为止/.test(text)) return 0;
  if (/多抓|久一点|两分钟|180\s*秒/.test(text)) return 180;
  if (/快一点|30\s*秒/.test(text)) return 30;
  return null;
}

function parseDouyinResult(output: string): DouyinScriptResult | null {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]) as DouyinScriptResult;
      if (parsed && typeof parsed === "object" && "ok" in parsed) return parsed;
    } catch {
      /* 不是结果行，继续往前找 */
    }
  }
  return null;
}

/**
 * 抖音评论：直接运行本机脚本生成 Excel，再通过当前机器人账号发回。
 * 不走模型，避免模型自己找接口、抓回复，最后撞上本机 10 分钟超时。
 */
async function handleDouyinComments(
  client: ILinkClient,
  userId: string,
  contextToken: string,
  url: string,
  limit: number | null,
  timeLimit: number | null,
  workspace: UserWorkspace,
  accountCtx: MessageAccountContext,
  tier: "trusted" | "sandbox",
  effectiveMode: "sandbox" | "local",
): Promise<void> {
  const outboxTurn = createOutboxTurn(workspace);
  const outPath = path.join(outboxTurn.hostDir, "抖音评论整理.xlsx");
  const python = process.env.BOT_PYTHON || "python";
  const args = ["-I", DOUYIN_COMMENTS_SCRIPT, url];
  if (limit !== null) {
    args.push("--limit", String(limit));
  }
  if (timeLimit !== null) {
    args.push("--time-limit", String(timeLimit));
  }
  args.push("--out", outPath);

  client.sendTyping(userId, contextToken).catch(() => {});
  try {
    let stdout = "";
    try {
      ({ stdout } = await execFileAsync(python, args, {
        timeout: DOUYIN_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }));
    } catch (err) {
      // 脚本失败时会把错误 JSON 打到 stdout，优先用它给用户看得懂的原因。
      const failedOutput =
        typeof (err as { stdout?: unknown }).stdout === "string"
          ? (err as { stdout: string }).stdout
          : "";
      const parsed = failedOutput ? parseDouyinResult(failedOutput) : null;
      const timedOut =
        (err as { killed?: boolean }).killed === true ||
        (err as { code?: unknown }).code === "ETIMEDOUT";
      const reason = timedOut
        ? "抓取超时，请稍后再试；也可以先只抓前 200 条。"
        : parsed?.error || (err instanceof Error ? err.message : "脚本运行失败");
      await client
        .sendText(userId, `这次没有抓到评论：${reason}`, contextToken)
        .catch(() => {});
      recordEvent({
        type: "douyin_comments",
        userId,
        tier,
        effectiveMode,
        source: "local",
        ok: false,
        reason: truncateReason(reason),
      });
      return;
    }

    const parsed = parseDouyinResult(stdout);
    if (!parsed?.ok || !fs.existsSync(outPath)) {
      const reason = parsed?.error || "脚本没有生成 Excel";
      await client
        .sendText(userId, `这次没有抓到评论：${reason}`, contextToken)
        .catch(() => {});
      recordEvent({
        type: "douyin_comments",
        userId,
        tier,
        effectiveMode,
        source: "local",
        ok: false,
        reason: truncateReason(reason),
      });
      return;
    }

    const rows = parsed.rows ?? 0;
    const replyRows = parsed.replyRows ?? 0;
    const topRows = parsed.topLevelRows;
    const detailText =
      typeof topRows === "number"
        ? replyRows > 0
          ? `，去重后为 ${topRows} 条一级评论加 ${replyRows} 条二级回复`
          : `，去重后为 ${topRows} 条一级评论`
        : "";
    const totalText =
      typeof parsed.total === "number" ? `，接口显示评论总数 ${parsed.total} 条` : "";
    const timeText =
      parsed.timedOut === true && typeof parsed.timeLimitSec === "number"
        ? `到 ${parsed.timeLimitSec} 秒上限，`
        : "";
    const stalledText =
      parsed.stalled === true ? "；接口限流，结果可能不全，建议隔一会儿重跑" : "";
    await client
      .sendText(
        userId,
        `${timeText}已抓取 ${rows} 条${detailText}${totalText}${stalledText}，Excel 正在发送。`,
        contextToken,
      )
      .catch(() => {});

    const files = listOutboxFiles(outboxTurn.hostDir, {
      since: outboxTurn.startedAt,
      rootDir: workspace.outboxHost,
    });
    const sent = await sendOutboxFiles({
      baseUrl: accountCtx.baseUrl ?? "",
      token: accountCtx.botToken ?? "",
      toUser: userId,
      contextToken,
      files,
    });
    recordEvent({
      type: "douyin_comments",
      userId,
      tier,
      effectiveMode,
      source: "local",
      ok: sent.sent > 0,
      rows,
      filesSent: sent.sent,
      timedOut: parsed.timedOut === true,
      elapsedSec: parsed.elapsedSec,
    });
    if (sent.sent === 0) {
      await client
        .sendText(
          userId,
          `Excel 已生成，但发送失败：${sent.errors.join("；") || "未知原因"}`,
          contextToken,
        )
        .catch(() => {});
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("  [douyin] 处理失败:", detail);
    await client
      .sendText(userId, "这次没有处理成功，请稍后再试。", contextToken)
      .catch(() => {});
    recordEvent({
      type: "douyin_comments",
      userId,
      tier,
      effectiveMode,
      source: "local",
      ok: false,
      reason: truncateReason(detail),
    });
  }
}


export async function handleMessage(
  client: ILinkClient,
  msg: WeixinMessage,
  claudeOpts: ClaudeOptions,
  multiTurn: boolean,
  allowedUsers: string[],
  sandboxMode: boolean,
  trustedUsers: string[],
  userPolicies: Record<string, UserPolicy>,
  defaultPolicy: UserPolicy,
  enqueuedAt: number = Date.now(),
  accountCtx: MessageAccountContext = {},
  chatQuery: ChatQueryConfig = {},
): Promise<void> {
  // Only process user messages
  if (msg.message_type !== MessageType.USER) return;

  const fromUser = msg.from_user_id;
  if (!fromUser) return;

  // 多账号共用一个 Claude：附加微信映射到主身份，
  // 之后所有会话记忆、沙箱目录、配额都按主身份算；回消息仍发给真实发送者。
  const actorId = accountCtx.identityAliases?.[fromUser] ?? fromUser;

  // context_token 先拿到：后面任何分支想回消息都得靠它
  if (msg.context_token) {
    setContextToken(fromUser, msg.context_token);
  }
  const contextToken = msg.context_token || getContextToken(fromUser);
  if (!contextToken) {
    console.error(`  [error] 没有 context_token for ${fromUser}，无法回复`);
    return;
  }

  // 白名单：名单非空时，只有名单里的人能用；其他人也回一句，别让人干等
  if (
    allowedUsers.length > 0 &&
    !allowedUsers.includes(fromUser) &&
    !allowedUsers.includes(actorId)
  ) {
    console.log(`  [blocked] 不在白名单，已拒绝: ${fromUser}`);
    recordEvent({
      type: "message_blocked",
      userId: fromUser,
      messageChars: extractText(msg).length,
      hasVoice: hasVoiceMessage(msg),
    });
    try {
      // 记下来，方便管理员知道是谁在申请使用
      fs.appendFileSync(
        path.join(STATE_DIR, "rejected-users.log"),
        `${new Date().toISOString()}\t${fromUser}\n`,
      );
    } catch {
      /* 写不了日志也不影响回复 */
    }
    await client
      .sendText(fromUser, "你还没有使用权限，请联系管理员开通后再试。", contextToken)
      .catch(() => {});
    return;
  }

  // 每个人的档位 = 默认档位 + 个人覆盖；trustedUsers 里的账号一律直连本机
  const policy: UserPolicy = {
    ...defaultPolicy,
    ...(userPolicies[actorId] ?? userPolicies[fromUser] ?? {}),
  };
  const isTrusted = trustedUsers.includes(actorId) || trustedUsers.includes(fromUser);
  const tier = isTrusted ? "trusted" : (policy.tier ?? "sandbox");
  const useSandbox = sandboxMode && tier !== "trusted";

  // 后台判断「谁真的有整机权限」靠 effectiveMode，而不是配置里写的档位：
  // sandboxMode 关闭时，tier=sandbox 的人实际也是本机直连。
  const network = policy.network ?? "gateway";
  const effectiveMode: "sandbox" | "local" = useSandbox ? "sandbox" : "local";
  const useExplicitSoftSandbox =
    useSandbox && Boolean(policy.backend) && policy.backend !== "claude";
  const useAntigravitySandbox = useSandbox && policy.backend === "antigravity";
  const useGrokSandbox = useSandbox && policy.backend === "grok";
  const useDockerSandbox = useSandbox && !useExplicitSoftSandbox;
  const localBackend: LocalBackend = resolveLocalBackend(policy.backend, accountCtx.localBackend);
  const grokPath = useGrokSandbox || (!useSandbox && localBackend === "grok");
  const antigravityPath = useAntigravitySandbox || (!useSandbox && localBackend === "antigravity");
  const explicitPolicyModel =
    typeof policy.model === "string" && policy.model.trim() ? policy.model.trim() : "";
  // 个人模型 → 当前引擎默认模型；Docker 沙箱没设置时由 launcher 回退到 sandbox.config.json。
  const effectiveModel =
    explicitPolicyModel ||
    (grokPath
      ? (accountCtx.grokModel?.trim() || DEFAULT_GROK_MODEL)
      : antigravityPath
        ? (accountCtx.antigravityModel?.trim() || DEFAULT_ANTIGRAVITY_MODEL)
        : claudeOpts.model);
  const grokEffort =
    (typeof policy.reasoningEffort === "string" && policy.reasoningEffort.trim()) ||
    accountCtx.grokReasoningEffort?.trim() ||
    DEFAULT_GROK_REASONING_EFFORT;
  const sandboxId = useSandbox ? sandboxUserId(actorId) : undefined;
  const hasVoice = hasVoiceMessage(msg);
  const text = extractText(msg);
  const attachments = extractAttachments(msg);
  const hasUserText = text.trim().length > 0;

  // 清理超过一天还没说明需求的暂存文件；临时文件本身留在 inbox，不主动删。
  for (const [userId, entry] of pendingFiles) {
    if (entry.expiresAt <= Date.now()) pendingFiles.delete(userId);
  }

  recordEvent({
    type: "message_received",
    userId: fromUser,
    ...(actorId !== fromUser ? { actorId } : {}),
    sandboxId,
    tier,
    network,
    effectiveMode,
    source: effectiveMode,
    model: useDockerSandbox ? policy.model ?? undefined : effectiveModel,
    messageChars: text.length,
    hasVoice,
    attachmentCount: attachments.length,
    attachmentKinds: attachments.map((item) => item.kind).join(","),
  });

  if (!text && attachments.length === 0) {
    console.log(`  [skip] 没有可读取的文字或文件 from ${fromUser}`);
    recordEvent({
      type: "message_skipped",
      userId: fromUser,
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
      messageChars: 0,
      hasVoice,
    });
    await client
      .sendText(
        fromUser,
        "这条消息里没有可读取的文字或文件。图片、PDF、Excel、Word、音频、视频可以直接发给我。",
        contextToken,
      )
      .catch(() => {});
    return;
  }

  console.log(
    `\n📩 收到消息 from ${fromUser}${actorId !== fromUser ? `（身份: ${actorId}）` : ""}: ${
      text ? `${text.substring(0, 80)}${text.length > 80 ? "..." : ""}` : `[文件 ${attachments.length} 个]`
    }`,
  );

  // Handle reset commands (同时清 api-history，即使 multiTurn=false 也允许手动清历史)
  if (attachments.length === 0 && RESET_COMMANDS.has(text.trim())) {
    clearSessionId(actorId);
    clearApiHistory(actorId);
    if (useSandbox) {
      try {
        await resetSandboxFor(actorId);
      } catch (err) {
        // 清不掉也继续，只记日志——不能因为重置失败就不回话
        console.error("  [reset] 清理沙箱会话失败:", err instanceof Error ? err.message : err);
      }
    }
    recordEvent({
      type: "session_reset",
      userId: fromUser,
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
    });
    pendingChatQueries.delete(fromUser);
    pendingFiles.delete(fromUser);
    await client.sendText(fromUser, "已开始新对话", contextToken).catch(() => {});
    console.log(`  🔄 已重置 ${fromUser} 的会话`);
    return;
  }

  // 微信里“添加用户”：只对直连本机的本人账号开放。
  // 直接启动固定扫码流程，不经过模型；普通/沙箱用户看不到这个入口。
  if (attachments.length === 0 && isTrusted && !useSandbox) {
    const trimmed = stripQuotePrefix(text);

    // 扫码流程进行中：允许本人重发二维码或取消，不让命令落到模型。
    if (activeAddFlow?.ownerUserId === fromUser) {
      if (isResendQrCommand(trimmed)) {
        await resendAddQr(client, fromUser, contextToken, accountCtx);
        return;
      }
      if (isCancelAddCommand(trimmed)) {
        await cancelAddFlow(client, fromUser, contextToken);
        return;
      }
    }

    // 扫码成功后待备注：先存候选，确认后才写入，避免普通消息被误当备注。
    const pendingRemark = pendingRemarkForOwner(fromUser);
    if (pendingRemark) {
      if (isAddUserIntent(trimmed)) {
        await client
          .sendText(
            fromUser,
            "先把上一个新用户的备注设置好，或者回“跳过”，再加下一个。",
            contextToken,
          )
          .catch(() => {});
        return;
      }

      // 先认“跳过”：即使提示还没发出去，本人说跳过也直接清掉。
      if (isSkipRemarkCommand(trimmed)) {
        clearPendingRemark();
        recordEvent({
          type: "add_user_remark_skipped",
          userId: fromUser,
          targetUserId: pendingRemark.userId,
        });
        await client
          .sendText(fromUser, "好，不设置备注。以后可以在后台补。", contextToken)
          .catch(() => {});
        return;
      }

      // 添加相关的命令不能被当成备注名；先明确告诉本人当前在等备注。
      if (
        isResendQrCommand(trimmed) ||
        isCancelAddCommand(trimmed) ||
        (chatQuery.enabled && parseChatQuery(trimmed, chatQuery))
      ) {
        await client
          .sendText(
            fromUser,
            "现在没有正在进行的添加流程。先把新用户备注设置好，或者回“跳过”。",
            contextToken,
          )
          .catch(() => {});
        return;
      }

      // 已经有候选备注：只认“是/否”，其他文字当作重新输入并再次确认。
      if (pendingRemark.candidate) {
        if (isConfirmRemarkCommand(trimmed)) {
          const saved = await saveUserRemark(
            pendingRemark.userId,
            pendingRemark.candidate,
          );
          if (saved) {
            clearPendingRemark();
            recordEvent({
              type: "add_user_remark_saved",
              userId: fromUser,
              targetUserId: pendingRemark.userId,
            });
            await client
              .sendText(
                fromUser,
                `已保存备注：${pendingRemark.candidate}。`,
                contextToken,
              )
              .catch(() => {});
          } else {
            await client
              .sendText(fromUser, "备注保存失败，请再发一次，或回“跳过”。", contextToken)
              .catch(() => {});
          }
          return;
        }
        if (isRejectRemarkCommand(trimmed)) {
          clearPendingCandidate();
          await client
            .sendText(fromUser, "好，请重新发备注名；回“跳过”可以不设置。", contextToken)
            .catch(() => {});
          return;
        }
      }

      // 没提示过才在消息分支补发提示；已经提示过就直接处理这条。
      // 不要在消息分支按 10 分钟重发，否则用户隔久了回复的备注会被吞掉。
      if (!pendingRemark.promptedAt && !pendingRemark.candidate) {
        try {
          await client.sendText(fromUser, PENDING_REMARK_PROMPT, contextToken);
          markPendingPrompted();
        } catch (err) {
          console.error(
            "  [add-user] 询问备注失败:",
            err instanceof Error ? err.message : err,
          );
        }
        return;
      }

      // 还没有候选时，“是/否”不是备注名，先请本人发真正的名字。
      if (
        !pendingRemark.candidate &&
        (isConfirmRemarkCommand(trimmed) || isRejectRemarkCommand(trimmed))
      ) {
        await client
          .sendText(
            fromUser,
            "请直接发备注名，例如：姓名-用途；回“跳过”可以不设置。",
            contextToken,
          )
          .catch(() => {});
        return;
      }

      if (trimmed) {
        const remark = validateRemark(trimmed);
        if (!remark.ok) {
          const message =
            remark.reason === "too-long"
              ? "备注名最多 40 个字，请再发一次；回“跳过”可以不设置。"
              : "备注名不能为空，也不能带控制字符。请再发一次；回“跳过”可以不设置。";
          await client.sendText(fromUser, message, contextToken).catch(() => {});
          return;
        }

        const updated = setPendingCandidate(remark.value);
        if (!updated) {
          await client
            .sendText(fromUser, "备注状态已失效，请重新发“添加用户”。", contextToken)
            .catch(() => {});
          return;
        }
        await client
          .sendText(fromUser, pendingRemarkConfirmPrompt(remark.value), contextToken)
          .catch(() => {});
        return;
      }
    }

    // Bot 意外重启后内存里的 activeAddFlow 会丢，但锁和子进程还在。
    // 待备注优先，这里只在没有待备注时处理扫码流程的取消/重发。
    const addLock = readAddFlowLock();
    if (
      addLock &&
      addLock.ownerUserId === fromUser &&
      isAddFlowLockAlive(addLock) &&
      isAddAccountProcess(addLock.pid)
    ) {
      if (isResendQrCommand(trimmed)) {
        await resendAddQr(client, fromUser, contextToken, accountCtx);
        return;
      }
      if (isCancelAddCommand(trimmed)) {
        await cancelAddFlow(client, fromUser, contextToken);
        return;
      }
    }

    const multiQrMatch = MULTI_QR_CMD_RE.exec(trimmed);
    if (multiQrMatch) {
      if (!isInviteAllowedForConfig({ sandboxMode, defaultPolicy })) {
        await client
          .sendText(fromUser, `❌ ${INVITE_BLOCKED_BY_SANDBOX_MSG}`, contextToken)
          .catch(() => {});
        return;
      }
      await sendCompanionPlatformQrs(client, fromUser, contextToken, accountCtx, {
        remark: multiQrMatch[1]?.trim(),
        notifyWhenEmpty: true,
      });
      return;
    }

    if (isAddUserIntent(trimmed)) {
      if (sandboxMode !== true) {
        await client
          .sendText(
            fromUser,
            "机器人尚未开启 Docker 沙箱隔离，为了安全暂时不能通过微信添加用户。请先在电脑完成沙箱配置，运行 npm run config -- --sandbox-mode true 并重启后，再发“添加用户”。",
            contextToken,
          )
          .catch(() => {});
        return;
      }
      // 添加流程会重启机器人，内存里的暂存文件和待查状态都会丢；先清干净。
      pendingChatQueries.delete(fromUser);
      pendingFiles.delete(fromUser);
      await startAddUserFlow(client, fromUser, contextToken, accountCtx);
      return;
    }
  }

  // 受控聊天查询：只对直连本机的本人账号开放，直接查本机微信库。
  // 直连账号默认就有权限，不再要求额外写进 chatQuery.users；
  // 普通用户和沙箱用户即使发同样的话也进不来。
  if (
    attachments.length === 0 &&
    canUseChatQuery({
      enabled: chatQuery.enabled,
      isTrusted,
      useSandbox,
    })
  ) {
    const request = parseChatQuery(text, chatQuery);
    if (request) {
      if (!request.contact) {
        // 没指定人：不默认查任何人，先追问；等本人回名字或“取消”。
        pendingChatQueries.set(fromUser, {
          limit: request.limit,
          expiresAt: Date.now() + CHAT_QUERY_PENDING_MS,
        });
        client.sendTyping(fromUser, contextToken).catch(() => {});
        await client
          .sendText(
            fromUser,
            "要查谁？直接回联系人名字，比如：王小明 20。不想查就回“取消”。",
            contextToken,
          )
          .catch(() => {});
        return;
      }

      pendingChatQueries.delete(fromUser);
      client.sendTyping(fromUser, contextToken).catch(() => {});
      await handleChatQuery(client, fromUser, contextToken, request);
      return;
    }

    const pending = pendingChatQueries.get(fromUser);
    if (pending && pending.expiresAt > Date.now()) {
      pendingChatQueries.delete(fromUser);
      const trimmed = text.trim();
      if (trimmed === "取消" || trimmed === "算了") {
        await client.sendText(fromUser, "好，不查了。", contextToken).catch(() => {});
        return;
      }

      const followUp = parseChatQueryFollowUp(trimmed, pending.limit, chatQuery);
      if (followUp.contact) {
        client.sendTyping(fromUser, contextToken).catch(() => {});
        await handleChatQuery(client, fromUser, contextToken, followUp);
        return;
      }

      // 回复里还是没名字（比如只回了数字）：保留待查状态，再问一次。
      pendingChatQueries.set(fromUser, {
        limit: pending.limit,
        expiresAt: Date.now() + CHAT_QUERY_PENDING_MS,
      });
      await client
        .sendText(
          fromUser,
          "要查谁？直接回联系人名字，比如：王小明 20。不想查就回“取消”。",
          contextToken,
        )
        .catch(() => {});
      return;
    }
    if (pending) pendingChatQueries.delete(fromUser);
  }

  // 暂存文件后用户说“取消/不用了”：只清掉暂存，不调用模型。
  const stagedFiles = pendingFiles.get(fromUser);
  if (
    stagedFiles &&
    attachments.length === 0 &&
    CANCEL_PENDING_FILES.has(text.trim())
  ) {
    pendingFiles.delete(fromUser);
    client.sendTyping(fromUser, contextToken).catch(() => {});
    await client.sendText(fromUser, "好，先不处理。", contextToken).catch(() => {});
    return;
  }

  // 使用说明：主动发“使用说明 / 帮助 / 怎么用”随时回发；新用户首次对话自动发一次。
  const guideVariant = pickUsageGuideVariant({ isTrusted, useSandbox, network });
  if (attachments.length === 0 && isUsageGuideCommand(text)) {
    const guideText = buildUsageGuide(guideVariant, { sandboxMode });
    try {
      await client.sendTextChunked(fromUser, guideText, contextToken);
      markUsageGuideSent(fromUser, guideVariant);
    } catch (err) {
      console.error(
        "  [usage-guide] 发送使用说明失败:",
        err instanceof Error ? err.message : err,
      );
    }
    return;
  }

  if (shouldAutoSendUsageGuide(fromUser)) {
    const guideText = buildUsageGuide(guideVariant, { sandboxMode });
    let sentGuide = false;
    try {
      await client.sendTextChunked(fromUser, guideText, contextToken);
      markUsageGuideSent(fromUser, guideVariant);
      sentGuide = true;
    } catch (err) {
      console.error(
        "  [usage-guide] 首次自动发送使用说明失败:",
        err instanceof Error ? err.message : err,
      );
    }
    // 首次仅打招呼（如“你好 / 在吗 / 测试”）且说明已成功发出，直接结束不再重复回复。
    if (sentGuide && attachments.length === 0 && isSimpleGreeting(text)) {
      return;
    }
  }

  // Show typing indicator (non-blocking, non-critical)
  client.sendTyping(fromUser, contextToken).catch(() => {});

  // 前面还有别人的任务在跑时，先告诉这个人"排上队了"，别让他以为没反应
  if (limiter.busy || limiter.pending > 0) {
    await client
      .sendText(
        fromUser,
        "现在正有别的任务在处理，你这条已经排上队，轮到我会马上开始。",
        contextToken,
      )
      .catch(() => {});
  }

  // 文件工作区：本机用户用配置里的 cwd，Docker 沙箱映射为 /work，本机 CLI 软隔离用宿主机隔离目录
  const workspace = resolveWorkspace(
    useSandbox,
    sandboxId,
    claudeOpts.cwd,
    !useExplicitSoftSandbox,
  );
  cleanupEmptyOutboxTurns(workspace);

  // 慢请求提醒：下载附件或模型处理超过几秒，就先告诉用户"收到了"
  const slowNotice = startSlowNotice(client, fromUser, contextToken);

  // 抖音评论：固定走本机脚本，不让模型自己找接口或抓回复。
  // 直连账号默认可用；其他用户按后台开关（默认开放），每人每天最多 3 次。
  if (attachments.length === 0) {
    const douyinUrl = extractDouyinUrl(text);
    if (douyinUrl && isDouyinCommentRequest(text)) {
      slowNotice.cancel();
      if (policy.douyinComments === false) {
        await client
          .sendText(fromUser, "抖音评论抓取暂未对你开放，请联系管理员。", contextToken)
          .catch(() => {});
        recordEvent({
          type: "douyin_comments",
          userId: fromUser,
          ...(actorId !== fromUser ? { actorId } : {}),
          sandboxId,
          tier,
          network,
          effectiveMode,
          source: "local",
          ok: false,
          reason: "douyin_comments_disabled",
        });
        return;
      }
      if (!isTrusted) {
        const quota = consumeDouyinQuota(actorId, DOUYIN_DAILY_LIMIT);
        if (!quota.allowed) {
          await client
            .sendText(
              fromUser,
              `今天的抖音评论抓取次数已经用完（每人每天 ${quota.limit} 次），明天再试。`,
              contextToken,
            )
            .catch(() => {});
          recordEvent({
            type: "douyin_comments",
            userId: fromUser,
            ...(actorId !== fromUser ? { actorId } : {}),
            sandboxId,
            tier,
            network,
            effectiveMode,
            source: "local",
            ok: false,
            reason: "daily_quota_exhausted",
          });
          return;
        }
      }
      await handleDouyinComments(
        client,
        fromUser,
        contextToken,
        douyinUrl,
        parseDouyinLimit(text),
        parseDouyinTimeLimit(text),
        workspace,
        accountCtx,
        tier,
        effectiveMode,
      );
      return;
    }
  }

  let downloaded: DownloadedAttachment[] = [];
  if (attachments.length > 0) {
    let result: Awaited<ReturnType<typeof downloadAttachments>>;
    try {
      // 只发文件、还没提要求时不解析内容，等要求到了再提取，避免白做一遍。
      result = await downloadAttachments(attachments, workspace, { extract: hasUserText });
    } catch (err) {
      slowNotice.cancel();
      const reason = err instanceof Error ? err.message : "unknown";
      console.error("  [media] 附件接收失败:", reason);
      recordEvent({
        type: "attachment_failed",
        userId: fromUser,
        ...(actorId !== fromUser ? { actorId } : {}),
        sandboxId,
        tier,
        network,
        effectiveMode,
        source: effectiveMode,
        attachmentCount: attachments.length,
        reason: truncateReason(reason),
      });
      await client
        .sendText(fromUser, "文件没有接收成功，请再发一次。", contextToken)
        .catch(() => {});
      return;
    }
    downloaded = result.downloaded;

    if (downloaded.length === 0) {
      slowNotice.cancel();
      const reason = result.errors.join("；") || "未知原因";
      recordEvent({
        type: "attachment_failed",
        userId: fromUser,
        ...(actorId !== fromUser ? { actorId } : {}),
        sandboxId,
        tier,
        network,
        effectiveMode,
        source: effectiveMode,
        attachmentCount: attachments.length,
        reason: truncateReason(reason),
      });
      await client
        .sendText(fromUser, toPlainText(`文件没有接收成功：${reason}`), contextToken)
        .catch(() => {});
      return;
    }

    if (result.errors.length > 0) {
      await client
        .sendText(
          fromUser,
          toPlainText(
            `有 ${result.errors.length} 个文件没接收成功：${result.errors.join("；")}。${
              hasUserText ? "其他文件我先处理。" : "其他文件我先收下。"
            }`,
          ),
          contextToken,
        )
        .catch(() => {});
    }

    recordEvent({
      type: "attachment_received",
      userId: fromUser,
      ...(actorId !== fromUser ? { actorId } : {}),
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
      attachmentCount: downloaded.length,
      attachmentKinds: downloaded.map((item) => item.kind).join(","),
      attachmentBytes: downloaded.reduce((total, item) => total + item.size, 0),
    });
    console.log(`  📎 已接收 ${downloaded.length} 个附件`);
  }

  // 只发文件、没有文字要求：先确认收到并暂存，不解析内容、不调用模型。
  if (!hasUserText && attachments.length > 0) {
    slowNotice.cancel();
    const existing = pendingFiles.get(fromUser)?.files ?? [];
    const merged = [...existing, ...downloaded];
    pendingFiles.set(fromUser, {
      files: merged,
      expiresAt: Date.now() + PENDING_FILES_MS,
    });

    const names = downloaded.map((item) => item.name).join("、");
    const ack =
      existing.length > 0
        ? `又收到 ${downloaded.length} 个文件：${names}。现在一共 ${merged.length} 个，你想让我怎么处理？`
        : `已收到：${names}。你想让我怎么处理？`;

    recordEvent({
      type: "attachment_waiting",
      userId: fromUser,
      ...(actorId !== fromUser ? { actorId } : {}),
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
      attachmentCount: downloaded.length,
      pendingCount: merged.length,
      attachmentKinds: downloaded.map((item) => item.kind).join(","),
      attachmentBytes: downloaded.reduce((total, item) => total + item.size, 0),
    });
    console.log(`  📎 已暂存 ${merged.length} 个附件，等用户说明需求`);

    await client.sendText(fromUser, toPlainText(ack), contextToken).catch(() => {});
    return;
  }

  // 这次有文字要求：把之前暂存的文件和新收到的文件合在一起处理。
  // 只给暂存文件补解析；新文件在下载时已经按有没有文字要求决定过是否解析。
  const pendingFileEntry = pendingFiles.get(fromUser);
  const preparedPending = pendingFileEntry
    ? await attachSidecars(pendingFileEntry.files, workspace)
    : [];
  if (pendingFileEntry) {
    // 解析结果写回暂存，模型失败重试时不用再跑一遍语音转写。
    pendingFiles.set(fromUser, {
      files: preparedPending,
      expiresAt: Date.now() + PENDING_FILES_MS,
    });
  }
  const allAttachments = [...preparedPending, ...downloaded];
  const outboxTurn = createOutboxTurn(workspace);
  const attachmentBlock = buildAttachmentPrompt(allAttachments, hasUserText);
  const promptText = [buildFilePrompt(workspace, outboxTurn), attachmentBlock, text]
    .filter(Boolean)
    .join("\n\n");

  // Attach session ID for multi-turn conversations (按引擎隔离，避免不同引擎的会话 ID 串用)
  const sessionBackend: LocalBackend = useExplicitSoftSandbox && policy.backend
    ? resolveLocalBackend(policy.backend, localBackend)
    : localBackend;
  const baseSystemPrompt = [
    claudeOpts.systemPrompt,
    useExplicitSoftSandbox ? ANTIGRAVITY_SANDBOX_BOUNDARY_PROMPT : "",
    buildLocalKnowledgePrompt(useSandbox),
  ]
    .filter(Boolean)
    .join("\n\n");
  const callOpts: ClaudeOptions = {
    ...claudeOpts,
    systemPrompt: applyModelPrivacyPrompt(baseSystemPrompt, tier),
    model: effectiveModel,
    ...(multiTurn ? { sessionId: getSessionId(actorId, sessionBackend) } : {}),
  };

  await limiter.acquire();
  const runStartAt = Date.now();
  const queueWaitMs = Math.max(0, runStartAt - enqueuedAt);
  try {
    // Send to configured engine
    let response: ClaudeResponse | SandboxResult;
    if (useExplicitSoftSandbox) {
      const cap = policy.dailyReplies ? `${policy.dailyReplies} 次/天` : "不限";
      const bLabel = getBackendLabel(sessionBackend);
      console.log(`  📦 ${bLabel} 软隔离执行（${actorId}）—— 模型: ${effectiveModel}，配额: ${cap}`);
      const quota = await checkSandboxQuota(actorId, policy);
      if (!quota.allowed) {
        response = {
          status: "quota_denied",
          reason: quota.reason,
          text: quota.reason ?? "今日对话额度已用完，明天零点自动重置。",
          durationMs: 0,
          exitCode: 0,
          stderr: "",
          model: effectiveModel,
        };
      } else {
        fs.mkdirSync(workspace.hostRoot, { recursive: true });
        const timeoutMs = sessionBackend === "grok" ? GROK_TIMEOUT_MS : SANDBOX_TIMEOUT_MS;
        const dispatchModel =
          sessionBackend === "antigravity" || sessionBackend === "grok" || sessionBackend === "claude"
            ? effectiveModel
            : explicitPolicyModel;
        const softRes = await withTimeout(
          askBackend(sessionBackend, promptText, {
            ...callOpts,
            model: dispatchModel,
            cwd: workspace.hostRoot,
            permissionMode: "acceptEdits",
            sandbox: true,
            reasoningEffort: grokEffort,
            timeoutMs,
            ...(multiTurn ? { userKey: actorId } : {}),
          }),
          sessionBackend === "grok" ? GROK_TIMEOUT_MS + 20_000 : SANDBOX_TIMEOUT_MS + 10_000,
          `${bLabel} 处理`,
        );
        await recordSandboxUsage(actorId, softRes.usage);
        response = softRes;
      }
    } else if (useSandbox) {
      const net = policy.network ?? "gateway";
      const cap = policy.dailyReplies ? `${policy.dailyReplies} 次/天` : "不限";
      console.log(`  📦 沙箱执行（${actorId}）—— 网络: ${net}，配额: ${cap}`);
      response = await withTimeout(
        askInSandbox(actorId, promptText, policy),
        SANDBOX_TIMEOUT_MS,
        "沙箱处理",
      );
    } else if (localBackend === "claude") {
      console.log(`  🔓 本机直连（${actorId}）—— 信任账号，引擎: Claude Code (${effectiveModel})`);
      response = await withTimeout(askClaude(promptText, callOpts), LOCAL_TIMEOUT_MS, "本机处理");
    } else {
      const bLabel = getBackendLabel(localBackend);
      console.log(`  🔓 本机直连（${actorId}）—— 信任账号，引擎: ${bLabel} (${effectiveModel})`);
      const timeoutMs = localBackend === "grok" ? GROK_TIMEOUT_MS : LOCAL_TIMEOUT_MS;
      const dispatchModel =
        localBackend === "antigravity" || localBackend === "grok"
          ? effectiveModel
          : explicitPolicyModel;
      response = await withTimeout(
        askBackend(localBackend, promptText, {
          ...callOpts,
          model: dispatchModel,
          reasoningEffort: grokEffort,
          timeoutMs,
          ...(multiTurn ? { userKey: actorId } : {}),
        }),
        localBackend === "grok" ? GROK_TIMEOUT_MS + 20_000 : LOCAL_TIMEOUT_MS,
        `${bLabel} 处理`,
      );
    }
    slowNotice.cancel();
    const queueNote =
      queueWaitMs >= 1000 ? `，排队 ${(queueWaitMs / 1000).toFixed(1)}s` : "";
    console.log(
      `  ✅ 响应完成 (${(response.durationMs / 1000).toFixed(1)}s${queueNote})`,
    );

    const sandboxStatus: SandboxResult["status"] | undefined = useSandbox
      ? (response as SandboxResult).status
      : undefined;
    const responseModel = useDockerSandbox
      ? ((response as SandboxResult).model ?? "unknown")
      : effectiveModel;
    const tokens = normalizeUsage(response.usage);
    const costUsd = normalizeCost(response.costUsd, (response as ClaudeResponse).modelCosts);
    const eventBase = {
      userId: fromUser,
      ...(actorId !== fromUser ? { actorId } : {}),
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
      model: responseModel,
      durationMs: response.durationMs,
      queueWaitMs,
      tokens,
      costUsd,
    };

    // 配额/余额拒绝：不是失败，也不消耗模型；文案照常回给用户
    if (sandboxStatus === "quota_denied" || sandboxStatus === "balance_denied") {
      recordEvent({
        type: sandboxStatus,
        ...eventBase,
        reason: truncateReason((response as SandboxResult).reason ?? response.text),
      });
      await client.sendText(fromUser, toPlainText(response.text), contextToken).catch(() => {});
      return;
    }

    // 容器执行失败（超时/沙箱故障等）：用户拿到的是 launcher 给的失败文案
    if (sandboxStatus === "error") {
      const reason = (response as SandboxResult).reason ?? response.text;
      recordEvent({
        type: "message_failed",
        ...eventBase,
        failure: classifyFailure(reason),
        reason: truncateReason(reason),
      });
      await client.sendText(fromUser, toPlainText(response.text), contextToken).catch(() => {});
      return;
    }

    // Save session ID for next turn (包含全部软隔离 CLI 引擎)
    if (multiTurn && (!useSandbox || useExplicitSoftSandbox) && response.sessionId) {
      setSessionId(actorId, response.sessionId, sessionBackend);
    }

    const outboxFiles = listOutboxFiles(outboxTurn.hostDir, {
      since: outboxTurn.startedAt,
      rootDir: workspace.outboxHost,
    });
    if (outboxFiles.length === 0) removeOutboxTurnIfEmpty(outboxTurn);
    const rawReply = response.text ?? "";
    const hasTranscript = allAttachments.some((attachment) =>
      attachment.sidecarClaudePath?.endsWith(".transcript.txt"),
    );
    const finalReply = hasTranscript
      ? extractFinalTranscriptReply(rawReply)
      : rawReply;
    const replyText = toPlainText(finalReply.trim() ? finalReply : rawReply);
    if (!replyText && outboxFiles.length === 0) {
      console.log("  ⚠️ 模型没有返回内容");
      recordEvent({ type: "empty_response", ...eventBase, failure: "empty" });
      await client
        .sendText(
          fromUser,
          "⚠️ 模型这次没有返回任何内容（可能被限流或内部出错），请再发一次。",
          contextToken,
        )
        .catch(() => {});
      return;
    }

    // 模型已经正常处理过，暂存文件到此用完；失败/配额拒绝时保留，方便重试。
    if (pendingFileEntry) {
      pendingFiles.delete(fromUser);
      console.log(`  📎 已处理暂存的 ${pendingFileEntry.files.length} 个附件`);
    }

    let textSent = false;
    if (replyText) {
      try {
        const chunks = await client.sendTextChunked(fromUser, replyText, contextToken);
        textSent = true;
        console.log(`  📤 已发送回复 (${replyText.length} chars, ${chunks} 条消息)`);
      } catch (err) {
        // 回复没送出去：模型用量已经产生，单独记一条，别混进模型失败
        console.error(`  [delivery] 发送回复失败:`, err instanceof Error ? err.message : err);
        recordEvent({
          type: "delivery_failed",
          ...eventBase,
          failure: "delivery",
          errorName: err instanceof Error ? err.name : undefined,
        });
      }
    }

    let filesSent = 0;
    let fileErrors: string[] = [];
    if (outboxFiles.length > 0) {
      const sent = await sendOutboxFiles({
        baseUrl: accountCtx.baseUrl ?? "",
        token: accountCtx.botToken ?? "",
        toUser: fromUser,
        contextToken,
        files: outboxFiles,
      });
      filesSent = sent.sent;
      fileErrors = sent.errors;
      if (filesSent > 0) {
        console.log(`  📎 已发送 ${filesSent} 个文件`);
      }
      if (!replyText && filesSent > 0) {
        await client.sendText(fromUser, "文件已发送。", contextToken).catch(() => {});
      }
      if (fileErrors.length > 0) {
        await client
          .sendText(
            fromUser,
            toPlainText(`文件发送情况：${fileErrors.join("；")}`),
            contextToken,
          )
          .catch(() => {});
      }
    }

    if (textSent || filesSent > 0) {
      recordEvent({
        type: "message_completed",
        ...eventBase,
        toolCalls: (response as ClaudeResponse).toolCalls,
        toolsTotal: countTools((response as ClaudeResponse).toolCalls),
        responseChars: replyText.length,
        filesSent,
        fileErrors: fileErrors.length,
        failure: textSent ? null : "delivery",
      });
    }
  } catch (err) {
    slowNotice.cancel();
    console.error(`  ❌ 处理失败:`, err);
    // If resume failed, clear session and let user retry
    if (multiTurn) {
      clearSessionId(actorId);
    }
    const detail = err instanceof Error ? err.message : String(err);
    recordEvent({
      type: "message_failed",
      userId: fromUser,
      ...(actorId !== fromUser ? { actorId } : {}),
      sandboxId,
      tier,
      network,
      effectiveMode,
      source: effectiveMode,
      model: useSandbox ? undefined : effectiveModel,
      durationMs: Date.now() - runStartAt,
      queueWaitMs,
      failure: classifyFailure(err),
      errorName: err instanceof Error ? err.name : undefined,
      reason: truncateReason(detail),
    });
    // 所有失败都要回一条，并说清楚是哪一类原因。
    // 不附带原始错误：错误里可能包含真实模型名/厂商，技术细节只进日志与遥测。
    const fail = describeFailure(err);
    const adminTip =
      isTrusted && !useSandbox ? formatAdminFailureHint(err) : "";
    await client
      .sendText(
        fromUser,
        toPlainText(`${fail.icon} ${fail.label}：${fail.hint}${adminTip}`),
        contextToken,
      )
      .catch(() => {});
  } finally {
    limiter.release();
  }
}

// --- Main loop ---

async function main() {
  // 主账号 + 附加账号；若仅配置了 Telegram / 飞书，也允许无微信凭证直接启动
  const accounts = loadAccounts();
  const primary = accounts[0];
  const configuredChannels = inspectConfiguredChannels({ hasWechatCreds: accounts.length > 0 });
  const hasAnyLiveChannel =
    accounts.length > 0 ||
    configuredChannels.some((c) => (c.platform === "telegram" || c.platform === "feishu") && c.enabled);
  if (!hasAnyLiveChannel) {
    console.error(
      "未找到任何已配置的聊天平台。请先运行 npm run login 扫码登录微信，或在 .env 中配置 Telegram / 飞书（详见 INSTALL-GUIDE.html）。",
    );
    process.exit(1);
  }
  const state = new ConfigState();

  const activeChannelNames: string[] = [];
  if (accounts.length > 0) activeChannelNames.push("wechat");

  console.log("=== 全功能多平台 AI Bot 已启动 ===");
  if (primary) {
    console.log(`微信主账号: ${primary.accountId}`);
    for (const account of accounts.slice(1)) {
      console.log(
        `微信附加账号: ${account.accountId}${account.ownerUserId ? `（扫码人 ${account.ownerUserId}）` : ""}`,
      );
    }
    console.log(`Base URL: ${primary.baseUrl}`);
  } else {
    console.log("微信渠道: 未登录（当前以 Telegram / 飞书模式运行）");
  }
  console.log(
    `本机直连引擎: ${getBackendLabel(state.config.localBackend)}（${
      state.config.localBackend === "antigravity"
        ? `模型 ${state.config.antigravityModel}`
        : state.config.localBackend === "grok"
          ? `模型 ${state.config.grokModel}，推理 ${state.config.grokReasoningEffort}`
          : `模型 ${state.config.model}`
    }）`,
  );
  console.log(
    `Grok 账号默认: ${state.config.grokModel}，推理 ${state.config.grokReasoningEffort}`,
  );
  console.log(`模型: ${state.config.model}`);
  console.log(`权限模式: ${state.config.permissionMode}`);
  console.log(`最大轮次: ${state.config.maxTurns}`);
  console.log(`工作目录: ${state.config.cwd}`);
  console.log(`多轮对话: ${state.config.multiTurn ? "开启" : "关闭"}`);
  console.log(
    `执行模式: ${state.config.sandboxMode ? "Docker 沙箱（默认，碰不到本机文件）" : "本机直连（可读写整台电脑）"}`,
  );
  console.log(
    `信任账号（直连本机，不走容器）: ${
      state.config.trustedUsers?.length ? state.config.trustedUsers.join(", ") : "无"
    }`,
  );
  console.log(
    `默认档位: ${state.config.defaultPolicy?.tier ?? "sandbox"} / 网络 ${
      state.config.defaultPolicy?.network ?? "gateway"
    } / ${state.config.defaultPolicy?.dailyReplies ?? "不限"} 次每天`,
  );
  console.log(
    `白名单: ${
      state.config.allowedUsers?.length
        ? state.config.allowedUsers.join(", ")
        : "未设置 —— 任何人加了这个 bot 都能用"
    }`,
  );
  const aliasEntries = Object.entries(state.config.identityAliases ?? {});
  console.log(
    `身份映射（共用同一个 Claude）: ${
      aliasEntries.length
        ? aliasEntries.map(([from, to]) => `${from} → ${to}`).join(", ")
        : "无"
    }`,
  );
  if (state.config.systemPrompt)
    console.log(`系统提示: ${state.config.systemPrompt.substring(0, 60)}...`);
  console.log("等待消息中...\n");

  // 心跳：后台靠 文件年龄 + PID 判断 Bot 是否在线
  const startedAt = Date.now();
  const writeBeat = () =>
    writeHeartbeat({
      ts: new Date().toISOString(),
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      lastPollAt,
      model:
        state.config.localBackend === "antigravity"
          ? state.config.antigravityModel
          : state.config.model,
      localBackend: state.config.localBackend,
      antigravityModel: state.config.antigravityModel,
      grokModel: state.config.grokModel,
      grokReasoningEffort: state.config.grokReasoningEffort,
      sandboxMode: state.config.sandboxMode ?? false,
      accounts: accounts.length,
      channels: [...activeChannelNames],
      version: BOT_VERSION,
    });

  recordEvent({
    type: "bot_started",
    pid: process.pid,
    model:
      state.config.localBackend === "antigravity"
        ? state.config.antigravityModel
        : state.config.model,
    localBackend: state.config.localBackend,
    grokModel: state.config.grokModel,
    grokReasoningEffort: state.config.grokReasoningEffort,
    sandboxMode: state.config.sandboxMode ?? false,
    accounts: accounts.length,
  });
  writeBeat();
  setInterval(writeBeat, 15_000);

  // Restore state
  loadContextTokens();
  loadSessionIds();

  // 启动预热：仅在确实有用户走 Docker 沙箱且未设 SKIP_DOCKER_WARMUP 时才拉起 Docker/网关。
  if (shouldWarmupDockerSandbox(state.config)) {
    console.log("⏳ 正在预热沙箱（Docker + 模型网关）...");
    try {
      const warm = await warmupSandbox({ waitMs: 120_000 });
      if (warm.ok) {
        console.log(
          `✅ 沙箱已就绪（等待 ${((warm.waitedMs ?? 0) / 1000).toFixed(1)}s）`,
        );
      } else {
        console.warn(
          `⚠️ 沙箱未就绪：${warm.reason ?? "未知原因"}。沙箱用户暂时会收到故障提示。`,
        );
      }
    } catch (err) {
      console.warn(
        `⚠️ 沙箱预热失败：${err instanceof Error ? err.message : String(err)}。沙箱用户暂时会收到故障提示。`,
      );
    }
  } else if (state.config.sandboxMode) {
    console.log("ℹ️  已跳过 Docker 预热（未配置 Docker 沙箱用户或已设置 SKIP_DOCKER_WARMUP）。");
  }

  // 启动后告诉管理员一声，方便确认"机器人活着"。
  // 多账号时只从主账号发一次，避免重复。
  const accountNote =
    accounts.length > 1 ? `（主账号 + ${accounts.length - 1} 个附加账号）` : "";
  await notifyAdmins(
    accounts,
    state.config.trustedUsers ?? [],
    `✅ 机器人已启动，开始接收消息${accountNote}。`,
  );

  // 上次扫码流程留下的锁：子进程已经退出就清掉，避免挡住下一次添加。
  const staleAddLock = readAddFlowLock();
  if (staleAddLock && !isAddFlowLockAlive(staleAddLock)) {
    clearAddFlowLock(ADD_FLOW_LOCK_PATH, staleAddLock.pid);
  }

  // 从微信里添加完新用户后，重启完成第一件事就是问备注名。
  await maybePromptPendingRemark(
    accounts,
    state.config.trustedUsers ?? [],
    state.config.identityAliases ?? {},
  );

  // 启动可选外部平台（Telegram / 飞书 WebSocket 长连接，均免公网服务器）
  const onExternalMessage = async (
    incoming: Parameters<typeof handleExternalChannelMessage>[0],
    sink: Parameters<typeof handleExternalChannelMessage>[1],
  ) => {
    const canonical = formatCanonicalChannelUserId(incoming.platform, incoming.externalUserId);
    const queueKey = state.config.identityAliases?.[canonical] ?? canonical;
    enqueueForUser(queueKey, async () => {
      state.reloadIfChanged();
      await handleExternalChannelMessage(incoming, sink, {
        runWithSlot: async (fn) => {
          await limiter.acquire();
          try {
            return await fn();
          } finally {
            limiter.release();
          }
        },
      });
    });
  };
  const tgHandle = await startTelegramChannel({ onMessage: onExternalMessage });
  if (tgHandle) activeChannelNames.push("telegram");
  const fsHandle = await startFeishuChannel({ onMessage: onExternalMessage });
  if (fsHandle) activeChannelNames.push("feishu");
  writeBeat();

  // Graceful shutdown：记下停止事件，别让后台以为 Bot 是突然失联
  const shutdown = (signal: string) => {
    console.log(`\n\n正在关闭（${signal}）...`);
    tgHandle?.stop();
    fsHandle?.stop();
    recordEvent({
      type: "bot_stopped",
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      reason: signal,
    });
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // 多个账号同时掉线时，合并成一条恢复通知，避免逐个账号刷屏。
  const pendingRestores = new Set<string>();
  let restoreTimer: NodeJS.Timeout | undefined;
  const flushRestoreNotice = () => {
    restoreTimer = undefined;
    const count = pendingRestores.size;
    if (count === 0) return;
    pendingRestores.clear();
    const accountNote =
      accounts.length > 1
        ? count === accounts.length
          ? `（主账号 + ${accounts.length - 1} 个附加账号）`
          : `（${count} 个账号）`
        : "";
    void notifyAdmins(
      accounts,
      state.config.trustedUsers ?? [],
      `✅ 微信连接已恢复${accountNote}。断开期间发的消息可能没收到，麻烦重发一下。`,
    );
  };
  const noteConnectionRestored = (accountId: string) => {
    pendingRestores.add(accountId);
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(flushRestoreNotice, 5_000);
    restoreTimer.unref();
  };

  // 每个微信账号一条长轮询，互不影响；若仅开启 Telegram/飞书则保持进程常驻
  if (accounts.length > 0) {
    await Promise.all(
      accounts.map((account) =>
        runAccountLoop(account, accounts, state, noteConnectionRestored),
      ),
    );
  } else {
    await new Promise<void>(() => {
      /* 由 SIGINT / SIGTERM 退出 */
    });
  }
}

/** 一个机器人账号的长轮询循环。 */
async function runAccountLoop(
  account: AccountContext,
  allAccounts: AccountContext[],
  state: ConfigState,
  notifyRestored?: (accountId: string) => void,
): Promise<void> {
  const { client } = account;
  const label = account.isPrimary ? "主账号" : `附加账号 ${account.accountId}`;
  let consecutiveFailures = 0;
  let offlineSince: number | null = null;

  while (true) {
    // 配置热加载：后台改完权限，下一条消息就生效，无需重启
    state.reloadIfChanged();
    const config = state.config;

    try {
      const resp = await client.poll();

      // Handle errors
      if ((resp.ret && resp.ret !== 0) || (resp.errcode && resp.errcode !== 0)) {
        if (resp.errcode === SESSION_EXPIRED_ERRCODE || resp.ret === SESSION_EXPIRED_ERRCODE) {
          console.error(`⚠️  ${label} 的 Session 过期，暂停 1 小时后重试...`);
          console.error("   提示：可能需要重新登录 (npm run login / npm run add-account)");
          recordEvent({
            type: "session_expired",
            accountId: account.accountId,
            errcode: resp.errcode,
            ret: resp.ret,
          });
          await notifyAdmins(
            allAccounts,
            config.trustedUsers ?? [],
            `⚠️ ${label} 的微信登录已过期，已暂停接收消息。需要管理员重新登录。`,
          );
          await sleep(SESSION_PAUSE_MS);
          continue;
        }

        consecutiveFailures++;
        if (shouldResetStaleCursor(resp, client.cursor, consecutiveFailures)) {
          console.warn(
            `⚠️  ${label} 同步游标已失效（ret=-1），已自动清空游标并重连...`,
          );
          client.cursor = "";
          saveSyncBufFor(account.accountId, account.isPrimary, "");
          consecutiveFailures = 0;
          await sleep(1_000);
          continue;
        }
        if (consecutiveFailures >= 3 && offlineSince === null) {
          offlineSince = Date.now();
          recordEvent({
            type: "connection_lost",
            accountId: account.accountId,
            reason: `ret=${resp.ret} errcode=${resp.errcode}`,
          });
        }
        console.error(
          `${label} getUpdates 错误: ret=${resp.ret} errcode=${resp.errcode} (${consecutiveFailures}/3)`,
        );
        if (consecutiveFailures >= 3) {
          console.error("连续失败 3 次，等待 30 秒...");
          consecutiveFailures = 0;
          await sleep(30_000);
        } else {
          await sleep(2_000);
        }
        continue;
      }

      // 断线恢复后主动说一声，免得用户以为消息发出去了
      if (offlineSince !== null) {
        const sec = Math.round((Date.now() - offlineSince) / 1000);
        offlineSince = null;
        console.log(`  ✅ ${label} 与微信服务器的连接已恢复（断开约 ${sec} 秒）`);
        recordEvent({
          type: "connection_restored",
          accountId: account.accountId,
          offlineSec: sec,
        });
        notifyRestored?.(account.accountId);
      }

      consecutiveFailures = 0;
      lastPollAt = new Date().toISOString();

      // Persist sync cursor（每个账号各存一份）
      saveSyncBufFor(account.accountId, account.isPrimary, client.cursor);

      // 每条消息单独排队：同一个人按顺序，不同的人可以同时跑。
      // 身份映射后，多个微信入口共用同一个队列/会话。
      const msgs = resp.msgs ?? [];
      // 长轮询期间后台可能改了权限：收消息后先重载一次，再决定这轮用哪份配置。
      state.reloadIfChanged();
      for (const msg of msgs) {
        const fromUser = msg.from_user_id || "__unknown__";
        const actorId = state.config.identityAliases?.[fromUser] ?? fromUser;
        // 入队时间留在这里：同一个人前面还有任务时，排队时间也算进 queueWaitMs
        const enqueuedAt = Date.now();
        enqueueForUser(actorId, () => {
          // 同一个人前面可能排了长任务；真正执行时再确认一次配置。
          state.reloadIfChanged();
          const current = state.config;
          return handleMessage(
            client,
            msg,
            state.claudeOpts,
            current.multiTurn,
            current.allowedUsers ?? [],
            current.sandboxMode ?? false,
            current.trustedUsers ?? [],
            current.userPolicies ?? {},
            current.defaultPolicy ?? { tier: "sandbox", network: "gateway" },
            enqueuedAt,
            {
              accountId: account.accountId,
              baseUrl: account.baseUrl,
              botToken: account.botToken,
              identityAliases: current.identityAliases,
              localBackend: current.localBackend,
              antigravityModel: current.antigravityModel,
              grokModel: current.grokModel,
              grokReasoningEffort: current.grokReasoningEffort,
            },
            current.chatQuery ?? {},
          );
        });
      }
    } catch (err) {
      consecutiveFailures++;
      if (consecutiveFailures >= 3 && offlineSince === null) {
        offlineSince = Date.now();
        recordEvent({
          type: "connection_lost",
          accountId: account.accountId,
          reason: truncateReason(err instanceof Error ? err.message : String(err)),
        });
      }
      console.error(
        `${label} Poll 异常 (${consecutiveFailures}/3):`,
        err instanceof Error ? err.message : err,
      );
      if (consecutiveFailures >= 3) {
        consecutiveFailures = 0;
        await sleep(30_000);
      } else {
        await sleep(2_000);
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 直接运行才启动；被测试文件 import 时不启动
const isEntryFile =
  !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryFile) {
  main().catch((err) => {
    console.error("启动失败:", err);
    process.exit(1);
  });
}
