/**
 * Telegram 官方 Bot API 渠道适配器（零额外 npm 依赖，纯 fetch 长轮询，免公网服务器）。
 *
 * 支持：
 *   - `/start INV-XXXX` 扫码一键自动核销邀请码并开通白名单（零手输！）
 *   - `/bind INV-XXXX` 或 `邀请码 INV-XXXX` 绑定开通
 *   - `/invite [备注]` 或管理员发 `添加用户` / `多平台二维码`：直接在 Telegram 发多平台二维码合集
 *   - `/reset` / `新对话` 清空会话记忆
 *   - `/help` / `使用说明` 下发纯文本使用说明
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "../store.js";
import { generateMultiPlatformInviteBundle } from "./qr-bundle.js";
import type { IncomingChannelMessage, ChannelReplySink } from "./runner.js";

const TG_MAX_CHARS = 4000;

type TgUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    caption?: string;
    from?: {
      id: number;
      is_bot?: boolean;
      username?: string;
      first_name?: string;
      last_name?: string;
    };
    chat: {
      id: number;
      type: string;
    };
  };
};

export function splitTelegramText(text: string, maxLen = TG_MAX_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf("\n", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function offsetPath(stateDir: string): string {
  return path.join(stateDir, "telegram-offset.txt");
}

function loadOffset(stateDir: string): number {
  try {
    const n = Number(fs.readFileSync(offsetPath(stateDir), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function saveOffset(stateDir: string, offset: number): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(offsetPath(stateDir), String(offset), "utf8");
}

async function tgCall<T>(
  apiBase: string,
  token: string,
  method: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<T> {
  const url = `${apiBase.replace(/\/+$/, "")}/bot${token}/${method}`;
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: reqSignal,
  });
  const json = (await res.json()) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram ${method} 失败：${json.description || `HTTP ${res.status}`}`);
  }
  return json.result as T;
}

async function tgSendPhoto(
  apiBase: string,
  token: string,
  chatId: number,
  pngPath: string,
  caption: string,
): Promise<void> {
  const url = `${apiBase.replace(/\/+$/, "")}/bot${token}/sendPhoto`;
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption.slice(0, 1000));
  const buf = fs.readFileSync(pngPath);
  form.append("photo", new Blob([buf], { type: "image/png" }), path.basename(pngPath));
  const res = await fetch(url, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Telegram sendPhoto 失败：HTTP ${res.status} ${text.slice(0, 120)}`);
  }
}

export type TelegramChannelHandle = {
  botUsername?: string;
  stop: () => void;
};

/** 启动 Telegram 长轮询（若未配置 TELEGRAM_BOT_TOKEN 则返回 null）。 */
export async function startTelegramChannel(opts: {
  onMessage: (msg: IncomingChannelMessage, sink: ChannelReplySink) => Promise<void>;
  stateDir?: string;
}): Promise<TelegramChannelHandle | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || "";
  if (!token || /^(?:replace_with|your[_-]|xxx+)/i.test(token)) {
    return null;
  }
  const apiBase = process.env.TELEGRAM_API_BASE?.trim() || "https://api.telegram.org";
  const stateDir = opts.stateDir ?? STATE_DIR;
  const abort = new AbortController();

  let botUsername = (process.env.TELEGRAM_BOT_USERNAME?.trim() || "").replace(/^@/, "");
  try {
    const me = await tgCall<{ username?: string }>(
      apiBase,
      token,
      "getMe",
      {},
      AbortSignal.timeout(10_000),
    );
    if (me?.username && !botUsername) {
      botUsername = me.username;
      process.env.TELEGRAM_BOT_USERNAME = botUsername;
    }
    console.log(`✅ [Telegram] 渠道已上线：@${botUsername || "unknown"}`);
  } catch (err) {
    console.error(
      `⚠️ [Telegram] 校验 Token 失败（稍后将自动重试）：${err instanceof Error ? err.message : err}`,
    );
  }

  let offset = loadOffset(stateDir);
  let stopped = false;

  const loop = async () => {
    while (!stopped) {
      try {
        const updates = await tgCall<TgUpdate[]>(
          apiBase,
          token,
          "getUpdates",
          { offset, timeout: 30, allowed_updates: ["message"] },
          abort.signal,
          45_000,
        );
        for (const u of updates || []) {
          offset = Math.max(offset, u.update_id + 1);
          saveOffset(stateDir, offset);

          const m = u.message;
          if (!m || !m.from || m.from.is_bot) continue;
          const text = (m.text || m.caption || "").trim();
          if (!text) continue;

          // 群聊只在 @本bot 或针对本bot的斜杠命令时触发，忽略发给其他机器人的 /cmd@other_bot
          if (m.chat.type !== "private" && botUsername) {
            const lower = text.toLowerCase();
            const mention = `@${botUsername.toLowerCase()}`;
            const cmdAt = /^\/[a-z0-9_]+@([a-z0-9_]+)/i.exec(text);
            if (cmdAt && cmdAt[1].toLowerCase() !== botUsername.toLowerCase()) {
              continue;
            }
            if (!lower.includes(mention) && !text.startsWith("/")) {
              continue;
            }
          }

          const displayHint =
            [m.from.first_name, m.from.last_name].filter(Boolean).join(" ").trim() ||
            (m.from.username ? `@${m.from.username}` : undefined);

          const chatId = m.chat.id;
          const replyTo = m.chat.type === "private" ? undefined : m.message_id;

          const sink: ChannelReplySink = {
            sendText: async (reply: string) => {
              for (const chunk of splitTelegramText(reply)) {
                await tgCall(apiBase, token, "sendMessage", {
                  chat_id: chatId,
                  text: chunk,
                  ...(replyTo ? { reply_to_message_id: replyTo } : {}),
                });
              }
            },
            sendInviteBundle: async (remark?: string, createdBy?: string) => {
              const bundle = await generateMultiPlatformInviteBundle({
                remark,
                createdBy,
                stateDir,
              });
              for (const item of bundle.items) {
                await tgSendPhoto(
                  apiBase,
                  token,
                  chatId,
                  item.pngPath,
                  `【${item.name}】${item.instruction}${
                    item.needsCodeReply ? `\n邀请码指令：/bind ${bundle.invite.code}` : ""
                  }`,
                );
              }
              await sink.sendText(bundle.shareText);
            },
          };

          const incoming: IncomingChannelMessage = {
            platform: "telegram",
            externalUserId: String(m.from.id),
            text: botUsername
              ? text.replace(new RegExp(`@${botUsername}\\b`, "gi"), "").trim()
              : text,
            displayHint,
            isPrivate: m.chat.type === "private",
          };

          void opts.onMessage(incoming, sink).catch((err) => {
            console.error(
              "[Telegram] 处理消息异常:",
              err instanceof Error ? err.message : err,
            );
          });
        }
      } catch (err) {
        if (stopped || abort.signal.aborted) break;
        console.error(
          `[Telegram] 轮询异常，5 秒后重试：${err instanceof Error ? err.message : err}`,
        );
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
  };

  void loop();

  return {
    botUsername: botUsername || undefined,
    stop() {
      stopped = true;
      abort.abort();
    },
  };
}
