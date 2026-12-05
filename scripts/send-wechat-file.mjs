#!/usr/bin/env node
/**
 * 独立发送脚本：把本地文件通过 iLink 发送到指定微信用户。
 * 用法: node scripts/send-wechat-file.mjs <文件路径> <用户ID>
 *
 * 必须显式指定用户，避免把文件发错人。
 * 依赖先运行 `npm run build`，复用 src/media.ts 里已验证的加密上传逻辑。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDotEnvOnce } from "./load-dotenv.mjs";
import {
  buildMediaItem,
  mediaTypeForName,
  sendMediaMessage,
  uploadMediaToCdn,
} from "../dist/media.js";

loadDotEnvOnce();

const STATE_DIR =
  process.env.WEIXIN_CLAUDE_BOT_HOME ||
  path.join(os.homedir(), ".weixin-claude-bot");
const creds = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "credentials.json"), "utf8"));
const tokens = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "context-tokens.json"), "utf8"));

const args = process.argv.slice(2);
const filePath = args[0];
const to = args[1];

if (!filePath || !to) {
  console.error("用法: node scripts/send-wechat-file.mjs <文件路径> <用户ID>");
  process.exit(2);
}
if (!tokens[to]) {
  console.error("这个用户没有 context_token，请先让他在微信里给机器人发一条消息。");
  process.exit(2);
}

const abs = path.resolve(filePath);
if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
  console.error(`文件不存在: ${abs}`);
  process.exit(2);
}
const stat = fs.statSync(abs);
const mediaType = mediaTypeForName(abs);

console.error(`[1/2] 加密并上传: ${path.basename(abs)}（${stat.size} bytes）`);
const upload = await uploadMediaToCdn({
  baseUrl: creds.baseUrl,
  token: creds.botToken,
  toUserId: to,
  filePath: abs,
  mediaType,
});

console.error("[2/2] 发送媒体消息...");
await sendMediaMessage({
  baseUrl: creds.baseUrl,
  token: creds.botToken,
  toUser: to,
  contextToken: tokens[to],
  item: buildMediaItem(upload, {
    path: abs,
    name: path.basename(abs),
    size: stat.size,
    mediaType,
  }),
});

console.log(JSON.stringify({ ok: true, file: abs, to, mediaType, size: stat.size }));
