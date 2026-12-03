/**
 * 系统健康检查：Bot 心跳、PID、Docker、模型余额、磁盘、事件账本大小。
 *
 * 余额检查复用沙箱的 quota.mjs（不重复实现），但只把余额和错误信息
 * 返回给后台；沙箱配置里的 authToken 等密钥绝不进入响应。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CONFIG_PATH,
  HEARTBEAT_PATH,
  SANDBOX_DIR,
  STATE_DIR,
  TELEMETRY_DIR,
} from "./paths.mjs";

let dockerCache = { at: 0, key: "", value: null };
let balanceCache = { at: 0, key: "", value: null };
let quotaModuleCache = { path: "", mod: null };

const HEARTBEAT_MAX_AGE_SEC = 45;
const DOCKER_CACHE_MS = 10_000;
const BALANCE_CACHE_MS = 60_000;

/** 读心跳文件；损坏返回 null。 */
export function readHeartbeat(file = HEARTBEAT_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** PID 是否存活；EPERM 说明进程存在但无权限查询，按存活处理。 */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function configMtime(file = CONFIG_PATH) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** 事件账本文件数与总大小。 */
export function telemetryInfo(dir = TELEMETRY_DIR) {
  let files = 0;
  let bytes = 0;
  let lastEventFileMtime = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith("events-") || !name.endsWith(".jsonl")) continue;
      try {
        const st = fs.statSync(path.join(dir, name));
        files++;
        bytes += st.size;
        if (st.mtimeMs > lastEventFileMtime) lastEventFileMtime = st.mtimeMs;
      } catch {
        /* 跳过被占用的文件 */
      }
    }
  } catch {
    /* 目录还没建 */
  }
  return { files, bytes, lastEventFileMtime };
}

/** 磁盘剩余空间；statfs 不可用时返回 null。 */
export function diskInfo(dir = STATE_DIR) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return {
      totalBytes: total,
      freeBytes: free,
      usedPct: total ? Math.round(((total - free) / total) * 1000) / 10 : null,
    };
  } catch {
    return null;
  }
}

/** 只读沙箱配置里的非敏感字段（model / minBalance），绝不返回 authToken。 */
function readSandboxSettings(sandboxDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(sandboxDir, "sandbox.config.json"), "utf8"));
    return {
      model: typeof raw.model === "string" ? raw.model : null,
      minBalance: raw.minBalance === undefined ? 1 : Number(raw.minBalance),
    };
  } catch {
    return { model: null, minBalance: 1 };
  }
}

/** Docker 是否可用 + 正在运行的沙箱容器数（缓存 10 秒）。 */
export function dockerStatus({ sandboxDir = SANDBOX_DIR, now = Date.now() } = {}) {
  const key = sandboxDir;
  if (dockerCache.value && dockerCache.key === key && now - dockerCache.at < DOCKER_CACHE_MS) {
    return dockerCache.value;
  }
  let value;
  try {
    const r = spawnSync("docker", ["ps", "-q", "--filter", "name=claude-u-"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    if (r.error || r.status !== 0) {
      value = {
        available: false,
        runningSandboxes: null,
        error: String(r.error?.message || r.stderr || "docker ps 失败").trim().slice(0, 200),
      };
    } else {
      const lines = String(r.stdout || "")
        .split(/\r?\n/)
        .filter((x) => x.trim());
      value = { available: true, runningSandboxes: lines.length, error: null };
    }
  } catch (err) {
    value = {
      available: false,
      runningSandboxes: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  dockerCache = { at: now, key, value };
  return value;
}

async function loadQuotaModule(sandboxDir) {
  const file = path.join(sandboxDir, "quota.mjs");
  if (!fs.existsSync(file)) return null;
  if (quotaModuleCache.path === file && quotaModuleCache.mod) return quotaModuleCache.mod;
  const mod = await import(pathToFileURL(file).href);
  quotaModuleCache = { path: file, mod };
  return mod;
}

/** 模型余额（缓存 60 秒）；查不到不算失败，返回 null 让 UI 显示「—」。 */
export async function balanceStatus({
  sandboxDir = SANDBOX_DIR,
  cacheMs = BALANCE_CACHE_MS,
  now = Date.now(),
} = {}) {
  const key = sandboxDir;
  if (balanceCache.value && balanceCache.key === key && now - balanceCache.at < cacheMs) {
    return balanceCache.value;
  }
  const settings = readSandboxSettings(sandboxDir);
  let value;
  try {
    const mod = await loadQuotaModule(sandboxDir);
    if (!mod || typeof mod.checkBalance !== "function") {
      value = {
        available: false,
        balance: null,
        minBalance: settings.minBalance,
        suspended: null,
        error: "找不到沙箱 quota.mjs",
      };
    } else {
      const r = await mod.checkBalance(settings.minBalance);
      value = {
        available: true,
        balance: typeof r?.balance === "number" ? r.balance : null,
        minBalance: settings.minBalance,
        suspended: r?.ok === false,
        error: r?.error || null,
      };
    }
  } catch (err) {
    value = {
      available: false,
      balance: null,
      minBalance: settings.minBalance,
      suspended: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  balanceCache = { at: now, key, value };
  return value;
}

/** 汇总健康面板全部数据。 */
export async function buildHealth({
  stateDir = STATE_DIR,
  telemetryDir = TELEMETRY_DIR,
  sandboxDir = SANDBOX_DIR,
  heartbeatPath = HEARTBEAT_PATH,
  configPath = CONFIG_PATH,
} = {}) {
  const now = Date.now();
  const heartbeat = readHeartbeat(heartbeatPath);
  const ageSec = heartbeat?.ts ? Math.round((now - Date.parse(heartbeat.ts)) / 1000) : null;
  const pid = heartbeat?.pid === undefined || heartbeat?.pid === null ? null : Number(heartbeat.pid);
  // 心跳没带 pid（例如演示数据）时不因 PID 判死
  const processAlive = pid === null ? true : pidAlive(pid);
  const fresh = ageSec !== null && Number.isFinite(ageSec) && ageSec >= 0 && ageSec <= HEARTBEAT_MAX_AGE_SEC;
  const online = Boolean(heartbeat) && fresh && processAlive;

  return {
    now: new Date(now).toISOString(),
    bot: {
      online,
      heartbeat,
      ageSec,
      pid: pid === null ? null : pid,
      pidAlive: processAlive,
      staleAfterSec: HEARTBEAT_MAX_AGE_SEC,
    },
    docker: dockerStatus({ sandboxDir, now }),
    balance: await balanceStatus({ sandboxDir, now }),
    sandboxModel: readSandboxSettings(sandboxDir).model,
    disk: diskInfo(stateDir),
    telemetry: telemetryInfo(telemetryDir),
    configMtime: configMtime(configPath),
  };
}
