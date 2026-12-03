/**
 * 微信里“添加用户”固定流程的状态与纯函数。
 *
 * 这里只做三件事：
 *   1. 识别“添加用户 / 重发二维码 / 取消添加 / 跳过备注”等命令；
 *   2. 校验备注名，和后台 user-profiles.json 的规则保持一致；
 *   3. 保存跨重启状态：待备注的新用户、正在扫码的流程锁。
 *
 * 不直接调用微信接口，也不写 user-profiles.json；那些由 index.ts 和
 * add-account.ts 负责。所有文件都在 F 盘状态目录，不写 C 盘。
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./store.js";

export const PENDING_REMARK_PATH = path.join(STATE_DIR, "pending-user-remark.json");
export const ADD_FLOW_LOCK_PATH = path.join(STATE_DIR, "add-user-flow.json");

/** 和 admin/lib/profiles.mjs 的 DISPLAY_NAME_MAX 保持一致。 */
export const REMARK_MAX = 40;
export const PENDING_REMARK_TTL_MS = 24 * 60 * 60 * 1000;
/** 已经问过备注后，隔这么久还没回就再问一次。 */
export const PENDING_REMARK_REPROMPT_MS = 10 * 60 * 1000;
/** 扫码流程最长 9 分钟；锁超过 12 分钟视为残留，防止 PID 复用一直挡住新流程。 */
export const ADD_FLOW_LOCK_MAX_AGE_MS = 12 * 60 * 1000;

export type PendingRemark = {
  version: 1;
  userId: string;
  notifyUserId: string;
  accountId?: string;
  createdAt: string;
  expiresAt: string;
  /** 已经通过微信问过备注的时间；没问过则不存在。 */
  promptedAt?: string;
  /** 用户已经回复、等待确认的备注名；确认后才写入资料。 */
  candidate?: string;
  candidateAt?: string;
};

export type AddFlowLock = {
  version: 1;
  pid: number;
  ownerUserId: string;
  startedAt: string;
};

export type RemarkValidation =
  | { ok: true; value: string }
  | { ok: false; reason: "empty" | "too-long" | "control" };

// --- 命令识别 ---

// “添加用户 / 添加一个用户 / 添加微信用户 / 加一个微信 / 添加微信bot用户”，
// 不匹配“添加用户怎么弄”“我要添加用户”这类提问。
const ADD_USER_RE =
  /^(?:请)?(?:帮我)?(?:添加|加|新增)(?:一个|个)?(?:新的?)?(?:(?:微信\s*(?:[Bb][Oo][Tt]|机器人))|微信)?用户(?:吧|呗)?[。！!，,]*$/;
const ADD_WECHAT_RE =
  /^(?:请)?(?:帮我)?(?:添加|加|新增)(?:一个|个)?(?:新的?)?微信(?:吧|呗)?[。！!，,]*$/;

export function isAddUserCommand(text: string): boolean {
  const value = text.trim();
  return ADD_USER_RE.test(value) || ADD_WECHAT_RE.test(value);
}

// 微信里用户很少精确说“添加用户”，更常见的是：
//   “生成一个添加微信bot新用户的二维码”
//   “我需要添加一个附加账号来连接我的 Claude code”
// 这些说法命中后仍走同一条固定扫码流程，不交给模型；否则模型会自己运行
// add-account.ts，等扫码进程 8 分钟才回复，二维码早已过期。
const QUESTION_WORDS_RE = /(?:怎么|如何|怎样|为啥|为什么|教程|方法|步骤|说明|文档|介绍)/;
const NEGATIVE_WORDS_RE = /(?:不要|不用|别|取消|停止|先不|暂时不)/;
const QR_WORD_RE = /(?:二维码|扫码|扫一扫|登录码|登陆码)/i;
const ADD_WORD_RE = /(?:添加|加|新增|生成|创建|弄|发|来|给)/;
const ACCOUNT_WORD_RE = /(?:微信|wechat|bot|机器人|用户|账号|帐号|附加号)/i;
const ADD_ACCOUNT_INTENT_RE =
  /(?:添加|加|新增|需要|要).{0,8}(?:一个|个)?.{0,6}(?:附加账号|新的?微信\s*(?:[Bb][Oo][Tt]|机器人)|微信\s*(?:[Bb][Oo][Tt]|机器人)\s*新用户|微信新用户)/;

/**
 * 比 isAddUserCommand 宽一档的“想加一个微信用户/账号”意图识别。
 * 仍然排除“怎么添加用户”这类提问和“不要添加/取消添加”这类否定句，
 * 避免普通咨询误触扫码流程。
 */
export function isAddUserIntent(text: string): boolean {
  const value = text.trim().replace(/\s+/g, " ");
  if (!value) return false;
  if (isAddUserCommand(value)) return true;
  if (QUESTION_WORDS_RE.test(value) || NEGATIVE_WORDS_RE.test(value)) return false;
  if (QR_WORD_RE.test(value) && ADD_WORD_RE.test(value) && ACCOUNT_WORD_RE.test(value)) {
    return true;
  }
  return ADD_ACCOUNT_INTENT_RE.test(value);
}

const RESEND_QR = new Set([
  "重发二维码",
  "重新发二维码",
  "再发一次二维码",
  "再发一遍二维码",
  "二维码重发",
  "二维码再发一次",
  "重发一下二维码",
  "把二维码再发一下",
  "重新生成",
  "重新生成二维码",
  "二维码重新生成",
  "再生成一张",
  "再生成一个二维码",
  "再来一张二维码",
]);

/** “重新生成”“再发一遍”这类话只在扫码流程进行中才按重发处理。 */
const RESEND_QR_RE =
  /^(?:请)?(?:重新|再)(?:生成|发|弄|来)(?:一下|一张|一个|一遍|一次)?(?:二维码|码)?[。！!，,]*$/;

const CANCEL_ADD = new Set([
  "取消添加",
  "取消添加用户",
  "停止添加",
  "停止添加用户",
  "取消扫码",
  "取消这个添加",
  "结束添加",
  "取消",
]);

const SKIP_REMARK = new Set([
  "跳过",
  "跳过备注",
  "不用了",
  "不用备注",
  "不设置",
  "不设置备注",
  "不设了",
  "不设备注",
  "不要备注",
  "算了",
  "取消",
]);

const CONFIRM_REMARK = new Set([
  "是",
  "对",
  "确认",
  "确认保存",
  "保存",
  "可以",
  "好",
  "好的",
  "就这个",
  "就这样",
]);

const REJECT_REMARK = new Set([
  "否",
  "不是",
  "不对",
  "重来",
  "重新输入",
  "改一下",
  "换一个",
]);

function inSet(text: string, set: Set<string>): boolean {
  return set.has(text.trim().replace(/[。！!，,]+$/g, ""));
}

export function isResendQrCommand(text: string): boolean {
  const value = text.trim();
  return inSet(value, RESEND_QR) || RESEND_QR_RE.test(value);
}

export function isCancelAddCommand(text: string): boolean {
  return inSet(text, CANCEL_ADD);
}

export function isSkipRemarkCommand(text: string): boolean {
  return inSet(text, SKIP_REMARK);
}

export function isConfirmRemarkCommand(text: string): boolean {
  return inSet(text, CONFIRM_REMARK);
}

export function isRejectRemarkCommand(text: string): boolean {
  return inSet(text, REJECT_REMARK);
}

/**
 * 微信引用回复会在正文前加 “[引用: 标题]\n”。
 * 命令和备注都必须按去掉引用后的正文判断，否则“跳过”“添加用户”都会被当成普通文字。
 */
export function stripQuotePrefix(text: string): string {
  const value = text.trim();
  if (!value.startsWith("[引用:")) return value;
  const match = /^\[引用:[\s\S]*?\]\s*(?:\r?\n)?/.exec(value);
  if (!match) return value;
  const rest = value.slice(match[0].length).trim();
  return rest || value;
}

/** iLink 的微信 ID 形如 xxx@im.wechat；限制字符集，避免外部输入被当成子进程参数。 */
export function isSafeWechatId(value: string): boolean {
  return /^[A-Za-z0-9._@:][A-Za-z0-9._@:-]{0,199}$/.test(value);
}

// --- 备注名 ---

/**
 * 校验并整理备注名。
 * 允许“备注：张三”“备注名: 张三”“名字：张三”前缀；换行压成空格。
 * 控制字符和超长直接拒绝，交给用户重发，避免把半句话存成备注。
 */
export function validateRemark(text: string): RemarkValidation {
  let value = text.replace(/\r\n?/g, "\n").trim();
  value = value.replace(/^(?:备注名?|名字)\s*[:：]\s*/, "");
  value = value.replace(/\s+/g, " ").trim();

  if (!value) return { ok: false, reason: "empty" };
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, reason: "control" };
  if (value.length > REMARK_MAX) return { ok: false, reason: "too-long" };
  return { ok: true, value };
}

// --- 文件读写 ---

function isSafeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 先写同目录临时文件再替换，避免进程被杀时留下半个 JSON。 */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 可能失败；退回覆盖并清掉临时文件。
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 临时文件清不掉也不影响主流程 */
    }
  }
}

// --- 待备注状态 ---

export function readPendingRemark(file: string = PENDING_REMARK_PATH): PendingRemark | null {
  const raw = readJsonObject(file);
  if (!raw) return null;
  if (
    raw.version !== 1 ||
    !isSafeId(raw.userId) ||
    !isSafeId(raw.notifyUserId) ||
    typeof raw.createdAt !== "string" ||
    typeof raw.expiresAt !== "string"
  ) {
    return null;
  }
  if (raw.accountId !== undefined && !isSafeId(raw.accountId)) return null;
  if (raw.promptedAt !== undefined && typeof raw.promptedAt !== "string") return null;
  if (
    raw.candidate !== undefined &&
    (typeof raw.candidate !== "string" ||
      raw.candidate.length === 0 ||
      raw.candidate.length > REMARK_MAX ||
      /[\u0000-\u001f\u007f]/.test(raw.candidate))
  ) {
    return null;
  }
  if (raw.candidateAt !== undefined && typeof raw.candidateAt !== "string") return null;
  return {
    version: 1,
    userId: raw.userId,
    notifyUserId: raw.notifyUserId,
    ...(raw.accountId ? { accountId: raw.accountId } : {}),
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    ...(raw.promptedAt ? { promptedAt: raw.promptedAt } : {}),
    ...(raw.candidate ? { candidate: raw.candidate } : {}),
    ...(raw.candidateAt ? { candidateAt: raw.candidateAt } : {}),
  };
}

export function writePendingRemark(
  input: { userId: string; notifyUserId: string; accountId?: string },
  file: string = PENDING_REMARK_PATH,
  now: Date = new Date(),
  ttlMs: number = PENDING_REMARK_TTL_MS,
): PendingRemark {
  if (!isSafeId(input.userId)) throw new Error("新用户 ID 不合法");
  if (!isSafeId(input.notifyUserId)) throw new Error("通知用户 ID 不合法");
  if (input.accountId !== undefined && !isSafeId(input.accountId)) {
    throw new Error("机器人账号 ID 不合法");
  }

  const pending: PendingRemark = {
    version: 1,
    userId: input.userId,
    notifyUserId: input.notifyUserId,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
  writeJsonAtomic(file, pending);
  return pending;
}

export function markPendingPrompted(
  file: string = PENDING_REMARK_PATH,
  now: Date = new Date(),
): PendingRemark | null {
  const pending = readPendingRemark(file);
  if (!pending) return null;
  const next: PendingRemark = {
    ...pending,
    promptedAt: now.toISOString(),
    // 重新发确认提示时也算一次“最近提醒”，避免每次启动都重复问。
    ...(pending.candidate ? { candidateAt: now.toISOString() } : {}),
  };
  writeJsonAtomic(file, next);
  return next;
}

/** 先存候选备注，等用户回“是”再真正写入资料，避免把普通消息误当备注。 */
export function setPendingCandidate(
  candidate: string,
  file: string = PENDING_REMARK_PATH,
  now: Date = new Date(),
): PendingRemark | null {
  const pending = readPendingRemark(file);
  if (!pending) return null;
  const checked = validateRemark(candidate);
  if (!checked.ok) return null;
  const next: PendingRemark = {
    ...pending,
    candidate: checked.value,
    candidateAt: now.toISOString(),
  };
  writeJsonAtomic(file, next);
  return next;
}

export function clearPendingCandidate(
  file: string = PENDING_REMARK_PATH,
): PendingRemark | null {
  const pending = readPendingRemark(file);
  if (!pending) return null;
  const next: PendingRemark = { ...pending };
  delete next.candidate;
  delete next.candidateAt;
  writeJsonAtomic(file, next);
  return next;
}

export function clearPendingRemark(file: string = PENDING_REMARK_PATH): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* 删不掉时下次读取仍会按过期处理 */
  }
}

export function isPendingRemarkExpired(
  pending: PendingRemark,
  now: Date = new Date(),
): boolean {
  const expires = Date.parse(pending.expiresAt);
  return !Number.isFinite(expires) || expires <= now.getTime();
}

/** 没问过，或者问过超过 10 分钟还没回，就再问一次。 */
export function shouldPromptPendingRemark(
  pending: PendingRemark,
  now: Date = new Date(),
): boolean {
  if (isPendingRemarkExpired(pending, now)) return false;
  // 已有候选备注：等的是“是/否”，重启后隔久了要重新发确认提示，不再发“起个备注名”。
  if (pending.candidate) {
    const candidateAt = Date.parse(pending.candidateAt ?? "");
    return (
      !Number.isFinite(candidateAt) ||
      now.getTime() - candidateAt >= PENDING_REMARK_REPROMPT_MS
    );
  }
  if (!pending.promptedAt) return true;
  const prompted = Date.parse(pending.promptedAt);
  if (!Number.isFinite(prompted)) return true;
  return now.getTime() - prompted >= PENDING_REMARK_REPROMPT_MS;
}

// --- 扫码流程锁 ---

export function readAddFlowLock(file: string = ADD_FLOW_LOCK_PATH): AddFlowLock | null {
  const raw = readJsonObject(file);
  if (!raw) return null;
  if (
    raw.version !== 1 ||
    !Number.isInteger(raw.pid) ||
    (raw.pid as number) <= 0 ||
    !isSafeId(raw.ownerUserId) ||
    typeof raw.startedAt !== "string"
  ) {
    return null;
  }
  return {
    version: 1,
    pid: raw.pid as number,
    ownerUserId: raw.ownerUserId,
    startedAt: raw.startedAt,
  };
}

export function writeAddFlowLock(
  input: { pid: number; ownerUserId: string },
  file: string = ADD_FLOW_LOCK_PATH,
  now: Date = new Date(),
): AddFlowLock {
  if (!Number.isInteger(input.pid) || input.pid <= 0) throw new Error("进程 ID 不合法");
  if (!isSafeId(input.ownerUserId)) throw new Error("发起人 ID 不合法");
  const lock: AddFlowLock = {
    version: 1,
    pid: input.pid,
    ownerUserId: input.ownerUserId,
    startedAt: now.toISOString(),
  };
  writeJsonAtomic(file, lock);
  return lock;
}

/** 只清除自己这个流程的锁，避免把后来者的锁误删。 */
export function clearAddFlowLock(
  file: string = ADD_FLOW_LOCK_PATH,
  expectedPid?: number,
): void {
  if (expectedPid !== undefined) {
    const current = readAddFlowLock(file);
    if (current && current.pid !== expectedPid) return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* 删不掉时下一次会按进程是否存活判断 */
  }
}

/** 判断 PID 是否还活着；Windows 上 process.kill(pid, 0) 同样可用。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 锁既要进程活着，也不能超过扫码流程的最长时限。 */
export function isAddFlowLockAlive(
  lock: AddFlowLock,
  now: Date = new Date(),
  maxAgeMs: number = ADD_FLOW_LOCK_MAX_AGE_MS,
): boolean {
  const started = Date.parse(lock.startedAt);
  if (!Number.isFinite(started)) return false;
  if (now.getTime() - started > maxAgeMs) return false;
  return isProcessAlive(lock.pid);
}
