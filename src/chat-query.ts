/**
 * 受控聊天查询的解析与格式化。
 *
 * 这里只做纯文本处理，不碰数据库；真正读微信库的是环境变量
 * WECHAT_QUERY_SCRIPT 指定的外部脚本，由 index.ts 在
 * 确认调用人是本人账号后才执行。
 */
import type { ChatQueryConfig } from "./store.js";

export type ChatQueryRequest = {
  contact: string;
  limit: number;
};

export type ChatQueryAccess = {
  enabled?: boolean;
  isTrusted: boolean;
  useSandbox: boolean;
};

/**
 * 聊天查询只开放给本机直连账号。
 * 直连账号默认就有权限，不再要求额外写进 chatQuery.users。
 */
export function canUseChatQuery(access: ChatQueryAccess): boolean {
  return Boolean(access.enabled) && access.isTrusted && !access.useSandbox;
}

export type ChatQueryMessage = {
  time?: string;
  sender?: string;
  content?: string;
};

export type ChatQueryCandidate = {
  username?: string;
  nick_name?: string;
  remark?: string;
};

export type ChatQueryResult = {
  ok?: boolean;
  contact?: string;
  username?: string;
  limit?: number;
  count?: number;
  messages?: ChatQueryMessage[];
  error?: string;
  candidates?: ChatQueryCandidate[];
  message?: string;
};

// 长的放前面，避免“查聊天记录”只匹配到“查聊天”后把“记录”当联系人。
const CHAT_QUERY_PREFIX = /^(?:查聊天记录|查微信聊天|查聊天)\s*([\s\S]*)$/u;

const COUNT_CHARS = "0-9零〇一二两三四五六七八九十百";
const CHAT_SUFFIX =
  "(?:的)?\\s*(?:聊天记录|聊天|消息记录|消息|记录|说了什么|聊了什么|发了什么)";
// 自然说法不把单独的“消息”当查询词，避免“你只能查到文字消息吗”被误判成查联系人。
const NATURAL_CHAT_SUFFIX =
  "(?:的)?\\s*(?:聊天记录|聊天|消息记录|记录|说了什么|聊了什么|发了什么)";
const VERB =
  "(?:查一下|查查|查|看一下|看看|看|搜一下|搜|找一下|找|翻一下|翻|拉一下|拉)";
const POLITE = "(?:你?帮我|给我|麻烦你?|请|你)?";
const GAP = "[\\s，,、]*";

const NATURAL_WITH_NUMBER = new RegExp(
  `^${POLITE}${GAP}${VERB}${GAP}(?:和|跟)?\\s*(.+?)\\s*(?:的)?\\s*(?:最近|近)?\\s*([${COUNT_CHARS}]+)\\s*[条條]?\\s*${NATURAL_CHAT_SUFFIX}.*$`,
  "u",
);
const NATURAL_NO_NUMBER = new RegExp(
  `^${POLITE}${GAP}${VERB}${GAP}(?:和|跟)?\\s*(.+?)\\s*(?:的)?\\s*(?:最近|近)?\\s*${NATURAL_CHAT_SUFFIX}.*$`,
  "u",
);
const NATURAL_ONLY_KEYWORD = new RegExp(
  `^${POLITE}${GAP}${VERB}${GAP}${NATURAL_CHAT_SUFFIX}\\s*$`,
  "u",
);

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** 把“十”“二十”“近10”里的数字转成 1-100 的整数；不认识返回 null。 */
function parseCount(raw: string): number | null {
  const text = (raw || "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (text === "十") return 10;
  if (text === "一百" || text === "百") return 100;
  const hundred = text.match(/^([一二两三四五六七八九])百$/u);
  if (hundred) return CN_DIGITS[hundred[1]] * 100;
  const ten = text.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/u);
  if (ten) {
    const tens = ten[1] ? CN_DIGITS[ten[1]] : 1;
    const ones = ten[2] ? CN_DIGITS[ten[2]] : 0;
    return tens * 10 + ones;
  }
  const ones = text.match(/^([一二两三四五六七八九])$/u);
  if (ones) return CN_DIGITS[ones[1]];
  return null;
}

function normalizeLimit(value: number, config: ChatQueryConfig): number {
  const fallback = Number(config.defaultLimit ?? 20);
  let limit = Number.isFinite(value) && value > 0 ? value : fallback;
  if (!Number.isFinite(limit) || limit < 1) limit = 20;
  const maxLimit = Math.max(1, Number(config.maxLimit ?? 50));
  return Math.min(Math.max(1, Math.floor(limit)), maxLimit);
}

function cleanContact(raw: string): string {
  let contact = (raw || "").trim();
  // “你帮我看一下，我跟李四”这类自然说法：先去掉对话前缀，再去掉“我跟”。
  contact = contact.replace(/^你?\s*帮我看一下\s*[，,、]?\s*/u, "");
  // “看看我和张三最近的聊天记录”会先抓到“我和张三”
  contact = contact.replace(/^我\s*(?:最近|近)?\s*(?:和|跟)\s*/u, "");
  contact = contact.replace(/^(?:和|跟)\s*/u, "");
  contact = contact.replace(/\s*(?:的)?\s*$/u, "");
  return contact.trim();
}

function requestFromMatch(
  match: RegExpMatchArray,
  config: ChatQueryConfig,
  baseLimit?: number,
): ChatQueryRequest {
  const contact = cleanContact(match[1] || "");
  const parsed = match[2] ? parseCount(match[2]) : null;
  const fallback = Number(baseLimit ?? config.defaultLimit ?? 20);
  const limit = normalizeLimit(parsed ?? fallback, config);
  return { contact, limit };
}

/**
 * 解析“查聊天 张三 20”这种固定格式的剩余部分。
 * 也兼容“张三 近十条”“张三 最近20条聊天”。
 */
function parseStructuredBody(rest: string, config: ChatQueryConfig): ChatQueryRequest {
  const body = rest.trim();
  if (!body) {
    return {
      contact: "",
      limit: normalizeLimit(Number(config.defaultLimit ?? 20), config),
    };
  }

  // 只写了数字：说明没指定人，交给调用方追问。
  const onlyCount = parseCount(body);
  if (onlyCount !== null) {
    return { contact: "", limit: normalizeLimit(onlyCount, config) };
  }

  const withNumber = body.match(
    new RegExp(
      `^(?:和|跟)?\\s*(.+?)\\s*(?:的)?\\s*(?:最近|近)?\\s*([${COUNT_CHARS}]+)\\s*[条條]?\\s*(?:${CHAT_SUFFIX})?\\s*$`,
      "u",
    ),
  );
  if (withNumber) {
    return requestFromMatch(withNumber, config);
  }

  const noNumber = body.match(
    new RegExp(
      `^(?:和|跟)?\\s*(.+?)\\s*(?:的)?\\s*(?:最近|近)?\\s*(?:${CHAT_SUFFIX})?\\s*$`,
      "u",
    ),
  );
  if (noNumber) {
    return requestFromMatch(noNumber, config);
  }

  return {
    contact: cleanContact(body),
    limit: normalizeLimit(Number(config.defaultLimit ?? 20), config),
  };
}

/**
 * 支持这几种说法：
 *   查聊天
 *   查聊天 张三
 *   查聊天 张三 20
 *   帮我查一下和张三的近十条聊天记录
 *   帮我查一下张三最近10条聊天记录
 *   看看我和张三最近的聊天记录
 * 不说联系人时返回 contact 为空，由调用方追问；不说条数默认 20。
 */
export function parseChatQuery(
  text: string,
  config: ChatQueryConfig = {},
): ChatQueryRequest | null {
  const input = text.trim();

  const prefix = input.match(CHAT_QUERY_PREFIX);
  if (prefix) {
    return parseStructuredBody(prefix[1] || "", config);
  }

  // “帮我查一下聊天记录”这类只说关键词、没说人的情况：返回空联系人，让 Bot 追问。
  if (NATURAL_ONLY_KEYWORD.test(input)) {
    return {
      contact: "",
      limit: normalizeLimit(Number(config.defaultLimit ?? 20), config),
    };
  }

  let match = input.match(NATURAL_WITH_NUMBER);
  if (match) return requestFromMatch(match, config);

  match = input.match(NATURAL_NO_NUMBER);
  if (match) return requestFromMatch(match, config);

  return null;
}

/**
 * 追问后的补充：用户回“张三”“张三 30”“张三 近十条”时解析成查询请求。
 * 只用于已经问过“要查谁”的待查状态；没解析出名字时返回空 contact。
 */
export function parseChatQueryFollowUp(
  text: string,
  baseLimit: number,
  config: ChatQueryConfig = {},
): ChatQueryRequest {
  let rest = text.trim();
  let limit =
    Number.isFinite(baseLimit) && baseLimit > 0
      ? baseLimit
      : Number(config.defaultLimit ?? 20);
  if (!Number.isFinite(limit) || limit < 1) limit = 20;

  rest = rest
    .replace(/(?:的)?(?:消息记录|聊天记录|聊天|消息|记录|说了什么|聊了什么|发了什么)\s*$/u, "")
    .trim();

  const numMatch = rest.match(
    new RegExp(`^(.*?)(?:最近|近)?\\s*([${COUNT_CHARS}]+)\\s*[条條]?\\s*$`, "u"),
  );
  if (numMatch) {
    const parsed = parseCount(numMatch[2]);
    if (parsed !== null) {
      limit = parsed;
      rest = numMatch[1].trim();
    }
  }

  rest = rest
    .replace(/^(?:查一下|查|看看|看一下|搜一下|搜|找一下|找)\s*/u, "")
    .trim();

  const contact = cleanContact(rest);
  return { contact, limit: normalizeLimit(limit, config) };
}

function truncateLine(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function formatChatQueryResult(
  result: ChatQueryResult,
  request: ChatQueryRequest,
): string {
  if (!result.ok) {
    switch (result.error) {
      case "multiple": {
        const lines = ["查到多个可能的联系人，请说得更具体："];
        const candidates = result.candidates ?? [];
        candidates.slice(0, 5).forEach((candidate, index) => {
          const label =
            candidate.remark || candidate.nick_name || candidate.username || "未命名";
          const extra =
            candidate.remark &&
            candidate.nick_name &&
            candidate.remark !== candidate.nick_name
              ? `（昵称：${candidate.nick_name}）`
              : "";
          lines.push(`候选${index + 1}：${label}${extra}`);
        });
        lines.push("可以改用备注或微信号再查一次。");
        return lines.join("\n");
      }
      case "not_found":
        return `没有找到叫“${request.contact}”的联系人。可以换备注或微信号再试。`;
      case "empty_contact":
        return "要查谁？直接回联系人名字，比如：王小明 20。不想查就回“取消”。";
      case "read_failed":
      case "exception":
        return "查询失败：本机微信库暂时读不到。请确认微信已登录、没有锁屏，然后再试。";
      default:
        return "查询失败，请稍后再试。";
    }
  }

  const contact = result.contact || request.contact;
  const messages = result.messages ?? [];
  if (messages.length === 0) {
    return `${contact}最近没有查到文本消息。`;
  }

  const lines = [
    `${contact}最近 ${result.limit ?? request.limit} 条文本消息（查到 ${
      result.count ?? messages.length
    } 条）：`,
  ];
  for (const message of messages) {
    const time = truncateLine(message.time, 20);
    const sender = truncateLine(message.sender || "未知", 30);
    const content = truncateLine(message.content, 300);
    lines.push(`${time} ${sender}：${content}`);
  }
  return lines.join("\n");
}
