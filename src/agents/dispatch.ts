/**
 * 统一智能体调度入口：微信、Telegram、飞书与 doctor 烟雾测试共用此分发器。
 */
import { askClaude, type ClaudeOptions, type ClaudeResponse } from "../claude/handler.js";
import { askAntigravity, DEFAULT_ANTIGRAVITY_MODEL } from "../claude/antigravity.js";
import {
  askGrok,
  DEFAULT_GROK_MODEL,
  DEFAULT_GROK_REASONING_EFFORT,
} from "../claude/grok.js";
import {
  askCodex,
  askCursorAgent,
  askCustomAgent,
  askGeminiCli,
  askHermes,
  askOpenCode,
} from "./cli-adapters.js";
import { askOpenAiApi } from "./openai-api.js";
import type { LocalBackend } from "./registry.js";

export type DispatchOptions = ClaudeOptions & {
  sandbox?: boolean;
  reasoningEffort?: string;
  timeoutMs?: number;
  userKey?: string;
};

export async function askBackend(
  backend: LocalBackend,
  prompt: string,
  opts: DispatchOptions,
): Promise<ClaudeResponse> {
  switch (backend) {
    case "antigravity":
      return askAntigravity(prompt, {
        ...opts,
        model: opts.model || DEFAULT_ANTIGRAVITY_MODEL,
        sandbox: opts.sandbox,
      });
    case "grok":
      return askGrok(prompt, {
        ...opts,
        model: opts.model || DEFAULT_GROK_MODEL,
        reasoningEffort: opts.reasoningEffort || DEFAULT_GROK_REASONING_EFFORT,
        sandbox: opts.sandbox,
        timeoutMs: opts.timeoutMs,
      });
    case "codex":
      return askCodex(prompt, opts);
    case "gemini":
      return askGeminiCli(prompt, opts);
    case "opencode":
      return askOpenCode(prompt, opts);
    case "hermes":
      return askHermes(prompt, opts);
    case "cursor":
      return askCursorAgent(prompt, opts);
    case "openai-api":
      return askOpenAiApi(prompt, { ...opts, userKey: opts.userKey });
    case "custom":
      return askCustomAgent(prompt, opts);
    case "claude":
    default:
      return askClaude(prompt, opts);
  }
}
