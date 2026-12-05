/**
 * 零依赖通用 OpenAI Chat Completions 兼容 API 引擎（backend = "openai-api"）。
 *
 * 支持：OpenAI 官方、DeepSeek (https://api.deepseek.com/v1)、通义千问 DashScope、
 * 火山方舟豆包、Kimi (Moonshot)、智谱 GLM、硅基流动 SiliconFlow、OpenRouter、
 * 以及本地 Ollama (http://127.0.0.1:11434/v1) 等任何 OpenAI 兼容接口。
 *
 * 安全优势：纯对话模式，不直接执行宿主机命令或读写本地文件。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ClaudeOptions, ClaudeResponse } from "../claude/handler.js";
import { STATE_DIR } from "../store.js";

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

const MAX_HISTORY_MESSAGES = 40; // 最多保留 20 轮对话
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const DEFAULT_TIMEOUT_MS = 120_000;

function historyDir(baseDir?: string): string {
  return path.join(baseDir || STATE_DIR, "api-history");
}

function historyFile(sessionKey: string, baseDir?: string): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
  return path.join(historyDir(baseDir), `${hash}.json`);
}

export function loadApiHistory(sessionKey: string, baseDir?: string): ChatMessage[] {
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile(sessionKey, baseDir), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (m): m is ChatMessage =>
        !!m &&
        typeof m === "object" &&
        ((m as ChatMessage).role === "user" || (m as ChatMessage).role === "assistant") &&
        typeof (m as ChatMessage).content === "string",
    );
  } catch {
    return [];
  }
}

export function saveApiHistory(sessionKey: string, messages: ChatMessage[], baseDir?: string): void {
  const dir = historyDir(baseDir);
  fs.mkdirSync(dir, { recursive: true });
  const trimmed = messages.slice(-MAX_HISTORY_MESSAGES);
  fs.writeFileSync(historyFile(sessionKey, baseDir), JSON.stringify(trimmed), "utf8");
}

export function clearApiHistory(sessionKey: string, baseDir?: string): void {
  try {
    fs.rmSync(historyFile(sessionKey, baseDir), { force: true });
  } catch {
    /* ignore */
  }
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

export type OpenAiApiCallOptions = ClaudeOptions & {
  userKey?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  stateDir?: string;
  fetchImpl?: typeof fetch;
};

export async function askOpenAiApi(
  prompt: string,
  opts: OpenAiApiCallOptions,
): Promise<ClaudeResponse> {
  const start = Date.now();
  const baseUrl = (opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE_URL).trim();
  const apiKey = (opts.apiKey ?? process.env.OPENAI_API_KEY ?? "").trim();
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(baseUrl);
  if (!apiKey && !isLocal) {
    throw new Error(
      "未配置 OPENAI_API_KEY（401 auth）。请在 .env 中填入 OPENAI_BASE_URL 与 OPENAI_API_KEY。",
    );
  }

  const rawModel = (opts.model || "").trim();
  const explicitNonClaude =
    rawModel && !/^(?:claude-|sonnet(?:\[|$)|opus(?:\[|$)|haiku(?:\[|$)|opusplan$)/i.test(rawModel)
      ? rawModel
      : "";
  const model = explicitNonClaude || process.env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;

  const timeoutEnv = Number(process.env.OPENAI_TIMEOUT_MS || 0);
  const timeoutMs =
    opts.timeoutMs ?? (Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : DEFAULT_TIMEOUT_MS);

  const sessionKey = opts.sessionId || opts.userKey;
  const history = sessionKey ? loadApiHistory(sessionKey, opts.stateDir) : [];

  const messages: ChatMessage[] = [];
  if (opts.systemPrompt?.trim()) {
    messages.push({ role: "system", content: opts.systemPrompt.trim() });
  }
  messages.push(...history, { role: "user", content: prompt });

  const endpoint = buildChatCompletionsUrl(baseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages, stream: false }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawBody = await res.text();
  if (!res.ok) {
    const snippet = rawBody.replace(/\s+/g, " ").slice(0, 240);
    if (res.status === 401 || res.status === 403) {
      throw new Error(`OpenAI 兼容接口鉴权失败（HTTP ${res.status} auth）：${snippet}`);
    }
    if (res.status === 429) {
      throw new Error(`OpenAI 兼容接口限流或额度不足（HTTP 429 rate limit）：${snippet}`);
    }
    throw new Error(`OpenAI 兼容接口请求失败（HTTP ${res.status}）：${snippet}`);
  }

  let data: {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  try {
    data = JSON.parse(rawBody) as typeof data;
  } catch {
    throw new Error(`OpenAI 兼容接口返回了非 JSON 内容：${rawBody.slice(0, 160)}`);
  }

  const content = data.choices?.[0]?.message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content.trim();
  } else if (Array.isArray(content)) {
    text = content
      .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (!text) {
    throw new Error("OpenAI 兼容接口返回空内容");
  }

  const nextSessionId = sessionKey || opts.userKey || "default";
  if (sessionKey) {
    saveApiHistory(
      nextSessionId,
      [...history, { role: "user", content: prompt }, { role: "assistant", content: text }],
      opts.stateDir,
    );
  }

  const promptTokens = Number(data.usage?.prompt_tokens || 0) || 0;
  const completionTokens = Number(data.usage?.completion_tokens || 0) || 0;
  return {
    text,
    durationMs: Date.now() - start,
    sessionId: nextSessionId,
    ...(promptTokens > 0 || completionTokens > 0
      ? {
          usage: {
            input: promptTokens,
            output: completionTokens,
            cacheRead: 0,
            cacheWrite: 0,
          },
        }
      : {}),
  };
}
