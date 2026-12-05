/**
 * 失败情况自测：不经过微信，直接调用 handleMessage + 沙箱启动器，
 * 验证每种失败都会回一条消息，并且分类正确。
 *
 * 运行：node --import tsx scripts/selftest-failures.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleMessage,
  describeFailure,
  Limiter,
  withTimeout,
} from "../src/index.js";
import { sandboxUserId } from "../src/claude/sandbox.js";
import { loadContextTokens, STATE_DIR } from "../src/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX_DIR = process.env.SANDBOX_DIR || path.resolve(HERE, "..", "sandbox");

// 从 Claude Code 会话里带进来的变量会干扰 claude.exe，先清掉
for (const key of Object.keys(process.env)) {
  if ((key.startsWith("CLAUDE_") && key !== "CLAUDE_CODE_PATH") || key.startsWith("ORCA_")) {
    delete process.env[key];
  }
}

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, got: string): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "✅" : "❌"} ${name}`);
  console.log(`   ${got.replace(/\s+/g, " ").slice(0, 180) || "(没有任何回复)"}`);
}

function textMsg(from: string, text: string): any {
  return {
    message_type: 1,
    from_user_id: from,
    context_token: "selftest-token",
    item_list: [{ type: 1, text_item: { text } }],
  };
}

function imageMsg(from: string): any {
  return {
    message_type: 1,
    from_user_id: from,
    context_token: "selftest-token",
    item_list: [{ type: 2 }],
  };
}

function fakeClient(): { sent: string[]; real: () => string[]; client: any } {
  const sent: string[] = [];
  const real = () =>
    sent.filter(
      (t) => !t.includes("正在处理中") && !t.includes("还在处理") && !t.includes("排上队"),
    );
  return {
    sent,
    real,
    client: {
      sendText: async (_u: string, text: string) => {
        sent.push(text);
      },
      sendTextChunked: async (_u: string, text: string) => {
        sent.push(text);
        return 1;
      },
      sendTyping: async () => {},
    },
  };
}

const claudeOpts: any = {
  model: "claude-sonnet-4-6",
  maxTurns: 1,
  systemPrompt: "",
  cwd: os.tmpdir(),
  permissionMode: "bypassPermissions",
};

const basePolicy = {
  tier: "sandbox" as const,
  network: "gateway" as const,
  dailyReplies: 100,
  dailyTokens: 0,
};

/** 测完把 selftest_* 的假 token 从状态文件里清掉，不污染真实数据 */
function cleanupTokenFile(): void {
  const file = path.join(STATE_DIR, "context-tokens.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
    const cleaned: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!key.startsWith("selftest_")) cleaned[key] = value;
    }
    fs.writeFileSync(file, JSON.stringify(cleaned));
  } catch {
    /* 文件不存在就算了 */
  }
}

/** 清掉测试用户的账本、会话、工作目录，保证每次跑结果一致 */
function cleanupUser(id: string): void {
  const files = [
    path.join(SANDBOX_DIR, "usage", `${id}.json`),
    path.join(SANDBOX_DIR, "users", ".sessions", `${id}.json`),
  ];
  for (const file of files) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 本来就没有 */
    }
  }
  for (const dir of [
    path.join(SANDBOX_DIR, "users", id),
    path.join(SANDBOX_DIR, "users", ".homes", id),
  ]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 本来就没有 */
    }
  }
}

async function main(): Promise<void> {
  // 先把真实的状态读进内存，否则 setContextToken 会把整个文件覆盖成测试数据
  loadContextTokens();

  console.log("\n=== 一、单元：失败原因分类 ===\n");
  const cases: Array<[Error, string]> = [
    [new Error("沙箱处理超时（超过 300 秒）"), "超时"],
    [new Error("今日对话次数已用完"), "额度不足"],
    [new Error("401 unauthorized"), "授权失败"],
    [new Error("error during connect: open //./pipe/dockerDesktopLinuxEngine"), "沙箱故障"],
    [new Error("connect ECONNREFUSED 127.0.0.1:3425"), "连接断开"],
    [new Error("spawn docker ENOENT"), "程序缺失"],
    [new Error("something unexpected"), "处理失败"],
  ];
  for (const [err, expectLabel] of cases) {
    const info = describeFailure(err);
    check(
      `分类「${expectLabel}」`,
      info.label === expectLabel,
      `${info.icon} ${info.label}：${info.hint}`,
    );
  }

  console.log("\n=== 二、单元：超时与并发 ===\n");
  try {
    await withTimeout(new Promise(() => {}), 100, "测试");
    check("超时会抛错", false, "没有抛错");
  } catch (err) {
    check(
      "超时会抛错",
      err instanceof Error && err.message.includes("超时"),
      err instanceof Error ? err.message : String(err),
    );
  }

  {
    const limiter = new Limiter(2);
    await limiter.acquire();
    await limiter.acquire();
    let thirdStarted = false;
    const third = limiter.acquire().then(() => {
      thirdStarted = true;
    });
    await new Promise((r) => setTimeout(r, 60));
    check("并发满了第 3 个会排队", !thirdStarted, "第 3 个仍在等待");
    limiter.release();
    await third;
    check("有人释放后第 3 个开始", thirdStarted, "第 3 个已开始");
    limiter.release();
    limiter.release();
  }

  console.log("\n=== 三、消息处理：不用真跑模型的几种 ===\n");
  {
    const f = fakeClient();
    await handleMessage(
      f.client, textMsg("selftest_stranger", "你好"), claudeOpts, true,
      ["someone_else"], true, [], {}, basePolicy,
    );
    check("陌生人（不在白名单）会收到拒绝提示", !!f.real()[0]?.includes("还没有使用权限"), f.real()[0] ?? "");
  }
  {
    const f = fakeClient();
    await handleMessage(
      f.client, imageMsg("selftest_user"), claudeOpts, true,
      ["selftest_user"], true, [], { selftest_user: basePolicy }, basePolicy,
    );
    check("图片消息会收到「只看得懂文字」", !!f.real()[0]?.includes("只看得懂文字"), f.real()[0] ?? "");
  }
  {
    const f = fakeClient();
    await handleMessage(
      f.client, textMsg("selftest_user", "新对话"), claudeOpts, true,
      ["selftest_user"], true, [], { selftest_user: basePolicy }, basePolicy,
    );
    check("发「新对话」会回复", !!f.real()[0]?.includes("已开始新对话"), f.real()[0] ?? "");
  }

  console.log("\n=== 四、余额不足（不跑容器） ===\n");
  {
    process.env.SANDBOX_MIN_BALANCE = "99999";
    try {
      const f = fakeClient();
      const wxid = "selftest_balance_user";
      cleanupUser(sandboxUserId(wxid));
      await handleMessage(
        f.client, textMsg(wxid, "你好"), claudeOpts, true,
        [wxid], true, [], { [wxid]: basePolicy }, basePolicy,
      );
      check("余额不足会收到 💰 提示", !!f.real()[0]?.includes("余额不足"), f.real()[0] ?? "");
    } finally {
      delete process.env.SANDBOX_MIN_BALANCE;
    }
  }

  console.log("\n=== 五、容器起不来（镜像不存在） ===\n");
  {
    process.env.SANDBOX_IMAGE = "claude-sandbox-doesnotexist:1";
    try {
      const f = fakeClient();
      const wxid = "selftest_badimage";
      cleanupUser(sandboxUserId(wxid));
      await handleMessage(
        f.client, textMsg(wxid, "你好"), claudeOpts, true,
        [wxid], true, [], { [wxid]: basePolicy }, basePolicy,
      );
      const reply = f.real()[0] ?? "";
      check("容器起不来也会收到 ❌ 说明", reply.includes("失败"), reply);
    } finally {
      delete process.env.SANDBOX_IMAGE;
    }
  }

  console.log("\n=== 六、处理超时（容器 3 秒就被杀掉） ===\n");
  {
    process.env.SANDBOX_TIMEOUT_SEC = "3";
    try {
      const f = fakeClient();
      const wxid = "selftest_timeout";
      cleanupUser(sandboxUserId(wxid));
      await handleMessage(
        f.client, textMsg(wxid, "写一篇 1000 字的长文，越详细越好"), claudeOpts, true,
        [wxid], true, [], { [wxid]: basePolicy }, basePolicy,
      );
      const reply = f.real()[0] ?? "";
      check("超时会收到 ⏱️ 提示", reply.includes("超时"), reply);
    } finally {
      delete process.env.SANDBOX_TIMEOUT_SEC;
    }
  }

  console.log("\n=== 七、额度用完（真跑一次容器） ===\n");
  {
    const wxid = "selftest_quota_user";
    const id = sandboxUserId(wxid);
    cleanupUser(id);
    const quotaPolicy = { ...basePolicy, dailyReplies: 1 };
    const f = fakeClient();

    await handleMessage(
      f.client, textMsg(wxid, "只回复两个字：收到"), claudeOpts, true,
      [wxid], true, [], { [wxid]: quotaPolicy }, quotaPolicy,
    );
    const first = f.real()[0] ?? "";
    check("第一次调用有回复（正常或其它失败）", f.real().length > 0, first);

    await handleMessage(
      f.client, textMsg(wxid, "再来一条"), claudeOpts, true,
      [wxid], true, [], { [wxid]: quotaPolicy }, quotaPolicy,
    );
    const second = f.real()[1] ?? "";
    check("额度用完会收到 💰 提示", second.includes("今日对话次数已用完"), second);

    cleanupUser(id);
  }

  cleanupTokenFile();
  console.log(`\n=== 结果：通过 ${passed}，失败 ${failed} ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("自测脚本自身出错:", err);
  process.exit(2);
});
