#!/usr/bin/env node
/**
 * 微信 Bot 定时巡检与自动重启守护脚本（覆盖主账号 + 全部附加账号）。
 *
 * 检查项：
 *   1. Bot 进程是否存活；
 *   2. telemetry/heartbeat.json 心跳是否新鲜；
 *   3. 运行中的账号数量是否与 credentials.json + accounts.json 一致；
 *   4. 主账号（sync-buf.txt）与每一个附加账号（sync-buf-<accountId>.txt）轮询是否新鲜；
 *   5. 结合遥测区分「可重启恢复的断线」与「微信登录过期（session_expired，需人工重新扫码）」，
 *      避免因单个过期账号反复重启拖累其他正常账号。
 *
 * 安全保护：
 *   - 绝不读取、打印或记录 botToken；
 *   - 正在扫码加用户（add-user-flow.json 有效）时跳过重启；
 *   - Bot 刚启动 3 分钟内跳过单账号超时判定；
 *   - 连续重启冷却保护，避免网络彻底断开时无限重启刷屏；
 *   - 后台静默启动新 Bot（windowsHide: true），不弹窗、不抢焦点。
 *
 * 用法：
 *   node scripts/bot-watchdog.mjs                # 正常巡检，发现离线自动重启并验证恢复
 *   node scripts/bot-watchdog.mjs --check-only   # 只巡检并输出结果，不执行重启
 *   node scripts/bot-watchdog.mjs --json         # 同时输出 JSON 诊断结果
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadDotEnvOnce } from "./load-dotenv.mjs";

loadDotEnvOnce();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const BOT_DIR = path.resolve(__dirname, "..");

export const DEFAULT_STATE_DIR =
  process.env.WEIXIN_CLAUDE_BOT_HOME ||
  path.join(os.homedir(), ".weixin-claude-bot");

export const DEFAULT_THRESHOLDS = {
  /** 心跳超过此秒数视为卡死/失联（Bot 每 15 秒写一次心跳） */
  heartbeatMaxAgeSec: 180,
  /** 单账号 sync-buf 超过此秒数未刷新视为离线（长轮询 35 秒一轮，5 分钟约连续 8 轮失败） */
  accountPollMaxAgeSec: 300,
  /** Bot 刚启动时的预热宽限期（秒），避免 Docker 预热或首轮轮询期间误判 */
  startupGraceSec: 180,
  /** 进程存活但账号掉线时的自动重启冷却时间（秒） */
  restartCooldownSec: 600,
  /** 进程已完全退出时的重启冷却时间（秒） */
  deadRestartCooldownSec: 180,
  /** 扫码加用户锁最大有效期（秒），与 src/add-user.ts 的 12 分钟保持一致 */
  addFlowLockMaxAgeSec: 720,
  /** 重启后等待心跳和轮询恢复的最长秒数 */
  verifyTimeoutSec: 75,
  /** 单个日志文件最大字节数（超过后轮转一份 .old） */
  maxLogBytes: 5 * 1024 * 1024,
};

/** 与 src/store.ts:87-91 完全一致的游标文件路径规则。 */
export function syncBufPathFor(stateDir, accountId, isPrimary) {
  if (isPrimary) return path.join(stateDir, "sync-buf.txt");
  const safe = String(accountId).replace(/[^A-Za-z0-9.@_-]/g, "_");
  return path.join(stateDir, `sync-buf-${safe}.txt`);
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatLocalTime(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function fileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 读取主账号 + 全部附加账号清单（严格按 src/index.ts loadAccounts 去重规则）。
 * 绝不读取或透传 botToken。
 */
export function loadConfiguredAccounts(stateDir) {
  const profilesRaw = readJsonSafe(path.join(stateDir, "user-profiles.json"));
  const profiles =
    profilesRaw && typeof profilesRaw.users === "object" && profilesRaw.users
      ? profilesRaw.users
      : {};
  const nameOf = (userId) => {
    const p = userId ? profiles[userId] : null;
    return p && typeof p.displayName === "string" ? p.displayName.trim() : "";
  };

  const primary = readJsonSafe(path.join(stateDir, "credentials.json"));
  if (!primary || typeof primary.accountId !== "string" || !primary.accountId.trim()) {
    return { primaryMissing: true, accounts: [] };
  }

  const accounts = [];
  const seen = new Set();

  const add = (item, isPrimary) => {
    if (!item || typeof item.accountId !== "string" || !item.accountId.trim()) return;
    if (seen.has(item.accountId)) return;
    seen.add(item.accountId);
    const userId = typeof item.userId === "string" ? item.userId : "";
    accounts.push({
      accountId: item.accountId,
      userId,
      displayName: nameOf(userId),
      isPrimary,
      label: isPrimary
        ? `主账号(${item.accountId}${nameOf(userId) ? `/${nameOf(userId)}` : ""})`
        : `附加账号(${item.accountId}${nameOf(userId) ? `/${nameOf(userId)}` : ""})`,
    });
  };

  add(primary, true);

  const extras = readJsonSafe(path.join(stateDir, "accounts.json"));
  if (Array.isArray(extras)) {
    for (const item of extras) {
      add(item, false);
    }
  }

  return { primaryMissing: false, accounts };
}

/** 扫描今天和昨天的遥测文件，提取各账号最近的断线/恢复/登录过期及最新 bot_started。 */
export function scanRecentTelemetry(stateDir, now = Date.now()) {
  const telemetryDir = path.join(stateDir, "telemetry");
  const days = [localDateKey(now - 24 * 3600 * 1000), localDateKey(now)];
  let lastBotStartedMs = null;
  const byAccount = new Map();

  const ensure = (accountId) => {
    let rec = byAccount.get(accountId);
    if (!rec) {
      rec = {
        lastLostMs: null,
        lastLostReason: "",
        lastRestoredMs: null,
        lastSessionExpiredMs: null,
        lastSessionExpiredCode: null,
      };
      byAccount.set(accountId, rec);
    }
    return rec;
  };

  for (const day of days) {
    const file = path.join(telemetryDir, `events-${day}.jsonl`);
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const tsMs = typeof ev.ts === "string" ? Date.parse(ev.ts) : NaN;
      if (!Number.isFinite(tsMs)) continue;

      if (ev.type === "bot_started") {
        if (lastBotStartedMs === null || tsMs > lastBotStartedMs) {
          lastBotStartedMs = tsMs;
        }
      } else if (typeof ev.accountId === "string" && ev.accountId) {
        const rec = ensure(ev.accountId);
        if (ev.type === "connection_lost") {
          if (rec.lastLostMs === null || tsMs > rec.lastLostMs) {
            rec.lastLostMs = tsMs;
            rec.lastLostReason = typeof ev.reason === "string" ? ev.reason : "";
          }
        } else if (ev.type === "connection_restored") {
          if (rec.lastRestoredMs === null || tsMs > rec.lastRestoredMs) {
            rec.lastRestoredMs = tsMs;
          }
        } else if (ev.type === "session_expired") {
          if (rec.lastSessionExpiredMs === null || tsMs > rec.lastSessionExpiredMs) {
            rec.lastSessionExpiredMs = tsMs;
            rec.lastSessionExpiredCode = ev.errcode ?? ev.ret ?? null;
          }
        }
      }
    }
  }

  return { lastBotStartedMs, byAccount };
}

/** 默认 PID 存活检测。 */
export function defaultPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

/**
 * 精确查找当前运行中的微信 Bot node 进程（仅匹配 Bot 目录相关的 src/index.ts）。
 * Windows 下使用 PowerShell CIM 核对命令行；非 Windows 返回空数组（退回 heartbeat PID）。
 */
export function defaultFindBotPids(botDir = BOT_DIR) {
  if (process.platform !== "win32") return [];
  const psScript = [
    "$list = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.CommandLine -match 'src[/\\\\]index\\.ts' };",
    "foreach ($p in $list) { \"$($p.ProcessId)\" }",
  ].join(" ");
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", psScript], {
      cwd: botDir,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** 检查是否正处于微信扫码添加新用户流程中（避免重启打断扫码）。 */
export function isAddFlowActive(stateDir, now, pidAliveFn, maxAgeSec) {
  const lock = readJsonSafe(path.join(stateDir, "add-user-flow.json"));
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 0) return false;
  const startedMs = typeof lock.startedAt === "string" ? Date.parse(lock.startedAt) : NaN;
  if (Number.isFinite(startedMs) && now - startedMs > maxAgeSec * 1000) {
    return false;
  }
  return pidAliveFn(lock.pid);
}

/**
 * 综合评估 Bot 进程、心跳、主账号及每个附加账号的在线健康状态。
 * 纯逻辑可注入依赖，便于单元测试。
 */
export function evaluateBotHealth({
  stateDir = DEFAULT_STATE_DIR,
  now = Date.now(),
  pidAliveFn = defaultPidAlive,
  findBotPidsFn = defaultFindBotPids,
  thresholds: userThresholds = {},
} = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...userThresholds };
  const { primaryMissing, accounts } = loadConfiguredAccounts(stateDir);

  const hasExternalChannel =
    Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() && !/^(?:replace_with|your[_-]|xxx+)/i.test(process.env.TELEGRAM_BOT_TOKEN.trim())) ||
    Boolean(
      process.env.FEISHU_APP_ID?.trim() &&
        process.env.FEISHU_APP_SECRET?.trim() &&
        !/^(?:replace_with|your[_-]|xxx+)/i.test(process.env.FEISHU_APP_ID.trim()),
    );

  if (primaryMissing && !hasExternalChannel) {
    return {
      checkedAt: new Date(now).toISOString(),
      healthy: false,
      action: "skip_no_credentials",
      shouldRestart: false,
      reasons: ["未找到主账号登录凭证 credentials.json，无法重启"],
      process: { alive: false, pid: null, matchingPids: [] },
      heartbeat: null,
      accounts: [],
      offlineAccounts: [],
      expiredAccounts: [],
    };
  }

  const heartbeatPath = path.join(stateDir, "telemetry", "heartbeat.json");
  const heartbeat = readJsonSafe(heartbeatPath);
  const beatPid =
    heartbeat && Number.isInteger(Number(heartbeat.pid)) && Number(heartbeat.pid) > 0
      ? Number(heartbeat.pid)
      : null;
  const beatTsMs = heartbeat && typeof heartbeat.ts === "string" ? Date.parse(heartbeat.ts) : NaN;
  const beatAgeSec = Number.isFinite(beatTsMs) ? Math.round((now - beatTsMs) / 1000) : null;
  const uptimeSec =
    heartbeat && Number.isFinite(Number(heartbeat.uptimeSec)) ? Number(heartbeat.uptimeSec) : null;

  const matchingPids = findBotPidsFn();
  const beatPidAlive = beatPid !== null && pidAliveFn(beatPid);
  // 若有系统进程列表，核对 beatPid 是否确实是 Bot node 进程（防 PID 复用）
  const processAlive =
    matchingPids.length > 0
      ? beatPid !== null
        ? matchingPids.includes(beatPid)
        : true
      : beatPidAlive;

  const reasons = [];
  let processDead = false;

  if (!processAlive) {
    processDead = true;
    reasons.push(
      beatPid
        ? `Bot 进程已退出（心跳 PID ${beatPid} 不存在）`
        : "未检测到运行中的微信 Bot 进程",
    );
  }
  if (!heartbeat) {
    reasons.push("心跳文件 telemetry/heartbeat.json 缺失或损坏");
  } else if (beatAgeSec === null || beatAgeSec < -60 || beatAgeSec > t.heartbeatMaxAgeSec) {
    reasons.push(`心跳已超时（${beatAgeSec ?? "未知"} 秒未更新，阈值 ${t.heartbeatMaxAgeSec} 秒）`);
  }

  const loadedAccounts =
    heartbeat && Number.isInteger(Number(heartbeat.accounts)) ? Number(heartbeat.accounts) : null;
  if (heartbeat && loadedAccounts !== null && loadedAccounts !== accounts.length) {
    reasons.push(
      `运行中账号数（${loadedAccounts}）与当前配置账号数（${accounts.length}）不一致`,
    );
  }

  const telemetry = scanRecentTelemetry(stateDir, now);
  const effectiveBotStartMs =
    uptimeSec !== null && Number.isFinite(beatTsMs)
      ? beatTsMs - uptimeSec * 1000
      : telemetry.lastBotStartedMs;

  const inStartupGrace =
    processAlive &&
    reasons.length === 0 &&
    uptimeSec !== null &&
    uptimeSec >= 0 &&
    uptimeSec < t.startupGraceSec;

  const accountStatuses = [];
  const offlineAccounts = [];
  const expiredAccounts = [];

  for (const acc of accounts) {
    const syncPath = syncBufPathFor(stateDir, acc.accountId, acc.isPrimary);
    const mtimeMs = fileMtimeMs(syncPath);
    const rawSyncAgeSec = mtimeMs !== null ? Math.round((now - mtimeMs) / 1000) : null;
    const syncAgeSec =
      rawSyncAgeSec !== null && rawSyncAgeSec < 0 && rawSyncAgeSec >= -60 ? 0 : rawSyncAgeSec;
    const ev = telemetry.byAccount.get(acc.accountId);

    // 判断是否为「本次运行期间登录过期（errcode -14）」
    const expiredAfterStart =
      ev?.lastSessionExpiredMs !== null &&
      ev?.lastSessionExpiredMs !== undefined &&
      (effectiveBotStartMs === null || ev.lastSessionExpiredMs >= effectiveBotStartMs - 60_000) &&
      (mtimeMs === null || ev.lastSessionExpiredMs > mtimeMs);

    let status = "online";
    let detail = syncAgeSec !== null ? `轮询正常（${syncAgeSec}s 前）` : "轮询游标缺失";

    if (processDead) {
      status = "offline";
      detail = "Bot 主进程未运行";
    } else if (inStartupGrace) {
      status = "starting";
      detail = `启动预热中（已运行 ${uptimeSec}s）`;
    } else if (expiredAfterStart) {
      status = "session_expired";
      detail = `微信登录已过期（errcode=${ev.lastSessionExpiredCode ?? -14}），需管理员重新扫码，重启无法修复`;
    } else if (mtimeMs === null) {
      status = "offline";
      detail = `轮询游标文件缺失（${path.basename(syncPath)}）`;
    } else if (
      effectiveBotStartMs !== null &&
      now - effectiveBotStartMs >= t.startupGraceSec * 1000 &&
      mtimeMs < effectiveBotStartMs - 5000
    ) {
      status = "offline";
      detail = `自本次启动以来未完成任何轮询（上次游标更新于 ${syncAgeSec}s 前）`;
    } else if (syncAgeSec !== null && syncAgeSec > t.accountPollMaxAgeSec) {
      status = "offline";
      detail = `已超过 ${syncAgeSec} 秒无轮询刷新（阈值 ${t.accountPollMaxAgeSec} 秒）`;
    } else if (
      ev?.lastLostMs !== null &&
      ev?.lastLostMs !== undefined &&
      (ev.lastRestoredMs === null || ev.lastLostMs > ev.lastRestoredMs) &&
      (mtimeMs === null || ev.lastLostMs > mtimeMs) &&
      now - ev.lastLostMs > t.accountPollMaxAgeSec * 1000
    ) {
      const lostSec = Math.round((now - ev.lastLostMs) / 1000);
      status = "offline";
      detail = `已持续断线 ${lostSec} 秒未恢复（${ev.lastLostReason || "connection_lost"}）`;
    }

    const row = {
      accountId: acc.accountId,
      userId: acc.userId,
      displayName: acc.displayName,
      isPrimary: acc.isPrimary,
      label: acc.label,
      status,
      syncAgeSec,
      detail,
    };
    accountStatuses.push(row);
    if (status === "offline") offlineAccounts.push(row);
    if (status === "session_expired") expiredAccounts.push(row);
  }

  if (!processDead && offlineAccounts.length > 0) {
    const names = offlineAccounts.map((a) => `${a.label}[${a.detail}]`).join("；");
    reasons.push(`存在 ${offlineAccounts.length} 个离线账号：${names}`);
  }

  // 正在扫码添加新用户时，不打断流程
  if (reasons.length > 0 && isAddFlowActive(stateDir, now, pidAliveFn, t.addFlowLockMaxAgeSec)) {
    return {
      checkedAt: new Date(now).toISOString(),
      healthy: false,
      action: "skip_add_flow_active",
      shouldRestart: false,
      reasons,
      process: { alive: processAlive, pid: beatPid, matchingPids },
      heartbeat,
      accounts: accountStatuses,
      offlineAccounts,
      expiredAccounts,
    };
  }

  if (inStartupGrace) {
    return {
      checkedAt: new Date(now).toISOString(),
      healthy: true,
      action: "starting",
      shouldRestart: false,
      reasons: [],
      process: { alive: processAlive, pid: beatPid, matchingPids },
      heartbeat,
      accounts: accountStatuses,
      offlineAccounts,
      expiredAccounts,
    };
  }

  // 读取上次重启状态以做冷却保护
  const prevStatus = readJsonSafe(path.join(stateDir, "telemetry", "watchdog-status.json"));
  const lastRestartMs =
    prevStatus && typeof prevStatus.lastRestartAt === "string"
      ? Date.parse(prevStatus.lastRestartAt)
      : NaN;
  const sinceRestartSec = Number.isFinite(lastRestartMs)
    ? Math.round((now - lastRestartMs) / 1000)
    : null;

  if (reasons.length > 0) {
    const minCooldown = processDead ? t.deadRestartCooldownSec : t.restartCooldownSec;
    if (sinceRestartSec !== null && sinceRestartSec >= 0 && sinceRestartSec < minCooldown) {
      return {
        checkedAt: new Date(now).toISOString(),
        healthy: false,
        action: "cooldown_skip",
        shouldRestart: false,
        cooldownRemainingSec: minCooldown - sinceRestartSec,
        reasons,
        process: { alive: processAlive, pid: beatPid, matchingPids },
        heartbeat,
        accounts: accountStatuses,
        offlineAccounts,
        expiredAccounts,
      };
    }

    return {
      checkedAt: new Date(now).toISOString(),
      healthy: false,
      action: "restart",
      shouldRestart: true,
      reasons,
      process: { alive: processAlive, pid: beatPid, matchingPids },
      heartbeat,
      accounts: accountStatuses,
      offlineAccounts,
      expiredAccounts,
    };
  }

  if (expiredAccounts.length > 0) {
    return {
      checkedAt: new Date(now).toISOString(),
      healthy: false,
      action: "alert_session_expired",
      shouldRestart: false,
      reasons: expiredAccounts.map((a) => `${a.label}: ${a.detail}`),
      process: { alive: processAlive, pid: beatPid, matchingPids },
      heartbeat,
      accounts: accountStatuses,
      offlineAccounts,
      expiredAccounts,
    };
  }

  return {
    checkedAt: new Date(now).toISOString(),
    healthy: true,
    action: "healthy",
    shouldRestart: false,
    reasons: [],
    process: { alive: processAlive, pid: beatPid, matchingPids },
    heartbeat,
    accounts: accountStatuses,
    offlineAccounts,
    expiredAccounts,
  };
}

function rotateLogIfNeeded(logPath, maxBytes) {
  try {
    const st = fs.statSync(logPath);
    if (st.size > maxBytes) {
      const oldPath = `${logPath}.old`;
      try {
        fs.rmSync(oldPath, { force: true });
      } catch {
        /* ignore */
      }
      fs.renameSync(logPath, oldPath);
    }
  } catch {
    /* file not exists */
  }
}

function appendLog(stateDir, message, maxBytes = DEFAULT_THRESHOLDS.maxLogBytes) {
  const logDir = path.join(stateDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, "watchdog.log");
  rotateLogIfNeeded(logPath, maxBytes);
  fs.appendFileSync(logPath, `${formatLocalTime()} ${message}\n`, "utf8");
}

function writeStatusAtomic(stateDir, data) {
  const telemetryDir = path.join(stateDir, "telemetry");
  fs.mkdirSync(telemetryDir, { recursive: true });
  const target = path.join(telemetryDir, "watchdog-status.json");
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, target);
  } catch {
    fs.writeFileSync(target, JSON.stringify(data, null, 2) + "\n", "utf8");
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDockerReady() {
  try {
    const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      timeout: 8_000,
      windowsHide: true,
    });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/** 沙箱模式启用时，确保 Docker Desktop 引擎已就绪（静默最小化拉起，最多等 90 秒）。 */
async function ensureDockerIfNeeded(stateDir, log) {
  const cfg = readJsonSafe(path.join(stateDir, "config.json"));
  if (cfg && cfg.sandboxMode === false) return true;
  if (isDockerReady()) return true;

  log("Docker 引擎未就绪，尝试后台启动 Docker Desktop...");
  const dockerDesktop = "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe";
  if (process.platform === "win32" && fs.existsSync(dockerDesktop)) {
    try {
      const child = spawn(dockerDesktop, [], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
    } catch (err) {
      log(`拉起 Docker Desktop 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await sleep(5_000);
    if (isDockerReady()) {
      log("Docker 引擎已就绪。");
      return true;
    }
  }
  log("警告：等待 Docker 90 秒仍未就绪，继续尝试重启 Bot。");
  return false;
}

/** 停止旧 Bot 进程：严格通过 scripts/stop-bot.mjs 按心跳 PID 精确停止，避免误杀其他项目。 */
async function stopExistingBot(botDir, stateDir, log) {
  const stopScript = path.join(botDir, "scripts", "stop-bot.mjs");
  const beatBefore = readJsonSafe(path.join(stateDir, "telemetry", "heartbeat.json"));
  const oldPid =
    beatBefore && Number.isInteger(Number(beatBefore.pid)) && Number(beatBefore.pid) > 0
      ? Number(beatBefore.pid)
      : null;

  if (fs.existsSync(stopScript)) {
    try {
      const out = execFileSync(process.execPath, [stopScript], {
        cwd: botDir,
        encoding: "utf8",
        timeout: 25_000,
        windowsHide: true,
      });
      log(`stop-bot.mjs 返回: ${out.trim()}`);
    } catch (err) {
      log(`stop-bot.mjs 执行异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 等心跳记录的旧 PID 彻底退出
  if (oldPid) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (!defaultPidAlive(oldPid)) break;
      await sleep(500);
    }
  }
}

/** 静默后台拉起微信 Bot（无黑框、不抢焦点，并清除 CLAUDE_* / ORCA_* 继承变量）。 */
function spawnBotHidden(botDir, stateDir) {
  const logDir = path.join(stateDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const botLogPath = path.join(logDir, "watchdog-bot.log");
  rotateLogIfNeeded(botLogPath, DEFAULT_THRESHOLDS.maxLogBytes);

  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      /^CLAUDECODE$/i.test(k) ||
      (/^CLAUDE_/i.test(k) && !/^CLAUDE_CODE_PATH$/i.test(k)) ||
      /^ORCA_/i.test(k)
    ) {
      continue;
    }
    cleanEnv[k] = v;
  }
  const defaultGrokHome = path.join(os.homedir(), ".grok");
  if (!cleanEnv.GROK_HOME && fs.existsSync(defaultGrokHome)) {
    cleanEnv.GROK_HOME = defaultGrokHome;
  }

  const outFd = fs.openSync(botLogPath, "a");
  try {
    fs.writeSync(outFd, `\n=== [watchdog] 启动微信 Bot @ ${formatLocalTime()} ===\n`);
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: botDir,
      env: cleanEnv,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
    });
    child.unref();
    return child.pid ?? null;
  } finally {
    fs.closeSync(outFd);
  }
}

/** 等待新 Bot 写出心跳并完成首轮轮询。 */
async function waitForBotRecovery(stateDir, expectedAccounts, restartStartedAt, timeoutSec) {
  const heartbeatPath = path.join(stateDir, "telemetry", "heartbeat.json");
  const deadline = Date.now() + timeoutSec * 1000;
  let lastBeat = null;

  while (Date.now() < deadline) {
    await sleep(2_000);
    const beat = readJsonSafe(heartbeatPath);
    if (!beat || !Number.isInteger(Number(beat.pid))) continue;
    const beatTs = typeof beat.ts === "string" ? Date.parse(beat.ts) : NaN;
    if (!Number.isFinite(beatTs) || beatTs < restartStartedAt - 1000) continue;
    lastBeat = beat;

    const pollTs = typeof beat.lastPollAt === "string" ? Date.parse(beat.lastPollAt) : NaN;
    const accountsMatch = Number(beat.accounts) === expectedAccounts;
    const pidOk = defaultPidAlive(beat.pid);

    if (pidOk && accountsMatch && Number.isFinite(pollTs) && pollTs >= restartStartedAt - 1000) {
      return { ok: true, heartbeat: beat };
    }
  }

  const pidOk = lastBeat && defaultPidAlive(lastBeat.pid);
  return {
    ok: Boolean(pidOk && lastBeat && Number(lastBeat.accounts) === expectedAccounts),
    heartbeat: lastBeat,
  };
}

/** 主执行流程：巡检 → 如需重启则自动静默重启并验证 → 记录日志与状态快照。 */
export async function runWatchdog({
  stateDir = DEFAULT_STATE_DIR,
  botDir = BOT_DIR,
  checkOnly = false,
  thresholds = {},
} = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const log = (msg) => appendLog(stateDir, msg, t.maxLogBytes);

  const prevStatus = readJsonSafe(path.join(stateDir, "telemetry", "watchdog-status.json")) || {};
  const result = evaluateBotHealth({ stateDir, thresholds: t });

  const onlineCount = result.accounts.filter((a) => a.status === "online").length;
  const totalCount = result.accounts.length;

  const statusRecord = {
    checkedAt: result.checkedAt,
    healthy: result.healthy,
    action: result.action,
    botPid: result.process.pid,
    botAlive: result.process.alive,
    totalAccounts: totalCount,
    onlineAccounts: onlineCount,
    offlineAccounts: result.offlineAccounts.map((a) => ({
      accountId: a.accountId,
      displayName: a.displayName,
      isPrimary: a.isPrimary,
      detail: a.detail,
    })),
    expiredAccounts: result.expiredAccounts.map((a) => ({
      accountId: a.accountId,
      displayName: a.displayName,
      isPrimary: a.isPrimary,
      detail: a.detail,
    })),
    accounts: result.accounts,
    reasons: result.reasons,
    lastRestartAt: prevStatus.lastRestartAt || null,
    lastRestartResult: prevStatus.lastRestartResult || null,
    lastRestartReason: prevStatus.lastRestartReason || null,
  };

  if (!result.shouldRestart || checkOnly) {
    if (result.action === "healthy") {
      log(`OK 全部在线（${onlineCount}/${totalCount} 账号，PID ${result.process.pid}）`);
    } else if (result.action === "starting") {
      log(`INFO Bot 刚启动预热中（PID ${result.process.pid}），跳过本次判定`);
    } else {
      log(
        `${checkOnly ? "CHECK-ONLY" : "INFO"} action=${result.action} reasons=${result.reasons.join(" | ")}`,
      );
    }
    writeStatusAtomic(stateDir, statusRecord);
    return { ...result, restarted: false, statusRecord };
  }

  // 需要自动重启
  const restartStartedAt = Date.now();
  const reasonSummary = result.reasons.join(" | ");
  log(`WARN 检测到离线，准备自动重启：${reasonSummary}`);

  // 先落盘 lastRestartAt，防止并发或异常时短时间重复触发
  statusRecord.lastRestartAt = new Date(restartStartedAt).toISOString();
  statusRecord.lastRestartReason = reasonSummary;
  statusRecord.lastRestartResult = "in_progress";
  writeStatusAtomic(stateDir, statusRecord);

  await ensureDockerIfNeeded(stateDir, log);
  await stopExistingBot(botDir, stateDir, log);
  const spawnedPid = spawnBotHidden(botDir, stateDir);
  log(`已后台拉起新 Bot（spawn PID=${spawnedPid}），等待心跳与首轮轮询确认...`);

  const verify = await waitForBotRecovery(
    stateDir,
    totalCount,
    restartStartedAt,
    t.verifyTimeoutSec,
  );

  if (verify.ok) {
    const newPid = verify.heartbeat?.pid ?? spawnedPid;
    log(
      `RECOVERED 自动重启成功！新 PID=${newPid}，已加载 ${verify.heartbeat?.accounts}/${totalCount} 个账号，lastPollAt=${verify.heartbeat?.lastPollAt || "待首轮"}`,
    );
    statusRecord.healthy = true;
    statusRecord.action = "restarted_ok";
    statusRecord.botPid = newPid;
    statusRecord.botAlive = true;
    statusRecord.lastRestartResult = "ok";
  } else {
    log(
      `ERROR 自动重启后 ${t.verifyTimeoutSec} 秒内未完全恢复（可能本机断网或代理异常），心跳=${JSON.stringify(verify.heartbeat)}`,
    );
    statusRecord.healthy = false;
    statusRecord.action = "restart_failed";
    statusRecord.botPid = verify.heartbeat?.pid ?? spawnedPid;
    statusRecord.botAlive = Boolean(verify.heartbeat?.pid && defaultPidAlive(verify.heartbeat.pid));
    statusRecord.lastRestartResult = "failed";
  }

  statusRecord.checkedAt = new Date().toISOString();
  writeStatusAtomic(stateDir, statusRecord);
  return { ...result, restarted: true, verify, statusRecord };
}

// CLI 入口
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check-only");
  const asJson = args.has("--json");

  runWatchdog({ checkOnly })
    .then((res) => {
      if (asJson) {
        console.log(JSON.stringify(res.statusRecord, null, 2));
      } else {
        const s = res.statusRecord;
        console.log(
          `[${s.checkedAt}] action=${s.action} healthy=${s.healthy} accounts=${s.onlineAccounts}/${s.totalAccounts} pid=${s.botPid ?? "none"}`,
        );
        if (s.reasons?.length) {
          console.log(`reasons: ${s.reasons.join(" | ")}`);
        }
      }
      if (res.restarted && !res.verify?.ok) {
        process.exitCode = 2;
      }
    })
    .catch((err) => {
      try {
        appendLog(
          DEFAULT_STATE_DIR,
          `FATAL 巡检脚本异常: ${err instanceof Error ? err.stack || err.message : String(err)}`,
        );
      } catch {
        /* ignore */
      }
      console.error(err);
      process.exitCode = 1;
    });
}
