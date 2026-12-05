/**
 * 添加微信用户（固定流程）。
 *
 * 背景：iLink 的一个机器人只绑定一个扫码微信号，所以每加一个微信
 * 都必须让那个微信自己扫一次登录码、拿一个自己的机器人账号。这个脚本负责：
 *   1. 生成登录二维码（PNG，自动打开）
 *   2. 等要添加的那个微信扫码确认
 *   3. 把新账号写入 accounts.json（不动 credentials.json）
 *   4. 默认按「隔离」处理：新微信号有自己的容器、目录、记忆和额度；
 *      加自己的第二个号时才用 --share，和主账号共用同一个 Claude
 *   5. 扫码成功后询问备注名，写入 user-profiles.json（--remark 可直接指定）；
 *      从微信里发起时用 --notify 记下待备注，重启后由机器人继续问
 *   6. 自动重启机器人，让新账号立即生效（--no-restart 可跳过）
 *      --quiet 用于微信里发起：不打开电脑图片；二维码明文在任何模式都不打印
 *      --keep-terminal 用于微信里发起：重启时保留旧终端，避免把扫码子进程一起关掉
 *
 * 回退：删掉（或改名）accounts.json，机器人就回到单账号模式。
 */
import fs from "node:fs";
import path from "node:path";
import { exec, execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import QRCode from "qrcode";
import { ILinkClient } from "weixin-ilink";
import {
  ADD_FLOW_LOCK_PATH,
  clearAddFlowLock,
  isSafeWechatId,
  writePendingRemark,
} from "./add-user.js";
import {
  STATE_DIR,
  getContextToken,
  loadContextTokens,
  loadCredentials,
  loadExtraAccounts,
  saveExtraAccount,
  type Credentials,
} from "./store.js";

const DEADLINE_MS = 8 * 60 * 1000;
const PNG_PATH = path.join(STATE_DIR, "add-account-qr.png");
const RESULT_PATH = path.join(STATE_DIR, "add-account-result.json");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEARTBEAT_PATH = path.join(STATE_DIR, "telemetry", "heartbeat.json");
const START_BAT = path.join(REPO_ROOT, "启动机器人.bat");
const STOP_SCRIPT = path.join(REPO_ROOT, "scripts", "stop-bot.mjs");
const ORCA_CLI = path.join(
  process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Local"),
  "Programs",
  "orca",
  "resources",
  "bin",
  "orca.exe",
);

// 扫码结束后不再保留二维码；流程锁也只清自己这一份。
// 被 taskkill /F 强制结束时不会走这里，由父进程负责清理。
process.once("exit", () => {
  try {
    fs.rmSync(PNG_PATH, { force: true });
  } catch {
    /* 删不掉不影响退出 */
  }
  try {
    clearAddFlowLock(ADD_FLOW_LOCK_PATH, process.pid);
  } catch {
    /* 删不掉不影响退出 */
  }
});

type QrStatus = {
  status: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
};

function baseOf(creds: Credentials): string {
  return creds.baseUrl.replace(/\/+$/, "");
}

async function fetchQr(baseUrl: string): Promise<{ qrcode: string; qrcode_img_content: string }> {
  const res = await fetch(`${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    signal: AbortSignal.timeout(35_000),
  });
  if (!res.ok) throw new Error(`取二维码失败: HTTP ${res.status}`);
  return (await res.json()) as { qrcode: string; qrcode_img_content: string };
}

async function pollStatus(baseUrl: string, qrcode: string): Promise<QrStatus> {
  const res = await fetch(
    `${baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    {
      headers: { "iLink-App-ClientVersion": "1" },
      signal: AbortSignal.timeout(35_000),
    },
  );
  if (!res.ok) throw new Error(`查询扫码状态失败: HTTP ${res.status}`);
  return (await res.json()) as QrStatus;
}

function openPng(): void {
  try {
    exec(`cmd /c start "" "${PNG_PATH}"`);
  } catch {
    /* 打不开就让用户手动双击 */
  }
}

/** 扫码后提醒：控制台响铃 + Windows 通知，避免一直盯着屏幕。 */
function notifyScanned(): void {
  process.stdout.write("\x07");
  if (process.platform !== "win32") return;
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
[console]::beep(900, 250)
[console]::beep(1200, 250)
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">微信 Bot</text><text id="2">有人扫码了，请在手机上确认登录</text></binding></visual></toast>')
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)
} catch {
  # 通知失败时上面的响铃仍然生效
}
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    exec(`powershell -NoProfile -WindowStyle Hidden -EncodedCommand ${encoded}`);
  } catch {
    /* 通知失败不影响扫码流程 */
  }
}

function writeResult(data: unknown): void {
  try {
    fs.writeFileSync(RESULT_PATH, JSON.stringify(data, null, 2));
  } catch {
    /* 写不了结果不影响主流程 */
  }
}

const REMARK_PROMPT_TIMEOUT_MS = 2 * 60 * 1000;

/** 扫码成功后问一句备注名；不是交互终端就跳过，避免自动化流程卡住。 */
function askRemark(): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve("");

  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      rl.close();
      resolve(value.trim());
    };

    timer = setTimeout(() => {
      console.log("\n等待备注超时，先跳过；之后可以在后台补备注。");
      finish("");
    }, REMARK_PROMPT_TIMEOUT_MS);

    rl.question(
      "\n给这个新用户起个备注名（例如：姓名-用途，直接回车跳过）：",
      (answer) => finish(answer),
    );
  });
}

/** 复用后台的备注写入逻辑：校验、审计、备份都一致。 */
async function saveRemark(userId: string, displayName: string): Promise<boolean> {
  try {
    const mod = await import(
      pathToFileURL(path.join(REPO_ROOT, "admin", "lib", "profiles.mjs")).href
    );
    await mod.updateUserProfile(userId, { displayName }, { actor: "local-admin" });
    return true;
  } catch (err) {
    console.error(
      "备注保存失败，请到后台补：",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

type Heartbeat = { ts?: string; pid?: number; accounts?: number; lastPollAt?: string | null };

function readHeartbeat(): Heartbeat | null {
  try {
    return JSON.parse(fs.readFileSync(HEARTBEAT_PATH, "utf8")) as Heartbeat;
  } catch {
    return null;
  }
}

/** 停掉正在运行的机器人。只按心跳里的 PID 精确停止，不再按宽泛命令行杀进程。 */
function stopBot(): number {
  if (!fs.existsSync(STOP_SCRIPT)) {
    throw new Error(`找不到停止脚本: ${STOP_SCRIPT}`);
  }
  try {
    const out = execFileSync(process.execPath, [STOP_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
    });
    return Number(out.trim()) || 0;
  } catch (err) {
    console.error("停止旧机器人失败:", err instanceof Error ? err.message : err);
    throw err;
  }
}

type OrcaTerminal = { handle?: string; title?: string; connected?: boolean };
type OrcaWorktree = { id?: string; path?: string; displayName?: string; isArchived?: boolean };

function listOrcaTerminals(): OrcaTerminal[] {
  if (process.platform !== "win32" || !fs.existsSync(ORCA_CLI)) return [];
  try {
    const out = execFileSync(ORCA_CLI, ["terminal", "list", "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out) as {
      ok?: boolean;
      result?: { terminals?: OrcaTerminal[] };
    };
    return parsed.ok ? parsed.result?.terminals ?? [] : [];
  } catch {
    return [];
  }
}

/**
 * 选一个 Orca worktree 来开机器人终端。
 * 机器人目录本身不在 Orca 管理的 worktree 里，所以 `--worktree active`
 * 会报 selector_not_found；这里改用 worktree 列表里的实际路径。
 */
function pickOrcaWorktree(): string | null {
  if (process.platform !== "win32" || !fs.existsSync(ORCA_CLI)) return null;
  try {
    const out = execFileSync(ORCA_CLI, ["worktree", "list", "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out) as {
      ok?: boolean;
      result?: { worktrees?: OrcaWorktree[] };
    };
    const list = (parsed.result?.worktrees ?? []).filter(
      (w) => !w.isArchived && typeof w.path === "string" && w.path.length > 0,
    );
    const own = list.find((w) =>
      REPO_ROOT.toLowerCase().startsWith(`${w.path}`.toLowerCase()),
    );
    const chosen = own ?? list[0];
    // path: 选择器在同一路径有多个 workspace（主 workspace + temp）时会歧义，
    // 用 list 返回的完整 id 精确指定。
    return chosen?.id
      ? `id:${chosen.id}`
      : chosen?.path
        ? `path:${chosen.path}`
        : null;
  } catch {
    return null;
  }
}

function closeOrcaBotTerminals(): void {
  for (const term of listOrcaTerminals()) {
    if (!term.handle || !term.title || !/微信 Bot|启动机器人\.bat/.test(term.title)) continue;
    try {
      execFileSync(ORCA_CLI, ["terminal", "close", "--terminal", term.handle, "--tab", "--json"], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // 旧标签关不掉时保留，不影响新终端启动
    }
  }
}

/** 在 Orca 里新建机器人终端；Orca 不可用时返回 false，交给原来的 Start-Process。 */
function startBotInOrca(): boolean {
  if (process.platform !== "win32" || !fs.existsSync(ORCA_CLI)) return false;
  const worktree = pickOrcaWorktree() ?? "active";
  try {
    const out = execFileSync(
      ORCA_CLI,
      [
        "terminal",
        "create",
        "--worktree",
        worktree,
        "--shell",
        "cmd.exe",
        "--title",
        "微信 Bot",
        "--command",
        `cd /d "${REPO_ROOT}" && call "${START_BAT}"`,
        "--focus",
        "--json",
      ],
      { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const parsed = JSON.parse(out) as { ok?: boolean };
    return parsed.ok === true;
  } catch {
    return false;
  }
}

function startBot(closeOldTerminals = true): void {
  if (process.platform !== "win32") {
    const logDir = path.join(STATE_DIR, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, "bot.log");
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if ((k.startsWith("CLAUDE_") && k !== "CLAUDE_CODE_PATH") || k.startsWith("ORCA_")) continue;
      env[k] = v;
    }
    const fd = fs.openSync(logPath, "a");
    try {
      const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: REPO_ROOT,
        env,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      child.unref();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    console.log(`  已在后台重新启动机器人（日志：${logPath}）。`);
    return;
  }

  if (!fs.existsSync(START_BAT)) throw new Error(`找不到启动脚本: ${START_BAT}`);
  if (closeOldTerminals) closeOrcaBotTerminals();
  if (startBotInOrca()) return;
  if (fs.existsSync(ORCA_CLI)) {
    console.warn("  ⚠️ 未能在 Orca 中打开终端，改用普通窗口启动。");
  }
  const quoted = START_BAT.replace(/'/g, "''");
  execFileSync(
    "powershell",
    ["-NoProfile", "-Command", `Start-Process -FilePath '${quoted}'`],
    { cwd: REPO_ROOT },
  );
}

/** 等新进程写出带 lastPollAt 的心跳，确认它真的在收消息。 */
async function waitForBot(
  previousPid: number | undefined,
  restartStartedAt: number,
): Promise<Heartbeat | null> {
  // 第一轮 getupdates 是 35 秒长轮询，留足 60 秒。
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const beat = readHeartbeat();
    if (!beat?.pid || !beat.lastPollAt) continue;
    // Windows 可能复用旧 PID；心跳时间在本次重启之后也算新进程。
    const beatTs = typeof beat.ts === "string" ? Date.parse(beat.ts) : NaN;
    if (
      beat.pid !== previousPid ||
      (Number.isFinite(beatTs) && beatTs >= restartStartedAt - 1000)
    ) {
      return beat;
    }
  }
  return null;
}

/** 扫码成功后自动重启，用户不用再手动停/起。
 *  keepTerminal=true 时保留旧 Orca 终端：微信里发起的扫码进程是 Bot 的子进程，
 *  直接关旧终端可能把它一起杀掉，导致新 Bot 根本没机会启动。 */
async function restartBot(keepTerminal = false): Promise<boolean> {
  console.log("\n正在重启机器人，让新账号生效...");
  const before = readHeartbeat();
  const restartStartedAt = Date.now();
  const killed = stopBot();
  console.log(`  已停止 ${killed} 个旧进程${killed === 0 ? "（机器人本来没在运行）" : ""}`);
  await new Promise((resolve) => setTimeout(resolve, 800));

  try {
    if (keepTerminal) {
      console.log("  保留旧终端（避免关掉正在扫码的子进程），稍后可在 Orca 里手动关闭。");
    }
    startBot(!keepTerminal);
  } catch (err) {
    console.error(`  ⚠️ 启动失败: ${err instanceof Error ? err.message : err}`);
    return false;
  }

  const beat = await waitForBot(before?.pid, restartStartedAt);
  if (!beat) {
    console.error("  ⚠️ 等了 60 秒没看到机器人心跳，请手动双击 启动机器人.bat 查看报错。");
    return false;
  }
  console.log(`✅ 机器人已重启并开始收消息（PID ${beat.pid}，当前账号数 ${beat.accounts ?? "?"}）`);
  return true;
}

class ConfigSafetyError extends Error {
  constructor(
    public readonly code: "config-unsafe" | "config-unreadable",
    message: string,
  ) {
    super(message);
    this.name = "ConfigSafetyError";
  }
}

function readConfigForAdd(): Record<string, unknown> {
  const configPath = path.join(STATE_DIR, "config.json");
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigSafetyError(
        "config-unreadable",
        "找不到 config.json，已停止添加；请先确认机器人配置已经生成。",
      );
    }
    throw new ConfigSafetyError(
      "config-unreadable",
      `读取 config.json 失败，已停止添加，避免覆盖原有权限配置：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigSafetyError(
      "config-unreadable",
      `config.json 不是合法 JSON，已停止添加，避免覆盖原有权限配置：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 不是 JSON 对象，已停止添加。",
    );
  }
  const config = parsed as Record<string, unknown>;
  if (config.trustedUsers !== undefined && !Array.isArray(config.trustedUsers)) {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 的 trustedUsers 格式不对，已停止添加。",
    );
  }
  if (config.allowedUsers !== undefined && !Array.isArray(config.allowedUsers)) {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 的 allowedUsers 格式不对，已停止添加。",
    );
  }
  if (
    config.identityAliases !== undefined &&
    (!config.identityAliases ||
      typeof config.identityAliases !== "object" ||
      Array.isArray(config.identityAliases))
  ) {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 的 identityAliases 格式不对，已停止添加。",
    );
  }
  if (
    config.userPolicies !== undefined &&
    (!config.userPolicies ||
      typeof config.userPolicies !== "object" ||
      Array.isArray(config.userPolicies))
  ) {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 的 userPolicies 格式不对，已停止添加。",
    );
  }
  if (config.sandboxMode !== undefined && typeof config.sandboxMode !== "boolean") {
    throw new ConfigSafetyError(
      "config-unreadable",
      "config.json 的 sandboxMode 不是布尔值，已停止添加。",
    );
  }
  return config;
}

/** 扫码前先检查，避免扫完才发现配置不安全、白白浪费一次绑定。 */
function assertConfigSafeForAdd(share: boolean): void {
  const config = readConfigForAdd();
  if (!share && config.sandboxMode !== true) {
    throw new ConfigSafetyError(
      "config-unsafe",
      "机器人没有开启沙箱隔离（config.sandboxMode 不是 true），已停止添加，避免新用户获得本机直连权限。",
    );
  }
}

/**
 * 把新微信号加入白名单。
 * - 默认隔离：不写身份映射，确保它不在 trustedUsers / userPolicies 里，
 *   这样它会走默认的 sandbox 档，有自己的容器、目录、记忆和额度。
 * - --share：映射到主身份，和主账号共用同一个 Claude 会话/目录/配额
 *   （权限也等同主账号，只用于自己的第二个号）。
 */
function updateConfig(
  primaryUserId: string | undefined,
  newUserId: string,
  share: boolean,
): string {
  const config = readConfigForAdd();
  if (!share && config.sandboxMode !== true) {
    throw new ConfigSafetyError(
      "config-unsafe",
      "机器人没有开启沙箱隔离（config.sandboxMode 不是 true），已停止添加，避免新用户获得本机直连权限。",
    );
  }

  const allowed = Array.isArray(config.allowedUsers)
    ? (config.allowedUsers as string[]).filter((item) => typeof item === "string")
    : [];
  // 空名单表示不限制；不要因为添加一个用户就把名单变成只含他，导致机主被锁在外面。
  if (allowed.length > 0 && !allowed.includes(newUserId)) allowed.push(newUserId);
  config.allowedUsers = allowed;

  const aliases =
    config.identityAliases && typeof config.identityAliases === "object"
      ? (config.identityAliases as Record<string, string>)
      : {};

  let note: string;
  if (share && primaryUserId && primaryUserId !== newUserId) {
    aliases[newUserId] = primaryUserId;
    note = `已共享：${newUserId} 和主账号共用同一个 Claude 会话/目录/配额（权限也等同主账号）`;
  } else {
    delete aliases[newUserId];
    // 防止之前配置过：隔离账号不能留在信任名单或专属权限档里
    if (Array.isArray(config.trustedUsers)) {
      config.trustedUsers = (config.trustedUsers as string[]).filter(
        (item) => item !== newUserId,
      );
    }
    if (config.userPolicies && typeof config.userPolicies === "object") {
      delete (config.userPolicies as Record<string, unknown>)[newUserId];
    }
    note = `已隔离：${newUserId} 将使用独立的容器、目录、记忆和每日额度`;
  }
  config.identityAliases = aliases;

  // 原子写入，写回后立刻再读一次，确认沙箱边界没有被写丢。
  const configPath = path.join(STATE_DIR, "config.json");
  const data = JSON.stringify(config, null, 2);
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.renameSync(tmp, configPath);
  } catch {
    fs.writeFileSync(configPath, data, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 临时文件清不掉不影响主流程 */
    }
  }
  const check = readConfigForAdd();
  if (!share && check.sandboxMode !== true) {
    throw new Error("配置写回后沙箱设置丢失，已停止添加。");
  }
  return note;
}

/** 重启失败时通过主机器人给发起人发一条文字；没有上下文或发送失败就只写日志。 */
async function notifyOwner(
  primary: Credentials,
  userId: string,
  text: string,
): Promise<void> {
  if (!isSafeWechatId(userId)) return;
  try {
    loadContextTokens();
    const token = getContextToken(userId);
    if (!token) {
      console.error("没有找到发起人的消息上下文，无法发送重启失败通知。");
      return;
    }
    const client = new ILinkClient({
      baseUrl: baseOf(primary),
      token: primary.botToken,
    });
    await client.sendText(userId, text, token);
  } catch (err) {
    console.error(
      "发送重启失败通知失败:",
      err instanceof Error ? err.message : err,
    );
  }
}

async function main(): Promise<void> {
  console.log("=== 添加微信用户（固定流程） ===\n");

  const argv = process.argv.slice(2);
  const share = argv.includes("--share");
  const restart = !argv.includes("--no-restart");
  const quiet = argv.includes("--quiet");
  const keepTerminal = argv.includes("--keep-terminal");
  const remarkIndex = argv.indexOf("--remark");
  const remarkFromArg =
    remarkIndex >= 0 ? (argv[remarkIndex + 1] ?? "").trim() : "";
  const notifyIndex = argv.indexOf("--notify");
  const notifyUserId =
    notifyIndex >= 0 ? (argv[notifyIndex + 1] ?? "").trim() : "";
  if (notifyUserId && !isSafeWechatId(notifyUserId)) {
    console.error("--notify 的用户 ID 不合法，已退出。");
    writeResult({ status: "error", error: "invalid-notify-user" });
    process.exit(1);
  }
  const primary = loadCredentials();
  if (!primary) {
    console.error("未找到主账号凭证，请先运行: npm run login");
    process.exit(1);
  }

  // 在生成二维码之前检查配置；配置不安全就不让用户白扫一次。
  try {
    assertConfigSafeForAdd(share);
  } catch (err) {
    if (err instanceof ConfigSafetyError) {
      console.error(`无法开始添加：${err.message}`);
      writeResult({ status: err.code });
      process.exit(1);
    }
    throw err;
  }

  console.log(`主账号: ${primary.accountId}`);
  console.log(`主账号扫码人: ${primary.userId ?? "未知"}\n`);
  console.log(
    share
      ? "模式: 共享 —— 新账号会和主账号共用同一个 Claude 会话/目录/配额（权限也等同主账号）"
      : "模式: 隔离（默认）—— 新账号有自己的容器、目录、记忆和每日额度",
  );
  console.log("如果要加自己的第二个号并共用同一个 Claude，请用: npm run add-account -- --share\n");
  console.log("接下来请用【要添加的那个微信】扫码。");
  console.log("这是登录码，会给这个微信新建一个它自己的机器人账号；一个码只对应一个微信。");
  console.log("不要把这个码发给别人，必须用你要添加的那个微信扫。\n");

  const baseUrl = baseOf(primary);
  let qr = await fetchQr(baseUrl);
  await QRCode.toFile(PNG_PATH, qr.qrcode_img_content, { width: 420, margin: 2 });
  console.log(`二维码已保存: ${PNG_PATH}`);
  if (!quiet) {
    // 不再把二维码明文打到控制台或日志；直接打开图片给本机用户扫。
    openPng();
  }

  const deadline = Date.now() + DEADLINE_MS;
  let lastStatus = "";
  let refreshes = 0;
  let scanNotified = false;

  while (Date.now() < deadline) {
    let status: QrStatus;
    try {
      status = await pollStatus(baseUrl, qr.qrcode);
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }

    if (status.status !== lastStatus) {
      lastStatus = status.status;
      if (status.status === "wait") {
        console.log("等待扫码…");
      } else if (status.status === "scaned") {
        console.log("已扫码，请在手机微信上点确认…");
        if (!scanNotified) {
          scanNotified = true;
          // --quiet 只表示不打开本机二维码图片；扫码提醒仍要响铃和弹通知。
          notifyScanned();
        }
      } else if (status.status === "scaned_but_redirect") {
        console.log("微信要求切换服务器，继续轮询…");
        if (!scanNotified) {
          scanNotified = true;
          // --quiet 只表示不打开本机二维码图片；扫码提醒仍要响铃和弹通知。
          notifyScanned();
        }
      } else if (status.status === "binded_redirect") {
        console.log("微信返回：这个机器人已经绑定过，没有新增账号。");
        writeResult({
          status: "already-bound",
          accountId: status.ilink_bot_id,
          userId: status.ilink_user_id,
        });
        return;
      } else if (status.status === "need_verifycode" || status.status === "verify_code_blocked") {
        console.error("微信要求输入验证码，这个脚本暂时处理不了。请重新运行后再试。");
        writeResult({ status: status.status });
        process.exit(1);
      }
    }

    if (status.status === "expired") {
      refreshes += 1;
      if (refreshes > 3) {
        console.error("二维码多次过期，结束。请重新运行 npm run add-account。");
        writeResult({ status: "expired" });
        process.exit(1);
      }
      qr = await fetchQr(baseUrl);
      await QRCode.toFile(PNG_PATH, qr.qrcode_img_content, { width: 420, margin: 2 });
      console.log(`二维码已刷新: ${PNG_PATH}`);
      if (!quiet) openPng();
      lastStatus = "";
      scanNotified = false;
      continue;
    }

    if (status.status === "confirmed") {
      if (!status.bot_token || !status.ilink_bot_id) {
        console.error("扫码成功，但微信没有返回完整凭证，请重试。");
        writeResult({ status: "confirmed-without-credentials" });
        process.exit(1);
      }

      if (status.ilink_bot_id === primary.accountId) {
        console.log("扫的是主账号自己的机器人，没有新增账号。");
        writeResult({
          status: "same-account",
          accountId: status.ilink_bot_id,
          userId: status.ilink_user_id,
        });
        return;
      }

      const existed = loadExtraAccounts().some(
        (item) => item.accountId === status.ilink_bot_id,
      );
      const newUserId = status.ilink_user_id ?? "";

      // 先改配置，再落账号：配置不安全时直接停，避免把新用户写进名单却没隔离。
      let aliasNote: string;
      try {
        aliasNote = newUserId
          ? updateConfig(primary.userId, newUserId, share)
          : "微信没有返回扫码人 ID，无法写入白名单";
      } catch (err) {
        if (err instanceof ConfigSafetyError) {
          console.error(`添加已停止：${err.message}`);
          writeResult({ status: err.code });
          return;
        }
        throw err;
      }

      saveExtraAccount({
        accountId: status.ilink_bot_id,
        botToken: status.bot_token,
        baseUrl: status.baseurl || baseUrl,
        userId: status.ilink_user_id,
      });

      console.log(`\n✅ 已${existed ? "更新" : "添加"}附加账号: ${status.ilink_bot_id}`);
      console.log(`扫码人: ${newUserId || "未知"}`);
      console.log(aliasNote);

      let displayName = remarkFromArg;
      if (newUserId && !displayName) {
        if (process.stdin.isTTY) {
          displayName = await askRemark();
        } else {
          console.log("当前不是交互终端，跳过备注询问；请到后台补备注。");
        }
      }

      let profileSaved = false;
      if (newUserId && displayName) {
        profileSaved = await saveRemark(newUserId, displayName);
        if (profileSaved) console.log(`✅ 备注名已保存：${displayName}`);
      }

      // 从微信里发起时不在终端问备注：先落盘，重启后由机器人通过微信问。
      // 必须在 restartBot() 之前写，旧进程被杀后新进程才能读到。
      let pendingRemark = false;
      if (newUserId && notifyUserId && !displayName && restart) {
        try {
          writePendingRemark({
            userId: newUserId,
            notifyUserId,
            accountId: status.ilink_bot_id,
          });
          pendingRemark = true;
          console.log("已登记待备注：机器人重启后会通过微信询问备注名。");
        } catch (err) {
          console.error(
            "待备注登记失败，重启后可能不会主动问：",
            err instanceof Error ? err.message : err,
          );
        }
      }

      let restarted = false;
      if (restart) {
        try {
          restarted = await restartBot(keepTerminal);
        } catch (err) {
          console.error(
            "自动重启失败:",
            err instanceof Error ? err.message : err,
          );
          restarted = false;
        }
        // 重启成功或失败都清掉流程锁；新流程不该被已经结束的扫码进程挡住。
        clearAddFlowLock(ADD_FLOW_LOCK_PATH, process.pid);
        if (!restarted && notifyUserId) {
          await notifyOwner(
            primary,
            notifyUserId,
            "新用户已经写入，但机器人没能自动启动。请在电脑上双击 启动机器人.bat，启动后再发消息。",
          );
        }
      } else {
        clearAddFlowLock(ADD_FLOW_LOCK_PATH, process.pid);
        console.log("\n已跳过自动重启（--no-restart）。请手动重启机器人后再使用新账号。");
      }

      writeResult({
        status: "added",
        accountId: status.ilink_bot_id,
        userId: newUserId,
        updated: existed,
        shared: share,
        alias: aliasNote,
        displayName: displayName || null,
        profileSaved,
        pendingRemark,
        restarted,
      });
      return;
    }

    await new Promise((r) => setTimeout(r, 3000));
  }

  console.error("等待超时，结束。请重新运行 npm run add-account。");
  writeResult({ status: "timeout" });
  process.exit(1);
}

main().catch((err) => {
  console.error("添加账号失败:", err instanceof Error ? err.message : err);
  writeResult({ status: "error", error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
