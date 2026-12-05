#!/usr/bin/env node
/**
 * 精确停止正在运行的微信 Bot。
 *
 * 只看 telemetry/heartbeat.json 里的 PID，并核对：
 *   1. 进程名是 node.exe；
 *   2. 命令行包含 src/index.ts；
 *   3. 进程创建时间不晚于最后一次心跳（防止 PID 被复用后误杀）。
 *
 * 输出 1 表示停掉了一个，0 表示没有可停的匹配进程。
 * 不再按宽泛的“所有 node src/index.ts”匹配，避免误杀其他项目。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadDotEnvOnce } from "./load-dotenv.mjs";

loadDotEnvOnce();

const stateDir =
  process.env.WEIXIN_CLAUDE_BOT_HOME ||
  path.join(os.homedir(), ".weixin-claude-bot");

const beatPath = path.join(stateDir, "telemetry", "heartbeat.json");

function readBeat() {
  try {
    return JSON.parse(fs.readFileSync(beatPath, "utf8"));
  } catch {
    return null;
  }
}

function main() {
  const beat = readBeat();
  if (!beat || !Number.isInteger(beat.pid) || beat.pid <= 0) {
    console.log(0);
    return;
  }
  const beatTs = typeof beat.ts === "string" ? Date.parse(beat.ts) : NaN;
  if (!Number.isFinite(beatTs)) {
    console.log(0);
    return;
  }

  if (process.platform !== "win32") {
    try {
      process.kill(beat.pid, 0);
      process.kill(beat.pid, "SIGTERM");
      console.log(1);
    } catch {
      console.log(0);
    }
    return;
  }

  const iso = new Date(beatTs).toISOString();
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${beat.pid}";`,
    "if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -like '*src/index.ts*'",
    `-and $p.CreationDate -and $p.CreationDate.ToUniversalTime() -le [DateTime]::Parse('${iso}').ToUniversalTime().AddMinutes(1))`,
    `{ Stop-Process -Id ${beat.pid} -Force; '1' } else { '0' }`,
  ].join(" ");

  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    console.log(out.trim() === "1" ? 1 : 0);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();
