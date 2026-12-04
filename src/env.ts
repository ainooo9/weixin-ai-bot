/**
 * 轻量零依赖 .env 加载器。
 * 依次尝试读取：
 *   1. 仓库根目录下的 .env
 *   2. 状态目录（WEIXIN_CLAUDE_BOT_HOME 或 ~/.weixin-claude-bot）下的 .env
 * 已在 process.env 中显式设置的变量不会被覆盖。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

let loaded = false;

export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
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

export function loadEnvFile(
  filePath: string,
  target: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    const parsed = parseEnvContent(fs.readFileSync(filePath, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (target[key] === undefined) {
        target[key] = value;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function loadDotEnvOnce(target: NodeJS.ProcessEnv = process.env): void {
  if (loaded && target === process.env) return;
  if (target === process.env) loaded = true;

  // 先读仓库根目录 .env（允许在里面指定 WEIXIN_CLAUDE_BOT_HOME）
  loadEnvFile(path.join(REPO_ROOT, ".env"), target);

  // 再读状态目录 .env（补充未设置的项，不覆盖前面已设值）
  const stateDir =
    target.WEIXIN_CLAUDE_BOT_HOME || path.join(os.homedir(), ".weixin-claude-bot");
  loadEnvFile(path.join(stateDir, ".env"), target);
}
