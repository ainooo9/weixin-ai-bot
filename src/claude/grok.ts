/**
 * Grok CLI backend.
 * WeChat messages run on the signed-in grok.com account via the local grok.exe.
 * Windows has no kernel sandbox, so sandbox users still get acceptEdits plus
 * their own workspace directory. They do not get host bypassPermissions.
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeOptions, ClaudeResponse } from "./handler.js";
import { normalizeUsage, type TokenUsage } from "../telemetry.js";

export const DEFAULT_GROK_MODEL = "grok-4.7-build-fast";
export const DEFAULT_GROK_REASONING_EFFORT = "medium";

const GROK_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const GROK_PERMISSIONS = new Set([
  "default",
  "acceptEdits",
  "auto",
  "dontAsk",
  "bypassPermissions",
  "plan",
]);

export type GrokCallOptions = ClaudeOptions & {
  /** 沙箱用户：工作目录限制在本人目录，权限降为 acceptEdits。 */
  sandbox?: boolean;
  reasoningEffort?: string;
  /** 到点后结束整个进程树。测试注入的 runner 可以忽略。 */
  timeoutMs?: number;
};

export function resolveGrokExecutable(): string {
  const fromEnv = process.env.GROK_CLI_PATH?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform === "win32") {
    const candidate = path.join(os.homedir(), ".grok", "bin", "grok.exe");
    if (fs.existsSync(candidate)) return candidate;
    return "grok.exe";
  }
  return "grok";
}

export function normalizeGrokEffort(value: string | undefined): string {
  const effort = value?.trim().toLowerCase();
  if (effort && GROK_EFFORTS.has(effort)) return effort;
  return DEFAULT_GROK_REASONING_EFFORT;
}

export function buildGrokArgs(opts: {
  model?: string;
  reasoningEffort?: string;
  maxTurns: number;
  cwd: string;
  promptFile: string;
  systemPromptFile?: string;
  sessionId?: string;
  permissionMode: ClaudeOptions["permissionMode"];
  sandbox?: boolean;
}): string[] {
  const model = opts.model?.trim() || DEFAULT_GROK_MODEL;
  const args = [
    "--output-format",
    "json",
    "--model",
    model,
    "--reasoning-effort",
    normalizeGrokEffort(opts.reasoningEffort),
    "--max-turns",
    String(opts.maxTurns),
    "--no-memory",
    "--cwd",
    opts.cwd,
  ];
  if (opts.systemPromptFile) {
    args.push("--system-prompt-file", opts.systemPromptFile);
  }
  args.push("--prompt-file", opts.promptFile);
  if (opts.sessionId?.trim()) {
    args.push("--resume", opts.sessionId.trim());
  }
  if (opts.sandbox) {
    args.push("--sandbox", "workspace", "--permission-mode", "acceptEdits");
  } else if (GROK_PERMISSIONS.has(opts.permissionMode)) {
    args.push("--permission-mode", opts.permissionMode);
  }
  return args;
}

export type GrokParsed = {
  text: string;
  sessionId?: string;
  usage?: TokenUsage;
  costUsd?: number;
  modelUsage?: unknown;
  error?: string;
};

function extractJsonObjects(raw: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          const parsed = JSON.parse(raw.slice(start, i + 1)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            out.push(parsed as Record<string, unknown>);
          }
        } catch {
          /* 跳过残缺片段 */
        }
        start = -1;
      }
    }
  }
  return out;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseGrokOutput(stdout: string): GrokParsed {
  const objects = extractJsonObjects(stdout);
  const parsed = [...objects].reverse().find((item) =>
    "text" in item ||
    "result" in item ||
    "sessionId" in item ||
    "session_id" in item ||
    item.type === "result"
  ) ?? objects.at(-1);

  if (!parsed) {
    return { text: "", error: "Grok CLI 未返回可解析的 JSON 输出" };
  }

  const sessionId = asString(parsed.sessionId) || asString(parsed.session_id) || undefined;
  const text = asString(parsed.text) || asString(parsed.result);
  const usage = parsed.usage ? normalizeUsage(parsed.usage) : undefined;
  const costRaw = Number(parsed.total_cost_usd ?? parsed.totalCostUsd);
  const costUsd = Number.isFinite(costRaw) && costRaw > 0 ? costRaw : undefined;
  const subtype = asString(parsed.subtype);
  const isError = parsed.is_error === true || subtype.startsWith("error");
  if (isError) {
    const errors = Array.isArray(parsed.errors)
      ? parsed.errors.map((item) => asString(item)).filter(Boolean).join("; ")
      : "";
    return {
      text,
      sessionId,
      usage,
      costUsd,
      modelUsage: parsed.modelUsage,
      error: errors || text || subtype || "Grok CLI 返回错误",
    };
  }
  return { text, sessionId, usage, costUsd, modelUsage: parsed.modelUsage };
}

export type GrokRunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

export type GrokRunner = (
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<GrokRunResult>;

export function resolveGrokHome(
  exe: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = env.GROK_HOME?.trim();
  if (fromEnv) return fromEnv;
  const exeDir = path.dirname(exe);
  if (path.basename(exeDir).toLowerCase() === "bin") {
    const parent = path.dirname(exeDir);
    if (path.basename(parent).toLowerCase() === ".grok" && fs.existsSync(parent)) {
      return parent;
    }
  }
  const homeFallback = path.join(os.homedir(), ".grok");
  if (fs.existsSync(homeFallback)) return homeFallback;
  return undefined;
}

function cleanChildEnv(exe: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_") || key.startsWith("ORCA_")) continue;
    env[key] = value;
  }
  const grokHome = resolveGrokHome(exe, env);
  if (grokHome) env.GROK_HOME = grokHome;
  return env;
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      /* 进程已经退出 */
    }
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* 进程已经退出 */
  }
}

const defaultRunner: GrokRunner = (exe, args, cwd, env, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err: Error | null, result?: GrokRunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(result!);
    };
    const timer = timeoutMs
      ? setTimeout(() => {
          if (child.pid) killProcessTree(child.pid);
          finish(new Error(`Grok 处理超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
        }, timeoutMs)
      : null;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => finish(null, { code, stdout, stderr }));
  });

function isStaleSessionError(detail: string): boolean {
  return /session.*(not found|does not exist|unknown|invalid|expired)|no such session|could not resume|failed to resume|conversation not found/i.test(detail);
}

function redactModel(text: string, model?: string): string {
  if (!model) return text;
  return text.split(model).join("内部模型");
}

function tempPath(kind: string): string {
  return path.join(
    os.tmpdir(),
    `wx-grok-${kind}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.txt`,
  );
}

/**
 * 用本机已登录的 Grok CLI 回答一条微信消息。
 * 不调用真实 CLI 的测试可以传入 runner。
 */
export async function askGrok(
  prompt: string,
  opts: GrokCallOptions,
  runner: GrokRunner = defaultRunner,
): Promise<ClaudeResponse> {
  const start = Date.now();
  const exe = resolveGrokExecutable();
  const env = cleanChildEnv(exe);
  const model = opts.model?.trim() || DEFAULT_GROK_MODEL;

  const runOnce = async (callOpts: GrokCallOptions): Promise<ClaudeResponse> => {
    const promptFile = tempPath("prompt");
    const systemText = callOpts.systemPrompt?.trim() ?? "";
    const systemFile = systemText ? tempPath("system") : undefined;
    try {
      fs.writeFileSync(promptFile, prompt, "utf8");
      if (systemFile) fs.writeFileSync(systemFile, systemText, "utf8");
      const args = buildGrokArgs({
        model,
        reasoningEffort: callOpts.reasoningEffort,
        maxTurns: callOpts.maxTurns,
        cwd: callOpts.cwd,
        promptFile,
        systemPromptFile: systemFile,
        sessionId: callOpts.sessionId,
        permissionMode: callOpts.permissionMode,
        sandbox: callOpts.sandbox,
      });
      const res = await runner(exe, args, callOpts.cwd, env, callOpts.timeoutMs);
      const parsed = parseGrokOutput(res.stdout);
      if (res.code !== 0 || parsed.error) {
        const jsonMiss = parsed.error === "Grok CLI 未返回可解析的 JSON 输出";
        const rawErr =
          (!jsonMiss && parsed.error) ||
          res.stderr.trim() ||
          (!jsonMiss ? "" : parsed.error) ||
          res.stdout.trim() ||
          `exit code ${res.code}`;
        const err = new Error(
          `Grok 进程异常退出（退出码 ${res.code ?? -1}）。原始错误: ${redactModel(rawErr, model)}`,
        );
        (err as Error & { rawDetail?: string }).rawDetail = rawErr;
        throw err;
      }
      return {
        text: parsed.text || "⚠️ 这次没有拿到模型回复（可能超时或被限流），请再发一次。",
        durationMs: Date.now() - start,
        costUsd: parsed.costUsd,
        sessionId: parsed.sessionId,
        usage: parsed.usage,
        modelCosts: parsed.modelUsage,
      };
    } finally {
      for (const file of [promptFile, systemFile]) {
        if (!file) continue;
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* 清理失败不影响回复 */
        }
      }
    }
  };

  try {
    return await runOnce({ ...opts, model });
  } catch (err) {
    const rawDetail =
      (err as Error & { rawDetail?: string }).rawDetail ||
      (err instanceof Error ? err.message : String(err));
    if (opts.sessionId && isStaleSessionError(rawDetail)) {
      return await runOnce({ ...opts, model, sessionId: undefined });
    }
    throw err;
  }
}
