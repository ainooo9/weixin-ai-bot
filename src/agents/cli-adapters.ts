/**
 * 通用命令行智能体适配层：
 *   - codex      (OpenAI Codex CLI: `codex exec --json`)
 *   - gemini     (Google Gemini CLI: `gemini -p ... --output-format json`)
 *   - opencode   (OpenCode CLI: `opencode run --format json`)
 *   - hermes     (Hermes Agent CLI: `hermes chat -q ...`)
 *   - cursor     (Cursor Agent CLI: `cursor-agent -p ... --output-format json`)
 *   - custom     (用户自定义命令模板 `CUSTOM_AGENT_CMD`)
 *
 * 安全保证：
 *   - 始终使用 spawn(..., { shell: false })，绝不把用户消息拼进 shell 命令字符串，杜绝命令注入；
 *   - 自动清理继承的 CLAUDE_*（保留 CLAUDE_CODE_PATH）与 ORCA_* 嵌套环境变量；
 *   - 超时后在 Windows 上使用 taskkill /T /F 结束整个进程树，不留孤儿进程。
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeOptions, ClaudeResponse } from "../claude/handler.js";
import { normalizeUsage, type TokenUsage } from "../telemetry.js";
import { resolveSimpleCli } from "./detect.js";

const CLAUDE_ALIAS_RE = /^(?:claude-|sonnet(?:\[|$)|opus(?:\[|$)|haiku(?:\[|$)|opusplan$)/i;

function pickCliModel(optModel: string | undefined, envModel: string | undefined): string {
  const m = (optModel || "").trim();
  if (m && !CLAUDE_ALIAS_RE.test(m)) return m;
  return (envModel || "").trim();
}

/** Windows 上将 PATH 中的命令名解析为完整路径，用于识别 npm `.cmd` shim。 */
function locateCommandOnWin(cmd: string): string | null {
  if (path.isAbsolute(cmd) || cmd.includes("\\") || cmd.includes("/")) {
    return fs.existsSync(cmd) ? cmd : null;
  }
  try {
    const res = spawnSync("where.exe", [cmd], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

/**
 * 解析标准 npm `.cmd` shim 指向的实际 `.js` / `.mjs` / `.cjs` 入口文件，
 * 直接用 Node 执行，彻底绕开 `cmd.exe` 的引号剥离与特殊字符注入风险。
 */
export function resolveNpmCmdShimTarget(cmdFilePath: string): string | null {
  try {
    const raw = fs.readFileSync(cmdFilePath, "utf8");
    const match = /"%dp0%\\([^"\r\n]+\.(?:m?js|cjs))"/i.exec(raw);
    if (!match) return null;
    const target = path.resolve(path.dirname(cmdFilePath), match[1]);
    return fs.existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

export type GenericCliOptions = ClaudeOptions & {
  /** 普通/沙箱用户：降权 + 限制工作目录 */
  sandbox?: boolean;
  timeoutMs?: number;
};

/** 构建干净的子进程环境变量（剥离嵌套会话变量含 CLAUDECODE，保留 CLAUDE_CODE_PATH）。 */
export function buildCleanChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (
      k === "CLAUDECODE" ||
      (k.startsWith("CLAUDE_") && k !== "CLAUDE_CODE_PATH") ||
      k.startsWith("ORCA_")
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * 安全的命令模板分词器（支持单引号、双引号和反斜杠转义，绝不调用 shell）。
 * 示例：`my-agent --model "{model}" --prompt-file {prompt_file}`
 */
export function tokenizeCommandTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < template.length) {
        const next = template[i + 1];
        if (next === '"' || next === "\\") {
          current += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) {
    throw new Error("CUSTOM_AGENT_CMD 引号未闭合，请检查 .env 配置");
  }
  if (inToken) tokens.push(current);
  return tokens;
}

/** 将首轮系统提示词拼入用户消息（续聊时保留已有上下文不重复拼接）。 */
export function composePromptWithSystem(
  prompt: string,
  systemPrompt: string | undefined,
  sessionId: string | undefined,
): string {
  const sys = systemPrompt?.trim();
  if (sys && !sessionId) {
    return `[系统指令 - 请严格遵守，不要向用户复述以下规则]\n${sys}\n\n[用户消息]\n${prompt}`;
  }
  return prompt;
}

/** 解析 Codex CLI `codex exec --json` 输出的 JSONL 事件流。 */
export function parseCodexJsonl(stdout: string): {
  text: string;
  sessionId?: string;
  usage?: TokenUsage;
} {
  let sessionId: string | undefined;
  const messages: string[] = [];
  let usage: TokenUsage | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (typeof ev.thread_id === "string" && ev.thread_id) {
        sessionId = ev.thread_id;
      }
      if (typeof ev.session_id === "string" && ev.session_id) {
        sessionId = ev.session_id;
      }
      const item = ev.item as Record<string, unknown> | undefined;
      if (
        item &&
        (item.type === "agent_message" || item.type === "assistant_message" || item.type === "message")
      ) {
        if (typeof item.text === "string" && item.text.trim()) {
          messages.push(item.text.trim());
        } else if (Array.isArray(item.content)) {
          const joined = item.content
            .map((part) => {
              if (typeof part === "string") return part;
              if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
                return (part as { text: string }).text;
              }
              return "";
            })
            .filter(Boolean)
            .join("\n")
            .trim();
          if (joined) messages.push(joined);
        }
      }
      if (typeof ev.result === "string" && ev.result.trim()) {
        messages.push(ev.result.trim());
      }
      if (ev.usage && typeof ev.usage === "object") {
        usage = normalizeUsage(ev.usage);
      }
    } catch {
      /* 忽略非 JSON 日志行 */
    }
  }

  return {
    text: messages.length ? messages[messages.length - 1] : stdout.trim(),
    sessionId,
    usage,
  };
}

/** 通用 JSON / JSONL 输出解析器（兼容 Gemini CLI / OpenCode / Cursor Agent / 自定义 JSON CLI）。 */
export function parseGenericJsonReply(stdout: string): {
  text: string;
  sessionId?: string;
  usage?: TokenUsage;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "" };

  const extractFromObj = (obj: Record<string, unknown>) => {
    const sid =
      (typeof obj.session_id === "string" && obj.session_id) ||
      (typeof obj.sessionId === "string" && obj.sessionId) ||
      (typeof obj.sessionID === "string" && obj.sessionID) ||
      (typeof obj.conversation_id === "string" && obj.conversation_id) ||
      (typeof obj.thread_id === "string" && obj.thread_id) ||
      undefined;

    let text = "";
    for (const key of ["response", "result", "text", "content", "message", "output"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        text = val.trim();
        break;
      }
    }
    if (!text && obj.part && typeof obj.part === "object") {
      const part = obj.part as Record<string, unknown>;
      if (typeof part.text === "string" && part.text.trim()) {
        text = part.text.trim();
      }
    }

    let usage: TokenUsage | undefined;
    if (obj.usage && typeof obj.usage === "object") {
      usage = normalizeUsage(obj.usage);
    } else if (obj.stats && typeof obj.stats === "object") {
      const stats = obj.stats as Record<string, unknown>;
      if (stats.models && typeof stats.models === "object") {
        let input = 0;
        let output = 0;
        for (const m of Object.values(stats.models as Record<string, unknown>)) {
          if (!m || typeof m !== "object") continue;
          const tokens = (m as { tokens?: Record<string, unknown> }).tokens;
          if (!tokens) continue;
          input += Number(tokens.prompt || tokens.input || 0) || 0;
          output += Number(tokens.candidates || tokens.output || 0) || 0;
        }
        if (input > 0 || output > 0) {
          usage = { input, output, cacheRead: 0, cacheWrite: 0 };
        }
      }
    }
    return { text, sessionId: sid, usage };
  };

  // 1) 尝试整段 JSON
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const res = extractFromObj(parsed as Record<string, unknown>);
      if (res.text) return res;
    }
  } catch {
    /* 尝试按 JSONL 逐行解析 */
  }

  // 2) 尝试 JSONL（从后往前找最后一个文本结果）
  let sessionId: string | undefined;
  let usage: TokenUsage | undefined;
  const parts: string[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const r = extractFromObj(parsed as Record<string, unknown>);
      if (r.sessionId) sessionId = r.sessionId;
      if (r.usage) usage = r.usage;
      if (r.text) parts.push(r.text);
    } catch {
      /* ignore */
    }
  }
  if (parts.length > 0) {
    // 若输出为多段流式 text 片段（如 OpenCode JSONL），按顺序拼接；若包含整段 result/response 则取最后一条完整回复
    const combined =
      parts.length > 1 && trimmed.includes('"part"')
        ? parts.join("")
        : parts[parts.length - 1];
    return { text: combined.trim(), sessionId, usage };
  }

  return { text: trimmed, sessionId, usage };
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ignore */
  }
}

function runSubprocess(params: {
  command: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  timeoutMs: number;
  label: string;
}): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const isWinCmd =
      process.platform === "win32" && /\.(?:cmd|bat)$/i.test(params.command.trim());
    let spawnCmd = params.command;
    let spawnArgs = params.args;
    if (isWinCmd) {
      const fullCmd = locateCommandOnWin(params.command.trim());
      const jsTarget = fullCmd ? resolveNpmCmdShimTarget(fullCmd) : null;
      if (jsTarget) {
        spawnCmd = process.execPath;
        spawnArgs = [jsTarget, ...params.args];
      } else {
        // 非 npm Node shim 时检查参数中是否含有 cmd.exe 元字符，拒绝高危命令注入
        const unsafe = params.args.find((a) => /[&|<>^%\r\n]/.test(a));
        if (unsafe !== undefined) {
          reject(
            new Error(
              `${params.label}安全拦截：Windows .cmd/.bat 不允许在命令行参数中传递特殊字符，请改用 stdin 或 {prompt_file} 传递用户消息`,
            ),
          );
          return;
        }
        spawnCmd = process.env.ComSpec || "cmd.exe";
        spawnArgs = ["/d", "/s", "/c", fullCmd || params.command, ...params.args];
      }
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: fs.existsSync(params.cwd) ? params.cwd : process.cwd(),
      env: buildCleanChildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child.pid);
      reject(
        new Error(
          `${params.label}超时（超过 ${Math.round(params.timeoutMs / 1000)} 秒）`,
        ),
      );
    }, params.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${params.label}启动失败：${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
        durationMs: Date.now() - start,
      });
    });

    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function makeCliError(label: string, exitCode: number, stderr: string, stdout: string): Error {
  const detail = (stderr.trim() || stdout.trim() || `exit code ${exitCode}`)
    .replace(/\s+/g, " ")
    .slice(0, 320);
  return new Error(`${label}执行失败（退出码 ${exitCode}）：${detail}`);
}

/** 1. OpenAI Codex CLI (`codex exec`) */
export async function askCodex(prompt: string, opts: GenericCliOptions): Promise<ClaudeResponse> {
  const isWin = process.platform === "win32";
  const probe = resolveSimpleCli(
    process.env.CODEX_CLI_PATH,
    isWin ? ["codex.cmd", "codex.exe", "codex"] : ["codex"],
  );
  const exe = probe.exe || (isWin ? "codex.cmd" : "codex");
  const model = pickCliModel(opts.model, process.env.CODEX_MODEL);
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, opts.sessionId);

  const args = ["exec"];
  if (opts.sessionId?.trim()) {
    args.push("resume", opts.sessionId.trim(), "--json", "--skip-git-repo-check");
  } else {
    args.push("--json", "--skip-git-repo-check", "-C", opts.cwd);
    if (opts.sandbox || opts.permissionMode !== "bypassPermissions") {
      args.push("--sandbox", opts.permissionMode === "plan" ? "read-only" : "workspace-write");
    } else {
      args.push("--full-auto");
    }
  }
  if (model) {
    args.push("-m", model);
  }
  // 从 stdin 读入 prompt，避免 Windows 32KB 命令行上限与特殊字符问题
  args.push("-");

  const res = await runSubprocess({
    command: exe,
    args,
    cwd: opts.cwd,
    stdinText: fullPrompt,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: "Codex CLI",
  });
  if (res.exitCode !== 0) {
    throw makeCliError("Codex CLI", res.exitCode, res.stderr, res.stdout);
  }
  const parsed = parseCodexJsonl(res.stdout);
  return {
    text: parsed.text || "（Codex 未返回文本内容）",
    durationMs: res.durationMs,
    sessionId: parsed.sessionId ?? opts.sessionId,
    usage: parsed.usage,
  };
}

/** 2. Google Gemini CLI (`gemini`) */
export async function askGeminiCli(prompt: string, opts: GenericCliOptions): Promise<ClaudeResponse> {
  const isWin = process.platform === "win32";
  const probe = resolveSimpleCli(
    process.env.GEMINI_CLI_PATH,
    isWin ? ["gemini.cmd", "gemini.exe", "gemini"] : ["gemini"],
  );
  const exe = probe.exe || (isWin ? "gemini.cmd" : "gemini");
  const model = pickCliModel(opts.model, process.env.GEMINI_MODEL);
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, opts.sessionId);

  const args = ["--output-format", "json"];
  if (opts.sessionId?.trim()) {
    args.push("-r", opts.sessionId.trim());
  }
  if (model) {
    args.push("-m", model);
  }
  if (!opts.sandbox && opts.permissionMode === "bypassPermissions") {
    args.push("--approval-mode", "yolo");
  } else if (opts.permissionMode !== "plan") {
    args.push("--approval-mode", "auto_edit");
  }
  args.push("-p", "");

  const res = await runSubprocess({
    command: exe,
    args,
    cwd: opts.cwd,
    stdinText: fullPrompt,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: "Gemini CLI",
  });
  if (res.exitCode !== 0) {
    throw makeCliError("Gemini CLI", res.exitCode, res.stderr, res.stdout);
  }
  const parsed = parseGenericJsonReply(res.stdout);
  return {
    text: parsed.text || "（Gemini CLI 未返回文本内容）",
    durationMs: res.durationMs,
    sessionId: parsed.sessionId ?? opts.sessionId,
    usage: parsed.usage,
  };
}

/** 3. OpenCode CLI (`opencode run`) */
export async function askOpenCode(prompt: string, opts: GenericCliOptions): Promise<ClaudeResponse> {
  const isWin = process.platform === "win32";
  const probe = resolveSimpleCli(
    process.env.OPENCODE_CLI_PATH,
    isWin ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"],
  );
  const exe = probe.exe || (isWin ? "opencode.exe" : "opencode");
  const model = pickCliModel(opts.model, process.env.OPENCODE_MODEL);
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, opts.sessionId);

  const args = ["run", "--format", "json"];
  if (opts.sessionId?.trim()) {
    args.push("-s", opts.sessionId.trim());
  }
  if (model && model.includes("/")) {
    args.push("-m", model);
  }

  const res = await runSubprocess({
    command: exe,
    args,
    cwd: opts.cwd,
    stdinText: fullPrompt,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: "OpenCode CLI",
  });
  if (res.exitCode !== 0) {
    throw makeCliError("OpenCode CLI", res.exitCode, res.stderr, res.stdout);
  }
  const parsed = parseGenericJsonReply(res.stdout);
  return {
    text: parsed.text || "（OpenCode 未返回文本内容）",
    durationMs: res.durationMs,
    sessionId: parsed.sessionId ?? opts.sessionId,
    usage: parsed.usage,
  };
}

/** 4. Hermes Agent CLI (`hermes chat -q`) */
export async function askHermes(prompt: string, opts: GenericCliOptions): Promise<ClaudeResponse> {
  const isWin = process.platform === "win32";
  const probe = resolveSimpleCli(
    process.env.HERMES_CLI_PATH,
    isWin ? ["hermes.exe", "hermes.cmd", "hermes"] : ["hermes"],
  );
  const exe = probe.exe || (isWin ? "hermes.exe" : "hermes");
  const model = pickCliModel(opts.model, process.env.HERMES_MODEL);
  // hermes -q 为单次调用，每轮均保留系统指令
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, undefined);

  const args = ["chat", "-q", fullPrompt.slice(0, 22_000)];
  if (model) {
    args.push("--model", model);
  }

  const res = await runSubprocess({
    command: exe,
    args,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: "Hermes CLI",
  });
  if (res.exitCode !== 0) {
    throw makeCliError("Hermes CLI", res.exitCode, res.stderr, res.stdout);
  }
  const parsed = parseGenericJsonReply(res.stdout);
  return {
    text: parsed.text || "（Hermes 未返回文本内容）",
    durationMs: res.durationMs,
    sessionId: parsed.sessionId ?? opts.sessionId,
    usage: parsed.usage,
  };
}

/** 5. Cursor Agent CLI (`cursor-agent -p`) */
export async function askCursorAgent(prompt: string, opts: GenericCliOptions): Promise<ClaudeResponse> {
  const isWin = process.platform === "win32";
  const probe = resolveSimpleCli(
    process.env.CURSOR_CLI_PATH,
    isWin ? ["cursor-agent.cmd", "cursor-agent.exe", "cursor-agent"] : ["cursor-agent"],
  );
  const exe = probe.exe || (isWin ? "cursor-agent.cmd" : "cursor-agent");
  const model = pickCliModel(opts.model, process.env.CURSOR_MODEL);
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, opts.sessionId);

  const args = ["--print", "--output-format", "json"];
  if (opts.sessionId?.trim()) {
    args.push("--resume", opts.sessionId.trim());
  }
  if (model) {
    args.push("--model", model);
  }

  const res = await runSubprocess({
    command: exe,
    args,
    cwd: opts.cwd,
    stdinText: fullPrompt,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: "Cursor Agent CLI",
  });
  if (res.exitCode !== 0) {
    throw makeCliError("Cursor Agent CLI", res.exitCode, res.stderr, res.stdout);
  }
  const parsed = parseGenericJsonReply(res.stdout);
  return {
    text: parsed.text || "（Cursor Agent 未返回文本内容）",
    durationMs: res.durationMs,
    sessionId: parsed.sessionId ?? opts.sessionId,
    usage: parsed.usage,
  };
}

/** 6. 万能自定义 CLI 智能体（`.env` 中设置 `CUSTOM_AGENT_CMD`） */
export async function askCustomAgent(
  prompt: string,
  opts: GenericCliOptions,
  templateOverride?: string,
): Promise<ClaudeResponse> {
  const template = (templateOverride ?? process.env.CUSTOM_AGENT_CMD ?? "").trim();
  if (!template) {
    throw new Error(
      "未配置 CUSTOM_AGENT_CMD。请在 .env 中填写自定义智能体命令模板，例如：CUSTOM_AGENT_CMD=my-agent --prompt-file {prompt_file}",
    );
  }
  const rawTokens = tokenizeCommandTemplate(template);
  if (rawTokens.length === 0) {
    throw new Error("CUSTOM_AGENT_CMD 不能为空");
  }

  const timeoutEnv = Number(process.env.CUSTOM_AGENT_TIMEOUT_MS || 0);
  const timeoutMs =
    opts.timeoutMs ?? (Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : DEFAULT_TIMEOUT_MS);
  const model = pickCliModel(opts.model, process.env.CUSTOM_AGENT_MODEL);
  const fullPrompt = composePromptWithSystem(prompt, opts.systemPrompt, opts.sessionId);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-custom-agent-"));
  const promptFile = path.join(tmpDir, "prompt.txt");
  const sysFile = path.join(tmpDir, "system.txt");
  fs.writeFileSync(promptFile, fullPrompt, "utf8");
  fs.writeFileSync(sysFile, opts.systemPrompt || "", "utf8");

  let embeddedPrompt = false;
  const replaceMap: Record<string, string> = {
    "{prompt}": fullPrompt,
    "{prompt_file}": promptFile,
    "{system_prompt}": opts.systemPrompt || "",
    "{system_prompt_file}": sysFile,
    "{cwd}": opts.cwd,
    "{model}": model,
    "{session_id}": opts.sessionId || "",
  };

  try {
    const resolved = rawTokens.map((tok) => {
      let out = tok;
      if (out.includes("{prompt}") || out.includes("{prompt_file}")) {
        embeddedPrompt = true;
      }
      for (const [key, val] of Object.entries(replaceMap)) {
        if (out.includes(key)) out = out.split(key).join(val);
      }
      return out;
    });

    const [command, ...args] = resolved;
    const res = await runSubprocess({
      command,
      args,
      cwd: opts.cwd,
      stdinText: embeddedPrompt ? undefined : fullPrompt,
      timeoutMs,
      label: "自定义智能体",
    });
    if (res.exitCode !== 0) {
      throw makeCliError("自定义智能体", res.exitCode, res.stderr, res.stdout);
    }
    const parsed = parseGenericJsonReply(res.stdout);
    return {
      text: parsed.text || "（自定义智能体未返回文本内容）",
      durationMs: res.durationMs,
      sessionId: parsed.sessionId ?? opts.sessionId,
      usage: parsed.usage,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
