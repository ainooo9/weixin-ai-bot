/**
 * 供纯 JS 运维脚本与管理后台（admin/、scripts/*.mjs）共用的轻量 .env 加载器。
 * 与 src/env.ts 行为保持一致：先读仓库根目录 .env，再读状态目录 .env，不覆盖已有环境变量。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

let loaded = false;

function parseEnvContent(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf("=");
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = cleaned.slice(eq + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === "\"") {
        value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, "\"");
      }
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    result[key] = value;
  }
  return result;
}

function loadFile(filePath, target) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
    const parsed = parseEnvContent(fs.readFileSync(filePath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (target[k] === undefined) target[k] = v;
    }
  } catch {
    /* 读取失败静默忽略 */
  }
}

export function loadDotEnvOnce(target = process.env) {
  if (loaded && target === process.env) return;
  if (target === process.env) loaded = true;
  loadFile(path.join(REPO_ROOT, ".env"), target);
  const stateDir =
    target.WEIXIN_CLAUDE_BOT_HOME || path.join(os.homedir(), ".weixin-claude-bot");
  loadFile(path.join(stateDir, ".env"), target);
}
