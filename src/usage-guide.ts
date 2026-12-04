/**
 * 微信 Bot 使用说明（纯文本，无 Markdown）：
 *   1. 新用户首次发消息时自动发送一次对应权限档位的使用说明；
 *   2. 任意时刻发“使用说明 / 使用手册 / 帮助 / 怎么用 / 功能 / /help”可随时重看；
 *   3. 首次仅发简单招呼（如“你好 / 在吗 / 测试”）时直接回说明，不再额外消耗模型额度；
 *   4. 状态保存在 STATE_DIR/usage-guide-state.json，发送失败不记已发。
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./store.js";
import { stripQuotePrefix } from "./add-user.js";

export const USAGE_GUIDE_VERSION = "1";
export const USAGE_GUIDE_STATE_PATH = path.join(STATE_DIR, "usage-guide-state.json");

export type UsageGuideVariant = "trusted" | "sandbox-open" | "sandbox-gateway";

export type UsageGuideRecord = {
  version: string;
  variant: UsageGuideVariant;
  sentAt: string;
};

type UsageGuideStateFile = {
  version: string;
  sent: Record<string, UsageGuideRecord>;
};

const USAGE_GUIDE_COMMANDS = new Set([
  "使用说明",
  "使用手册",
  "帮助",
  "怎么用",
  "功能",
  "功能介绍",
  "新手指南",
  "使用指南",
  "查看使用说明",
  "发一下使用说明",
  "发我使用说明",
  "你有什么功能",
  "你支持哪些功能",
  "有什么功能",
  "支持哪些功能",
  "你能做什么",
  "你会做什么",
  "能做什么",
  "能干什么",
  "都能干嘛",
  "/help",
  "help",
]);

const SIMPLE_GREETINGS = new Set([
  "你好",
  "您好",
  "你好呀",
  "你好啊",
  "在吗",
  "在么",
  "在不在",
  "嗨",
  "哈喽",
  "哈啰",
  "测试",
  "开始",
  "hi",
  "hello",
  "hey",
  "test",
]);

function normalizeCommandText(raw: string): string {
  const stripped = stripQuotePrefix(raw || "").trim();
  return stripped
    .replace(/[！!。.?？~～，,、\s]+$/gu, "")
    .replace(/^[！!。.?？~～，,、\s]+/gu, "")
    .toLowerCase();
}

export function isUsageGuideCommand(text: string): boolean {
  const normalized = normalizeCommandText(text);
  return Boolean(normalized) && USAGE_GUIDE_COMMANDS.has(normalized);
}

export function isSimpleGreeting(text: string): boolean {
  const normalized = normalizeCommandText(text);
  return Boolean(normalized) && SIMPLE_GREETINGS.has(normalized);
}

export function isAutoUsageGuideEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.BOT_AUTO_USAGE_GUIDE || "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  return true;
}

export function pickUsageGuideVariant(opts: {
  isTrusted: boolean;
  useSandbox: boolean;
  network?: "gateway" | "open";
}): UsageGuideVariant {
  if (opts.isTrusted && !opts.useSandbox) return "trusted";
  if (opts.network === "open") return "sandbox-open";
  return "sandbox-gateway";
}

export function buildUsageGuide(
  variant: UsageGuideVariant,
  opts: { sandboxMode?: boolean } = {},
): string {
  if (variant === "trusted") {
    const addUserLine =
      opts.sandboxMode === false
        ? "1. 发“添加用户”：当前为单人模式（尚未开启 Docker 隔离沙箱），暂不支持拉新微信；如需多人共用，请先在电脑完成沙箱配置并运行 npm run config -- --sandbox-mode true。"
        : "1. 发“添加用户”：直接在微信里生成二维码，让新微信扫码接入（默认自动进入隔离环境）。";
    return [
      "你好，你的微信 AI 助手已经就绪。先介绍一下我能做什么和怎么用。",
      "",
      "一、我能做什么",
      "1. 回答问题、写文案、改写、翻译、总结、列提纲、写代码。",
      "2. 读写本机工作目录里的文件，生成和编辑文本、表格、Word 和 PDF。",
      "3. 联网查资料、查天气、查新闻与检索信息。",
      "4. 接收你发来的图片、文件、语音和视频；5 分钟以内的语音和视频可自动转成文字（需本机启用离线转写）。",
      "5. 你要求生成或整理文件后，我会自动把成品发回微信（一次最多 5 个，单个不超过 50MB）。",
      "",
      "二、管理员常用口令",
      addUserLine,
      "2. 发“新对话”或“/reset”：清空当前对话记忆，重新开始。",
      "3. 发“使用说明”或“帮助”：随时再看一遍这份说明。",
      "4. 电脑端可打开本地管理后台（默认 http://127.0.0.1:8787 ）查看用量、切换引擎/模型和管理用户权限。",
      "",
      "三、使用小贴士",
      "1. 直接说清楚你要什么结果，越具体越好。",
      "2. 发文件时顺便说怎么处理；只发文件没说需求，我会先等你说明。",
      "3. 生成文件后系统会自动发回微信，不需要再问“发给我”。",
      "4. 请勿在聊天中发送银行卡密码、验证码等高度敏感信息。",
      "",
      "现在直接给我发你的第一个需求就可以开始使用。",
    ].join("\n");
  }

  if (variant === "sandbox-open") {
    return [
      "你好，我是你的微信 AI 助手。先简单说明一下我能做什么、怎么用。",
      "",
      "一、我能做什么",
      "1. 回答问题、写文案、改写、翻译、总结、列提纲、写代码；支持联网查资料。",
      "2. 处理你发来的文本、Word、Excel、PDF 等文件，读取内容、汇总整理或生成新文件。",
      "3. 语音和视频里的声音可以转成文字（默认 5 分钟以内，只转写声音，不分析画面）。",
      "4. 生成的文件会自动发回微信，一次最多 5 个，单个不超过 50MB。",
      "",
      "二、暂时不能做",
      "1. 不能访问你的电脑或其他用户的数据，所有文件仅保存在你的专属空间内。",
      "2. 不能发红包、转账、加好友、群发；不会发语音消息，只回文字和文件。",
      "",
      "三、使用规则",
      "1. 直接说需求，越具体越好；不要只发“在吗”。",
      "2. 发文件时说明要做什么；只发文件不说需求，我会先问你怎么处理。",
      "3. 生成文件后我会自动发回，不需要再说“发给我”。",
      "4. 语音转写可能有误差，重要内容建议发文字。",
      "5. 请勿发送密码、验证码、身份证、银行卡等敏感信息。",
      "6. 发“新对话”可以清空当前对话记忆；已生成的文件不会删除。",
      "7. 每天有使用额度，用完会提示，次日自动恢复。",
      "",
      "四、可以直接这样问我",
      "“把下面这段改成 200 字口播稿，语气自然。”",
      "“把这份表格按月份汇总，生成一个新表格发我。”",
      "“这份会议记录提炼 3 条待办。”",
      "",
      "直接发需求即可；发“使用说明”可以随时再看这份说明。",
    ].join("\n");
  }

  return [
    "你好，我是你的微信 AI 助手。先简单说明一下我能做什么、怎么用。",
    "",
    "一、我能做什么",
    "1. 回答问题、写文案、改写、翻译、总结、列提纲、写代码。",
    "2. 处理你发来的文本、Word、Excel、PDF 等文件，读取内容、汇总整理或生成新文件。",
    "3. 语音和视频里的声音可以转成文字（默认 5 分钟以内，只转写声音，不分析画面）。",
    "4. 生成的文件会自动发回微信，一次最多 5 个，单个不超过 50MB。",
    "",
    "二、暂时不能做",
    "1. 当前模式不能联网，无法查实时天气、新闻、股价、汇率或抓取网页。",
    "2. 不能访问你的电脑或其他用户的数据，所有文件仅保存在你的专属空间内。",
    "3. 不能发红包、转账、加好友、群发；不会发语音消息，只回文字和文件。",
    "",
    "三、使用规则",
    "1. 直接说需求，越具体越好；不要只发“在吗”。",
    "2. 发文件时说明要做什么；只发文件不说需求，我会先问你怎么处理。",
    "3. 生成文件后我会自动发回，不需要再说“发给我”。",
    "4. 语音转写可能有误差，重要内容建议发文字。",
    "5. 请勿发送密码、验证码、身份证、银行卡等敏感信息。",
    "6. 发“新对话”可以清空当前对话记忆；已生成的文件不会删除。",
    "7. 每天有使用额度，用完会提示，次日自动恢复。",
    "",
    "四、可以直接这样问我",
    "“把下面这段改成 200 字口播稿，语气自然。”",
    "“把这份表格按月份汇总，生成一个新表格发我。”",
    "“这份会议记录提炼 3 条待办。”",
    "",
    "直接发需求即可；发“使用说明”可以随时再看这份说明。",
  ].join("\n");
}

function readState(file = USAGE_GUIDE_STATE_PATH): UsageGuideStateFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UsageGuideStateFile>;
    if (raw && typeof raw === "object" && raw.sent && typeof raw.sent === "object") {
      return {
        version: typeof raw.version === "string" ? raw.version : USAGE_GUIDE_VERSION,
        sent: raw.sent as Record<string, UsageGuideRecord>,
      };
    }
  } catch {
    /* 首次运行或文件损坏按空状态处理 */
  }
  return { version: USAGE_GUIDE_VERSION, sent: {} };
}

export function hasSentUsageGuide(
  userId: string,
  file = USAGE_GUIDE_STATE_PATH,
): boolean {
  if (!userId) return true;
  const state = readState(file);
  return state.sent[userId]?.version === USAGE_GUIDE_VERSION;
}

export function markUsageGuideSent(
  userId: string,
  variant: UsageGuideVariant,
  file = USAGE_GUIDE_STATE_PATH,
  now = new Date(),
): void {
  if (!userId) return;
  try {
    const state = readState(file);
    state.version = USAGE_GUIDE_VERSION;
    state.sent[userId] = {
      version: USAGE_GUIDE_VERSION,
      variant,
      sentAt: now.toISOString(),
    };
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(
      "  [usage-guide] 写入已发送状态失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

export function shouldAutoSendUsageGuide(
  userId: string,
  file = USAGE_GUIDE_STATE_PATH,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAutoUsageGuideEnabled(env)) return false;
  if (!userId || userId.startsWith("selftest_")) return false;
  return !hasSentUsageGuide(userId, file);
}
