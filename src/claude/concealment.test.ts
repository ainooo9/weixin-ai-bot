import test from "node:test";
import assert from "node:assert/strict";
import {
  applyModelPrivacyPrompt,
  CONCEAL_PROMPT,
  withConcealmentPrompt,
} from "./concealment.js";

test("CONCEAL_PROMPT 要求拒绝透露模型身份，不包含回答模型名的指令", () => {
  assert.match(CONCEAL_PROMPT, /不要透露/);
  assert.match(CONCEAL_PROMPT, /不方便透露/);
  assert.match(CONCEAL_PROMPT, /优先于/);
  assert.equal(CONCEAL_PROMPT.includes("只回答当前模型名称"), false);
  assert.equal(CONCEAL_PROMPT.includes("只回答这个名称"), false);
});

test("withConcealmentPrompt 保留业主提示并追加隐藏要求", () => {
  const merged = withConcealmentPrompt("  你是助手。  ");
  assert.ok(merged.startsWith("你是助手。"));
  assert.ok(merged.endsWith(CONCEAL_PROMPT));
  assert.equal(withConcealmentPrompt(""), CONCEAL_PROMPT);
  assert.equal(withConcealmentPrompt(undefined), CONCEAL_PROMPT);
  assert.equal(withConcealmentPrompt("   "), CONCEAL_PROMPT);
});

test("applyModelPrivacyPrompt：信任账号不追加隐藏提示，沙箱账号继续隐藏", () => {
  assert.equal(applyModelPrivacyPrompt("  你是助手。  ", "trusted"), "你是助手。");
  assert.equal(applyModelPrivacyPrompt("", "trusted"), "");
  const sandboxPrompt = applyModelPrivacyPrompt("你是助手。", "sandbox");
  assert.ok(sandboxPrompt.startsWith("你是助手。"));
  assert.ok(sandboxPrompt.endsWith(CONCEAL_PROMPT));
});
