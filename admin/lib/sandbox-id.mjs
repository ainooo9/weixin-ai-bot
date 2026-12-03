/**
 * 微信 ID → 沙箱用户 ID。
 *
 * 优先读 Bot 写的 user-map.json；映射缺失时用与 src/claude/sandbox.ts
 * 完全相同的 sha1 算法兜底，保证后台和 Bot 指向同一个 usage 文件。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { USER_MAP_PATH } from "./paths.mjs";

/** 读取「微信 ID → 沙箱 ID」对照表；损坏时返回空对象。 */
export function loadUserMap(mapPath = USER_MAP_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

/** 与 src/claude/sandbox.ts 的 sandboxUserId() 同一算法。 */
export function computeSandboxId(wxid) {
  const hash = crypto.createHash("sha1").update(String(wxid)).digest("hex").slice(0, 16);
  return `wx_${hash}`;
}

export function sandboxIdFor(wxid, map) {
  const known = map?.[wxid];
  return typeof known === "string" && known ? known : computeSandboxId(wxid);
}
