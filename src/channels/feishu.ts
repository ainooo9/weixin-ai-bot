/**
 * 飞书 / Lark 官方 WebSocket 长连接渠道适配器（免公网 IP、免域名、免 Webhook）。
 *
 * 使用官方 `@larksuiteoapi/node-sdk` 的 `WSClient` 主动连向飞书服务器接收消息事件
 * `im.message.receive_v1`，通过 `Client.im.message.reply` 回复纯文本。
 * 仅在 .env 配置了 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET` 时动态加载 SDK，
 * 未启用飞书时不占用额外启动时间或内存。
 */
import { generateMultiPlatformInviteBundle } from "./qr-bundle.js";
import type { ChannelReplySink, IncomingChannelMessage } from "./runner.js";

const FEISHU_MAX_CHARS = 3800;
const DEDUP_LIMIT = 500;

export function parseFeishuTextContent(rawContent: string | undefined): string {
  if (!rawContent) return "";
  try {
    const parsed = JSON.parse(rawContent) as { text?: unknown };
    if (typeof parsed.text === "string") {
      // 去掉群聊 @机器人 占位标签（例如 @_user_1）
      return parsed.text.replace(/@_user_\d+\s*/g, "").trim();
    }
  } catch {
    /* 非 JSON 时回退 */
  }
  return "";
}

export function splitFeishuText(text: string, maxLen = FEISHU_MAX_CHARS): string[] {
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

export type FeishuChannelHandle = {
  appId: string;
  stop: () => void;
};

/** 启动飞书官方 WebSocket 长连接（未配置 AppID/AppSecret 时返回 null）。 */
export async function startFeishuChannel(opts: {
  onMessage: (msg: IncomingChannelMessage, sink: ChannelReplySink) => Promise<void>;
  stateDir?: string;
}): Promise<FeishuChannelHandle | null> {
  const appId = process.env.FEISHU_APP_ID?.trim() || "";
  const appSecret = process.env.FEISHU_APP_SECRET?.trim() || "";
  if (
    !appId ||
    !appSecret ||
    /^(?:replace_with|your[_-]|xxx+)/i.test(appId) ||
    /^(?:replace_with|your[_-]|xxx+)/i.test(appSecret)
  ) {
    return null;
  }

  const domainKey = (process.env.FEISHU_DOMAIN?.trim() || "feishu").toLowerCase();
  const lark = await import("@larksuiteoapi/node-sdk");
  const domain = domainKey === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;

  const client = new lark.Client({
    appId,
    appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.warn,
  });

  const seenIds: string[] = [];
  const seenSet = new Set<string>();
  const rememberMessageId = (id: string): boolean => {
    if (!id) return true;
    if (seenSet.has(id)) return false;
    seenSet.add(id);
    seenIds.push(id);
    if (seenIds.length > DEDUP_LIMIT) {
      const oldest = seenIds.shift();
      if (oldest) seenSet.delete(oldest);
    }
    return true;
  };

  const dispatcher = new lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (data: {
      sender?: {
        sender_id?: { open_id?: string; user_id?: string };
        sender_type?: string;
      };
      message?: {
        message_id?: string;
        chat_id?: string;
        chat_type?: string;
        message_type?: string;
        content?: string;
        mentions?: Array<{ key?: string; name?: string }>;
      };
    }) => {
      try {
        if (data?.sender?.sender_type === "app") return;
        const msg = data?.message;
        if (!msg?.message_id || !msg.chat_id) return;
        if (!rememberMessageId(msg.message_id)) return;
        if (msg.message_type !== "text") return;

        const isPrivate = msg.chat_type === "p2p";
        // 群聊仅在被 @ 提及时响应
        if (!isPrivate && (!msg.mentions || msg.mentions.length === 0)) return;

        const text = parseFeishuTextContent(msg.content);
        if (!text) return;

        const openId = data.sender?.sender_id?.open_id || data.sender?.sender_id?.user_id;
        if (!openId) return;

        const messageId = msg.message_id;
        const chatId = msg.chat_id;

        const sink: ChannelReplySink = {
          sendText: async (reply: string) => {
            const chunks = splitFeishuText(reply);
            for (let i = 0; i < chunks.length; i++) {
              const content = JSON.stringify({ text: chunks[i] });
              if (i === 0) {
                await client.im.message.reply({
                  path: { message_id: messageId },
                  data: { msg_type: "text", content },
                });
              } else {
                await client.im.message.create({
                  params: { receive_id_type: "chat_id" },
                  data: { receive_id: chatId, msg_type: "text", content },
                });
              }
            }
          },
          sendInviteBundle: async (remark?: string, createdBy?: string) => {
            const bundle = await generateMultiPlatformInviteBundle({
              remark,
              createdBy,
              stateDir: opts.stateDir,
            });
            await sink.sendText(
              `${bundle.shareText}\n\n（多平台高清二维码与离线邀请卡 invite-card.html 已保存至本机状态目录；也可在电脑运行 npm run invite 或访问后台 /api/invites 查看）`,
            );
          },
        };

        await opts.onMessage(
          {
            platform: "feishu",
            externalUserId: openId,
            text,
            isPrivate,
          },
          sink,
        );
      } catch (err) {
        console.error(
          "[飞书] 处理消息异常:",
          err instanceof Error ? err.message : err,
        );
      }
    },
  });

  const wsClient = new lark.WSClient({
    appId,
    appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.warn,
  });

  void Promise.resolve(wsClient.start({ eventDispatcher: dispatcher })).catch((err) => {
    console.error(
      `⚠️ [飞书] WebSocket 长连接启动异常：${err instanceof Error ? err.message : err}`,
    );
  });
  console.log(
    `✅ [飞书] 官方 WebSocket 长连接已启动（AppID: ${appId}，域: ${domainKey === "lark" ? "Lark" : "飞书"}）`,
  );

  return {
    appId,
    stop() {
      try {
        (wsClient as unknown as { close?: () => void }).close?.();
      } catch {
        /* ignore */
      }
    },
  };
}
