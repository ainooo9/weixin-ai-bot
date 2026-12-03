/**
 * 小型 JSON 文件工具：严格读、容错读、原子写、备份。
 *
 * 后台的 profile / tombstone / accounts / user-map 都由这里落盘，
 * 统一使用“临时文件 + rename”，避免写到一半留下半截 JSON。
 */
import fs from "node:fs";
import path from "node:path";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isDangerousKey(key) {
  return DANGEROUS_KEYS.has(key);
}

export class JsonFileError extends Error {
  constructor(message) {
    super(message);
    this.name = "JsonFileError";
  }
}

function clone(value) {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * 写盘前检查危险 key，避免 __proto__ 污染后续 Object.assign / 展开。
 * 只检查普通对象；数组按下标遍历。
 */
export function assertSafeJson(value, label = "JSON") {
  const seen = new Set();
  const walk = (node, depth) => {
    if (depth > 20) throw new JsonFileError(`${label} 嵌套过深`);
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) throw new JsonFileError(`${label} 存在循环引用`);
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else {
      for (const [key, child] of Object.entries(node)) {
        if (DANGEROUS_KEYS.has(key)) {
          throw new JsonFileError(`${label} 含不允许的字段名：${key}`);
        }
        walk(child, depth + 1);
      }
    }
    seen.delete(node);
  };
  walk(value, 0);
}

/** 严格读取；文件不存在时返回 fallback 的深拷贝，解析失败则抛错。 */
export function readJsonStrict(file, fallback = null) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return clone(fallback);
    throw new JsonFileError(`读取 ${file} 失败：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed;
  } catch (err) {
    throw new JsonFileError(`${file} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 容错读取；任何读取/解析错误都返回 fallback 的深拷贝。 */
export function readJsonTolerant(file, fallback = null) {
  try {
    return readJsonStrict(file, fallback);
  } catch {
    return clone(fallback);
  }
}

/** 原子写：同目录临时文件 + rename；调用前会检查危险 key。 */
export function writeJsonAtomic(file, value, { mode } = {}) {
  assertSafeJson(value, path.basename(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmp, mode);
      } catch {
        /* Windows 上 chmod 只是尽力而为 */
      }
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理临时文件失败不覆盖原始错误 */
    }
    throw err;
  }
  return file;
}

function stampOf(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** 备份文件到指定目录；返回备份路径；源文件不存在返回 null。 */
export function backupFile(file, dir, prefix, now = new Date()) {
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const stamp = stampOf(now);
  let target = path.join(dir, `${prefix}-${stamp}.json`);
  let suffix = 1;
  while (fs.existsSync(target)) {
    target = path.join(dir, `${prefix}-${stamp}-${suffix++}.json`);
  }
  fs.copyFileSync(file, target);
  return target;
}

export function chmod600(file) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上只是尽力而为 */
  }
}
