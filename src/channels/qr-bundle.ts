/**
 * 多平台二维码邀请合集生成器（微信 / Telegram / 飞书 / QQ 官方机器人入口）。
 *
 * 一次生成：
 *   1. 每个已启用平台的独立高清 PNG 二维码（可直接发到微信/Telegram/飞书群或私聊）；
 *   2. 一份单文件离线可打开的多平台选择卡片 HTML（invite-card.html），
 *      把所有已启用平台的二维码并排展示，顾客习惯用哪个软件就扫哪个码；
 *   3. 一段可直接转发的大白话文字说明（含邀请码与过期时间）。
 *
 * 零原生 C++ 编译依赖（只用仓库已自带的 `qrcode`）。
 */
import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import { loadCredentials, STATE_DIR } from "../store.js";
import {
  createInvite,
  type ChannelPlatform,
  type InviteRecord,
} from "./invites.js";

export type ConfiguredChannelSummary = {
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  mode: "live-dynamic" | "live-static" | "qr-slot";
  detail: string;
  botHandle?: string;
  joinUrl?: string;
};

export type GeneratedPlatformQr = {
  platform: ChannelPlatform;
  name: string;
  badge: string;
  accent: string;
  pngPath: string;
  fileName: string;
  joinUrl?: string;
  dataUrl: string;
  instruction: string;
  needsCodeReply: boolean;
};

export type MultiPlatformInviteBundle = {
  invite: InviteRecord;
  outputDir: string;
  htmlCardPath: string;
  items: GeneratedPlatformQr[];
  unconfigured: ConfiguredChannelSummary[];
  shareText: string;
};

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isPlaceholder(val: string | undefined): boolean {
  const v = (val || "").trim();
  if (!v) return true;
  return /^(?:replace_with|your[_-]|xxx+|placeholder|changeme)/i.test(v) || v.includes("填你的");
}

/** 汇总当前电脑已启用的所有聊天平台（绝不返回任何 Token / Secret 明文）。 */
export function inspectConfiguredChannels(opts?: {
  env?: NodeJS.ProcessEnv;
  hasWechatCreds?: boolean;
}): ConfiguredChannelSummary[] {
  const env = opts?.env ?? process.env;
  const hasWechat = opts?.hasWechatCreds ?? Boolean(loadCredentials()?.botToken);

  const tgToken = env.TELEGRAM_BOT_TOKEN?.trim() || "";
  const tgUser = (env.TELEGRAM_BOT_USERNAME?.trim() || "").replace(/^@/, "");
  const tgEnabled = !isPlaceholder(tgToken);

  const fsAppId = env.FEISHU_APP_ID?.trim() || "";
  const fsSecret = env.FEISHU_APP_SECRET?.trim() || "";
  const fsCustomUrl = env.FEISHU_BOT_QR_URL?.trim() || "";
  const fsDomain = (env.FEISHU_DOMAIN?.trim() || "feishu").toLowerCase();
  const fsEnabled = !isPlaceholder(fsAppId) && !isPlaceholder(fsSecret);
  const fsDefaultUrl = fsAppId
    ? fsDomain === "lark"
      ? `https://applink.larksuite.com/client/bot/open?appId=${encodeURIComponent(fsAppId)}`
      : `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(fsAppId)}`
    : undefined;

  const qqUrl = env.QQ_BOT_QR_URL?.trim() || "";
  const qqName = env.QQ_BOT_NAME?.trim() || "官方 QQ 机器人";
  const qqEnabled = /^https?:\/\//i.test(qqUrl) && !isPlaceholder(qqUrl);

  return [
    {
      platform: "wechat",
      name: "微信",
      enabled: hasWechat,
      mode: "live-dynamic",
      detail: hasWechat ? "已登录（动态生成一次性扫码登录二维码）" : "未登录（运行 npm run login 扫码接入）",
    },
    {
      platform: "telegram",
      name: "Telegram",
      enabled: tgEnabled,
      mode: "live-static",
      botHandle: tgUser ? `@${tgUser}` : undefined,
      joinUrl: tgUser ? `https://t.me/${tgUser}` : undefined,
      detail: tgEnabled
        ? tgUser
          ? `已启用（@${tgUser}，支持带一次性邀请码的直达二维码）`
          : "已填 Token（建议补填 TELEGRAM_BOT_USERNAME 以生成直达二维码）"
        : "未配置（可选，免费免服务器，在 @BotFather 获取 Token）",
    },
    {
      platform: "feishu",
      name: "飞书",
      enabled: fsEnabled,
      mode: "live-static",
      botHandle: env.FEISHU_BOT_NAME?.trim() || fsAppId || undefined,
      joinUrl: fsCustomUrl || fsDefaultUrl,
      detail: fsEnabled
        ? `已启用（官方 ${fsDomain === "lark" ? "Lark" : "飞书"} WebSocket 长连接，免公网服务器）`
        : "未配置（可选，官方免费免服务器，在飞书开放平台建应用）",
    },
    {
      platform: "qq",
      name: "QQ（官方入口）",
      enabled: qqEnabled,
      mode: "qr-slot",
      botHandle: qqEnabled ? qqName : undefined,
      joinUrl: qqEnabled ? qqUrl : undefined,
      detail: qqEnabled
        ? `已配置官方机器人分享链接（${qqName}，零封号风险）`
        : "未配置（可选；仅支持官方 QQ 开放平台链接，不接高风险第三方协议）",
    },
  ];
}

function formatExpiryZh(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderInviteCardHtml(bundle: {
  invite: InviteRecord;
  items: GeneratedPlatformQr[];
  unconfigured: ConfiguredChannelSummary[];
}): string {
  const { invite, items } = bundle;
  const expiryText = formatExpiryZh(invite.expiresAt);
  const cols = items.length <= 1 ? 1 : items.length === 2 ? 2 : items.length === 3 ? 3 : 2;

  const cardsHtml = items
    .map((item) => {
      const linkBtn = item.joinUrl
        ? `<a class="btn" style="background:${escapeHtml(item.accent)}" href="${escapeHtml(item.joinUrl)}" target="_blank" rel="noopener noreferrer">直接打开 ${escapeHtml(item.name)}</a>`
        : `<span class="hint-chip">请在手机微信内扫一扫</span>`;
      const codeBox = item.needsCodeReply
        ? `<div class="bind-box">扫码后发送：<code>/bind ${escapeHtml(invite.code)}</code></div>`
        : `<div class="bind-box ok">扫码后直接确认即可，无需手输邀请码</div>`;

      return `<article class="card" style="border-top:5px solid ${escapeHtml(item.accent)}">
  <div class="card-head">
    <span class="badge" style="background:${escapeHtml(item.accent)}">${escapeHtml(item.badge)}</span>
    <h2>${escapeHtml(item.name)}</h2>
  </div>
  <div class="qr-wrap">
    <img src="${item.dataUrl}" alt="${escapeHtml(item.name)} 二维码" />
  </div>
  <p class="desc">${escapeHtml(item.instruction)}</p>
  ${codeBox}
  <div class="actions">${linkBtn}</div>
</article>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI 助手多平台邀请卡 · ${escapeHtml(invite.code)}</title>
<style>
  :root { --bg:#f4f7fb; --card:#ffffff; --text:#18212f; --muted:#5a6577; --line:#e3e8f0; }
  * { box-sizing:border-box; }
  body { margin:0; padding:28px 16px 48px; background:var(--bg); color:var(--text);
         font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  .wrap { max-width:960px; margin:0 auto; }
  header { background:linear-gradient(135deg,#0f172a,#1e3a8a); color:#fff; border-radius:18px;
           padding:26px 28px; box-shadow:0 12px 32px rgba(15,23,42,.15); margin-bottom:22px; }
  header h1 { margin:0 0 8px; font-size:24px; }
  header p { margin:0; opacity:.9; font-size:15px; line-height:1.6; }
  .meta { display:flex; flex-wrap:wrap; gap:10px; margin-top:16px; align-items:center; }
  .pill { background:rgba(255,255,255,.15); padding:6px 12px; border-radius:999px; font-size:13px; }
  .copy-btn { background:#38bdf8; color:#0f172a; border:none; border-radius:999px; padding:7px 14px;
              font-weight:700; font-size:13px; cursor:pointer; }
  .copy-btn:hover { filter:brightness(1.06); }
  .grid { display:grid; grid-template-columns:repeat(${cols},minmax(0,1fr)); gap:18px; }
  @media (max-width:720px) { .grid { grid-template-columns:1fr; } }
  .card { background:var(--card); border-radius:16px; padding:20px; border:1px solid var(--line);
          box-shadow:0 6px 20px rgba(15,23,42,.06); display:flex; flex-direction:column; align-items:center; text-align:center; }
  .card-head { display:flex; align-items:center; gap:8px; margin-bottom:12px; }
  .card-head h2 { margin:0; font-size:19px; }
  .badge { color:#fff; font-size:11px; font-weight:700; padding:3px 8px; border-radius:6px; }
  .qr-wrap { background:#fff; padding:12px; border:1px solid var(--line); border-radius:12px; margin:4px 0 12px; }
  .qr-wrap img { width:220px; height:220px; display:block; object-fit:contain; }
  .desc { margin:0 0 10px; color:var(--muted); font-size:14px; line-height:1.6; min-height:42px; }
  .bind-box { width:100%; background:#f1f5f9; border:1px dashed #cbd5e1; border-radius:10px; padding:8px 10px;
              font-size:13px; margin-bottom:12px; }
  .bind-box.ok { background:#ecfdf5; border-color:#6ee7b7; color:#065f46; }
  .bind-box code { font-family:ui-monospace,Consolas,monospace; font-weight:700; color:#0f172a; }
  .actions { margin-top:auto; }
  .btn { display:inline-block; color:#fff; text-decoration:none; padding:9px 18px; border-radius:10px;
         font-size:14px; font-weight:600; }
  .hint-chip { display:inline-block; color:var(--muted); font-size:13px; padding:7px 12px;
               background:#f8fafc; border-radius:10px; border:1px solid var(--line); }
  footer { margin-top:22px; text-align:center; color:var(--muted); font-size:13px; line-height:1.7; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>任选一个常用聊天软件，扫码即可开始用 AI 助手</h1>
    <p>下面这些平台连的是同一个 AI 助手，<strong>挑你平时最顺手的一个扫码就行</strong>，不需要每个都扫。${
      invite.remark ? `（专属备注：${escapeHtml(invite.remark)}）` : ""
    }</p>
    <div class="meta">
      <span class="pill">专属邀请码：<strong>${escapeHtml(invite.code)}</strong></span>
      <span class="pill">有效期至：${escapeHtml(expiryText)}${items.some((i) => i.platform === "wechat") ? "（微信动态码仅 8 分钟有效）" : ""}</span>
      <span class="pill">可用次数：${invite.maxUses} 次</span>
      <button class="copy-btn" type="button" onclick="copyCode()">一键复制 /bind 指令</button>
    </div>
  </header>
  <section class="grid">
    ${cardsHtml || '<div class="card"><p class="desc">当前尚未生成任何平台二维码，请先在 .env 中配置至少一个聊天平台。</p></div>'}
  </section>
  <footer>
    接入成功后先发一句 <strong>「你好」</strong>，机器人会自动发给你完整使用说明。<br/>
    本卡片为单文件离线页面，可直接截图或整体转发给受邀人（请勿公开群发专属邀请码）。
  </footer>
</div>
<script>
function copyCode() {
  var text = "/bind ${escapeHtml(invite.code)}";
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else {
    fallback();
  }
  function fallback() {
    var ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); done(); } catch (e) { alert("请手动复制：" + text); }
    document.body.removeChild(ta);
  }
  function done() {
    var btn = document.querySelector(".copy-btn");
    if (btn) { btn.textContent = "已复制：" + text; setTimeout(function(){ btn.textContent = "一键复制 /bind 指令"; }, 2000); }
  }
}
</script>
</body>
</html>
`;
}

/**
 * 生成多平台邀请二维码合集（独立 PNG + 单文件离线 HTML 卡片 + 转发文字）。
 * 如果传入了 `wechatQrPngPath`（例如微信“添加用户”刚生成的动态扫码 PNG），会自动并入同一张邀请卡！
 */
export async function generateMultiPlatformInviteBundle(opts: {
  invite?: InviteRecord;
  remark?: string;
  ttlHours?: number;
  maxUses?: number;
  createdBy?: string;
  wechatQrPngPath?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  includeWechatSlot?: boolean;
} = {}): Promise<MultiPlatformInviteBundle> {
  const stateDir = opts.stateDir ?? STATE_DIR;
  const env = opts.env ?? process.env;
  const invite =
    opts.invite ??
    createInvite({
      remark: opts.remark,
      ttlHours: opts.ttlHours,
      maxUses: opts.maxUses,
      createdBy: opts.createdBy,
      stateDir,
    });

  const outputDir = path.join(stateDir, "invites", invite.code);
  fs.mkdirSync(outputDir, { recursive: true });

  const channels = inspectConfiguredChannels({ env });
  const items: GeneratedPlatformQr[] = [];
  const unconfigured: ConfiguredChannelSummary[] = [];

  // 1. 微信（若传入了刚生成的动态二维码 PNG）
  if (opts.wechatQrPngPath && fs.existsSync(opts.wechatQrPngPath)) {
    const dest = path.join(outputDir, "wechat-qr.png");
    fs.copyFileSync(opts.wechatQrPngPath, dest);
    const b64 = fs.readFileSync(dest).toString("base64");
    items.push({
      platform: "wechat",
      name: "微信",
      badge: "WECHAT",
      accent: "#07c160",
      pngPath: dest,
      fileName: "1-微信扫码接入.png",
      dataUrl: `data:image/png;base64,${b64}`,
      instruction: "用【要接入的那部手机微信】扫一扫并点确认（8 分钟内有效，不要转发给他人）。",
      needsCodeReply: false,
    });
  } else if (opts.includeWechatSlot !== false) {
    const wx = channels.find((c) => c.platform === "wechat");
    if (wx && !wx.enabled) unconfigured.push(wx);
  }

  // 2. Telegram（带一次性 start=INV-XXXX 参数，扫码点 Start 全自动放行！）
  const tg = channels.find((c) => c.platform === "telegram")!;
  if (tg.enabled && tg.botHandle) {
    const username = tg.botHandle.replace(/^@/, "");
    const deepLink = `https://t.me/${username}?start=${encodeURIComponent(invite.code)}`;
    const dest = path.join(outputDir, "telegram-qr.png");
    await QRCode.toFile(dest, deepLink, { width: 440, margin: 2 });
    const b64 = fs.readFileSync(dest).toString("base64");
    items.push({
      platform: "telegram",
      name: "Telegram",
      badge: "TELEGRAM",
      accent: "#0088cc",
      pngPath: dest,
      fileName: "2-Telegram扫码接入.png",
      joinUrl: deepLink,
      dataUrl: `data:image/png;base64,${b64}`,
      instruction: `扫码或点击打开 @${username}，点底部「Start / 开始」即自动开通，无需手动输码。`,
      needsCodeReply: false,
    });
  } else {
    unconfigured.push(tg);
  }

  // 3. 飞书（官方 AppLink 机器人二维码 + 发送 /bind INV-XXXX 自动放行）
  const fsCh = channels.find((c) => c.platform === "feishu")!;
  if (fsCh.enabled && fsCh.joinUrl) {
    const dest = path.join(outputDir, "feishu-qr.png");
    await QRCode.toFile(dest, fsCh.joinUrl, { width: 440, margin: 2 });
    const b64 = fs.readFileSync(dest).toString("base64");
    items.push({
      platform: "feishu",
      name: "飞书",
      badge: "FEISHU",
      accent: "#3370ff",
      pngPath: dest,
      fileName: "3-飞书扫码接入.png",
      joinUrl: fsCh.joinUrl,
      dataUrl: `data:image/png;base64,${b64}`,
      instruction: "用飞书扫一扫打开机器人对话框，发送下方 /bind 邀请码即可自动开通。",
      needsCodeReply: true,
    });
  } else {
    unconfigured.push(fsCh);
  }

  // 4. QQ 官方机器人入口位（仅展示官方链接二维码，不接高风险第三方协议）
  const qq = channels.find((c) => c.platform === "qq")!;
  if (qq.enabled && qq.joinUrl) {
    const dest = path.join(outputDir, "qq-qr.png");
    await QRCode.toFile(dest, qq.joinUrl, { width: 440, margin: 2 });
    const b64 = fs.readFileSync(dest).toString("base64");
    items.push({
      platform: "qq",
      name: qq.botHandle || "QQ 机器人",
      badge: "QQ 官方",
      accent: "#12b7f5",
      pngPath: dest,
      fileName: "4-QQ官方扫码接入.png",
      joinUrl: qq.joinUrl,
      dataUrl: `data:image/png;base64,${b64}`,
      instruction: "用手机 QQ 扫一扫添加官方机器人入口（仅展示官方分享码，零封号风险）。",
      needsCodeReply: false,
    });
  } else {
    unconfigured.push(qq);
  }

  const htmlCardPath = path.join(outputDir, "invite-card.html");
  fs.writeFileSync(htmlCardPath, renderInviteCardHtml({ invite, items, unconfigured }), "utf8");

  const lines: string[] = [
    `【AI 助手多平台邀请】${invite.remark ? `（${invite.remark}）` : ""}`,
    `任选你最常用的一个平台扫码接入即可（邀请码：${invite.code}，有效期至 ${formatExpiryZh(invite.expiresAt)}）：`,
  ];
  for (const item of items) {
    lines.push(
      `· ${item.name}：${item.joinUrl ? item.joinUrl : "请扫上方微信二维码"}${
        item.needsCodeReply ? `（打开后发送：/bind ${invite.code}）` : "（扫码确认即自动开通）"
      }`,
    );
  }
  lines.push("开通后发一句「你好」即可收到完整使用说明。");

  return {
    invite,
    outputDir,
    htmlCardPath,
    items,
    unconfigured,
    shareText: lines.join("\n"),
  };
}
