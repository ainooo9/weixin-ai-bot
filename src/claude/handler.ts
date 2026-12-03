/**
 * Claude Code SDK integration.
 * Processes WeChat messages through Claude Code and returns text responses.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { BotConfig, PermissionMode } from "../store.js";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { normalizeUsage, type TokenUsage } from "../telemetry.js";

// Windows 下 npm 全局安装的 claude 是个 .cmd 壳，SDK 不认；
// 直接指向包内真正的可执行文件，可用 CLAUDE_CODE_PATH 覆盖。
const DEFAULT_CLAUDE_PATH =
  process.platform === "win32"
    ? path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules",
        "@anthropic-ai", "claude-code", "bin", "claude.exe")
    : "claude";

/**
 * Agent SDK 默认不读 ~/.claude/settings.json（settingSources 为空）。
 * 从桌面直接启动机器人时，进程环境里没有 ANTHROPIC_*，claude.exe 会报
 * "Not logged in"。这里只补齐 ANTHROPIC_* 和 API_TIMEOUT_MS，
 * 不加载用户设置里的 hooks / plugins，避免微信会话被本机规则拦截。
 */
function ensureClaudeEnv(): void {
  try {
    const file = path.join(os.homedir(), ".claude", "settings.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { env?: unknown };
    if (!raw.env || typeof raw.env !== "object") return;
    for (const [key, value] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof value !== "string") continue;
      if (!key.startsWith("ANTHROPIC_") && key !== "API_TIMEOUT_MS") continue;
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    /* 没有设置文件就沿用现有环境 */
  }
}
ensureClaudeEnv();

export type ClaudeResponse = {
  text: string;
  durationMs: number;
  costUsd?: number;
  sessionId?: string;
  /** 本次调用的 token，已归一化为 {input,output,cacheRead,cacheWrite} */
  usage?: TokenUsage;
  /** 工具名 → 调用次数；只记名字，不记命令/参数 */
  toolCalls?: Record<string, number>;
  /** SDK 的 modelUsage，成本兜底用 */
  modelCosts?: unknown;
};

export type ClaudeOptions = Pick<Required<BotConfig>, "model" | "maxTurns" | "systemPrompt" | "cwd" | "permissionMode"> & {
  sessionId?: string;
};

/**
 * Windows 上偶发的进程启动失败（还没产出任何消息就退出）。
 * 3221226505 = 0xC0000409 STATUS_STACK_BUFFER_OVERRUN（Node 断言/abort），
 * 3221225477 = 0xC0000005 访问冲突，3221225794 = 0xC0000142 DLL 初始化失败。
 * 这类失败发生在启动阶段，重试一次不会重复执行工具。
 */
const TRANSIENT_STARTUP_EXIT_CODES = [3221226505, 3221225477, 3221225794];
const STARTUP_RETRY_DELAY_MS = 1500;

type Accumulator = {
  texts: string[];
  sessionId?: string;
  costUsd?: number;
  usageRaw?: unknown;
  modelCosts?: unknown;
  toolCalls: Record<string, number>;
  sawOutput: boolean;
};

function isTransientStartupAbort(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSIENT_STARTUP_EXIT_CODES.some((code) =>
    msg.includes(`exited with code ${code}`),
  );
}

/**
 * Send a prompt to Claude Code and collect the text response.
 * Claude Code runs in a subprocess with access to the local filesystem.
 */
export async function askClaude(prompt: string, opts: ClaudeOptions): Promise<ClaudeResponse> {
  const start = Date.now();

  for (let attempt = 1; ; attempt += 1) {
    const acc: Accumulator = { texts: [], toolCalls: {}, sawOutput: false };

    try {
      const conversation = query({
        prompt,
        options: {
          model: opts.model,
          maxTurns: opts.maxTurns,
          cwd: opts.cwd,
          // Cast needed: SDK types haven't added "auto" and "dontAsk" yet,
          // but the runtime supports them.
          permissionMode: opts.permissionMode as Options["permissionMode"],
          pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_PATH || DEFAULT_CLAUDE_PATH,
          ...(opts.systemPrompt ? { appendSystemPrompt: opts.systemPrompt } : {}),
          ...(opts.sessionId ? { resume: opts.sessionId } : {}),
        },
      });

      for await (const message of conversation) {
        acc.sawOutput = true;
        if ("session_id" in message && message.session_id && !acc.sessionId) {
          acc.sessionId = message.session_id;
        }
        if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "text") {
              acc.texts.push(block.text);
            } else if (block.type === "tool_use") {
              const name = typeof block.name === "string" ? block.name : "unknown";
              acc.toolCalls[name] = (acc.toolCalls[name] ?? 0) + 1;
            }
          }
        } else if (message.type === "result") {
          if (message.subtype === "success" && message.result) {
            acc.texts.length = 0;
            acc.texts.push(message.result);
          }
          acc.costUsd = message.total_cost_usd;
          acc.usageRaw = (message as { usage?: unknown }).usage;
          acc.modelCosts = (message as { modelUsage?: unknown }).modelUsage;
        }
      }
    } catch (err) {
      // 只在“进程还没输出任何内容就退出”时重试，避免重复执行已发生的工具调用。
      if (!acc.sawOutput && attempt < 2 && isTransientStartupAbort(err)) {
        await new Promise((resolve) => setTimeout(resolve, STARTUP_RETRY_DELAY_MS));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("exited with code")) {
        // 错误文本可能进日志/遥测；对用户只保留通用提示。
        // 这里仍去掉模型名，避免二次泄露。
        const redacted = opts.model ? msg.split(opts.model).join("内部模型") : msg;
        throw new Error(
          `Claude Code 进程异常退出${attempt > 1 ? "（已自动重试 1 次）" : ""}。` +
          `权限 "${opts.permissionMode}"。` +
          `原始错误: ${redacted}`,
        );
      }
      throw err;
    }

    const text =
      acc.texts.join("\n").trim() ||
      "⚠️ 这次没有拿到模型回复（可能超时或被限流），请再发一次。";

    return {
      text,
      durationMs: Date.now() - start,
      costUsd: acc.costUsd,
      sessionId: acc.sessionId,
      usage: normalizeUsage(acc.usageRaw),
      toolCalls: acc.toolCalls,
      modelCosts: acc.modelCosts,
    };
  }
}
