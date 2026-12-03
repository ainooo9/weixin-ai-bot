/**
 * 生成演示数据，便于没有真实流量时验收后台界面。
 *
 * 用法：
 *   node admin/scripts/seed-demo.mjs
 *   node admin/scripts/seed-demo.mjs --days 30 --out admin/.demo-state
 *
 * 启动后台时指定同一目录：
 *   WEIXIN_CLAUDE_BOT_HOME=<out> SANDBOX_DIR=<out>/sandbox node admin/server.mjs
 *
 * 只写演示目录；目录里必须有本脚本创建的 .demo-seed 标记才允许覆盖。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

function argValue(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const days = Math.max(1, Math.min(Number(argValue("--days", "30")) || 30, 365));
const outDir = path.resolve(argValue("--out", path.join(HERE, "..", ".demo-state")));

const MARKER = ".demo-seed";
fs.mkdirSync(outDir, { recursive: true });
if (fs.existsSync(path.join(outDir, MARKER))) {
  // 只清理自己创建过的目录
  fs.rmSync(path.join(outDir, "telemetry"), { recursive: true, force: true });
  fs.rmSync(path.join(outDir, "sandbox"), { recursive: true, force: true });
} else {
  const existing = fs.readdirSync(outDir).filter((f) => f !== MARKER);
  if (existing.length) {
    console.error(`目标目录不是空的，且没有 ${MARKER} 标记，拒绝覆盖：${outDir}`);
    process.exit(1);
  }
}
fs.writeFileSync(path.join(outDir, MARKER), new Date().toISOString() + "\n");
fs.mkdirSync(path.join(outDir, "telemetry"), { recursive: true });

function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261031);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const int = (min, max) => min + Math.floor(rand() * (max - min + 1));

function pad2(n) {
  return String(n).padStart(2, "0");
}
function dayKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function sandboxIdFor(wxid) {
  return `wx_${crypto.createHash("sha1").update(wxid).digest("hex").slice(0, 16)}`;
}

const users = [
  {
    userId: "o9cq8000000000000000000000000001@im.wechat",
    tier: "trusted",
    network: "open",
    dailyReplies: 0,
    dailyTokens: 0,
    weight: 5,
    local: true,
  },
  {
    userId: "o9cq8000000000000000000000000002@im.wechat",
    tier: "sandbox",
    network: "gateway",
    dailyReplies: 100,
    dailyTokens: 500000,
    weight: 4,
  },
  {
    userId: "o9cq8000000000000000000000000003@im.wechat",
    tier: "sandbox",
    network: "gateway",
    dailyReplies: 30,
    dailyTokens: 100000,
    weight: 3,
  },
  {
    userId: "o9cq8000000000000000000000000004@im.wechat",
    tier: "sandbox",
    network: "open",
    dailyReplies: 50,
    dailyTokens: 200000,
    weight: 2,
  },
  {
    userId: "o9cq8000000000000000000000000005@im.wechat",
    tier: "sandbox",
    network: "gateway",
    dailyReplies: 100,
    dailyTokens: 500000,
    weight: 2,
    silentRecent: true,
  },
  {
    userId: "o9cq8000000000000000000000000006@im.wechat",
    tier: "sandbox",
    network: "gateway",
    dailyReplies: 5,
    dailyTokens: 10000,
    weight: 3,
    quotaUser: true,
  },
];
const blockedUser = "o9cq8000000000000000000000000009@im.wechat";
const SANDBOX_MODEL = "deepseek/deepseek-flash";
const LOCAL_MODEL = "claude-sonnet-4-6";

const config = {
  model: LOCAL_MODEL,
  maxTurns: 10,
  systemPrompt: "",
  cwd: path.join(outDir, "workspace"),
  permissionMode: "bypassPermissions",
  multiTurn: true,
  sandboxMode: true,
  allowedUsers: users.map((u) => u.userId),
  trustedUsers: users.filter((u) => u.tier === "trusted").map((u) => u.userId),
  defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
  userPolicies: Object.fromEntries(
    users.map((u) => [
      u.userId,
      {
        tier: u.tier,
        network: u.network,
        dailyReplies: u.dailyReplies,
        dailyTokens: u.dailyTokens,
      },
    ]),
  ),
};
fs.writeFileSync(path.join(outDir, "config.json"), JSON.stringify(config, null, 2) + "\n");

const userMap = {};
for (const u of users) userMap[u.userId] = sandboxIdFor(u.userId);
userMap[blockedUser] = sandboxIdFor(blockedUser);
fs.writeFileSync(path.join(outDir, "user-map.json"), JSON.stringify(userMap, null, 2) + "\n");

function makeDate(dayOffset, hour, minute = int(0, 59), second = int(0, 59)) {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - dayOffset,
    hour,
    minute,
    second,
  );
}

function weightedHour() {
  const buckets = [
    [9, 12],
    [14, 18],
    [20, 23],
  ];
  if (rand() < 0.78) {
    const [start, end] = pick(buckets);
    return int(start, end - 1);
  }
  return int(0, 23);
}

function tokenCounts(forUser) {
  const input = int(300, forUser.local ? 4200 : 2600);
  const output = int(120, forUser.local ? 1400 : 800);
  const cacheRead = rand() < 0.65 ? int(2000, 60000) : 0;
  const cacheWrite = rand() < 0.3 ? int(500, 6000) : 0;
  const costUsd =
    Math.round(
      (input * 0.0000009 + output * 0.0000026 + cacheRead * 0.0000002 + cacheWrite * 0.0000011) *
        1e6,
    ) / 1e6;
  return { input, output, cacheRead, cacheWrite, costUsd };
}

const events = [];
function pushEvent(date, event) {
  events.push({
    v: 1,
    ts: date.toISOString(),
    day: dayKey(date),
    hour: date.getHours(),
    dow: date.getDay(),
    ...event,
  });
}

let blockedCount = 0;
for (let offset = days - 1; offset >= 0; offset--) {
  for (const user of users) {
    if (user.silentRecent && offset < 10) continue;
    const isToday = offset === 0;
    let count = Math.round(user.weight * (0.7 + rand() * 0.9));
    if (rand() < 0.18) count = 0;
    if (user.quotaUser && isToday) count = 6; // 触发配额拒绝演示
    for (let i = 0; i < count; i++) {
      const date = makeDate(offset, weightedHour());
      const base = {
        userId: user.userId,
        sandboxId: sandboxIdFor(user.userId),
        tier: user.tier,
        network: user.network,
        effectiveMode: user.local ? "local" : "sandbox",
        source: user.local ? "local" : "sandbox",
        model: user.local ? LOCAL_MODEL : SANDBOX_MODEL,
        messageChars: int(4, 120),
        hasVoice: rand() < 0.18,
      };
      pushEvent(date, {
        type: "message_received",
        ...base,
      });

      if (rand() < 0.03) {
        pushEvent(date, {
          type: "session_reset",
          userId: user.userId,
          sandboxId: base.sandboxId,
          tier: user.tier,
          network: user.network,
          effectiveMode: base.effectiveMode,
          source: base.source,
        });
      }

      // 配额用户今天最后几条：完整走一遍拒绝事件
      if (user.quotaUser && isToday && i >= user.dailyReplies) {
        pushEvent(date, {
          type: "quota_denied",
          ...base,
          durationMs: 0,
          queueWaitMs: int(0, 400),
          reason: "今日对话次数已用完（5/5），明天零点自动重置。",
        });
        continue;
      }

      const roll = rand();
      if (roll < 0.035) {
        pushEvent(date, {
          type: "empty_response",
          ...base,
          durationMs: int(1500, 20000),
          queueWaitMs: int(0, 900),
          failure: "empty",
        });
        continue;
      }
      if (roll < 0.09) {
        const failure = pick(["timeout", "network", "sandbox", "unknown"]);
        pushEvent(date, {
          type: "message_failed",
          ...base,
          durationMs: int(5000, 120000),
          queueWaitMs: int(0, 1500),
          failure,
          reason:
            failure === "timeout"
              ? "处理超时（超过 120 秒）"
              : failure === "network"
                ? "连接断开：容器里连不上模型服务"
                : failure === "sandbox"
                  ? "沙箱故障：Docker 没有运行"
                  : "处理失败",
        });
        continue;
      }

      const tokens = tokenCounts(user);
      const toolCalls = {};
      if (rand() < (user.local ? 0.45 : 0.2)) {
        toolCalls.Read = int(1, 3);
        if (rand() < 0.7) toolCalls.Bash = int(1, 2);
        if (user.local && rand() < 0.4) toolCalls.Edit = 1;
      }
      const toolsTotal = Object.values(toolCalls).reduce((a, b) => a + b, 0);
      pushEvent(date, {
        type: "message_completed",
        ...base,
        durationMs: int(2200, user.local ? 65000 : 42000),
        queueWaitMs: rand() < 0.2 ? int(200, 3000) : int(0, 300),
        tokens: {
          input: tokens.input,
          output: tokens.output,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
        },
        costUsd: tokens.costUsd,
        toolCalls: toolsTotal ? toolCalls : undefined,
        toolsTotal,
        responseChars: int(40, 900),
        failure: null,
      });
    }
  }

  // 白名单拒绝：不在名单里的账号偶尔来试
  if (rand() < 0.45) {
    const date = makeDate(offset, weightedHour());
    pushEvent(date, {
      type: "message_blocked",
      userId: blockedUser,
      messageChars: int(4, 40),
      hasVoice: false,
    });
    blockedCount++;
  }
}

// 模型余额不足：只演示一次，不伪造大面积故障
pushEvent(makeDate(Math.min(9, days - 1), 15, 20, 0), {
  type: "balance_denied",
  userId: users[1].userId,
  sandboxId: sandboxIdFor(users[1].userId),
  tier: "sandbox",
  network: "gateway",
  effectiveMode: "sandbox",
  source: "sandbox",
  durationMs: 0,
  reason: "服务暂时不可用：模型账户余额不足（剩余 ¥0.42），请联系管理员充值。",
});

// 生命周期事件
pushEvent(makeDate(0, 8, 0, 0), {
  type: "bot_started",
  pid: 4242,
  model: LOCAL_MODEL,
  sandboxMode: true,
});
pushEvent(makeDate(Math.min(3, days - 1), 20, 15, 0), {
  type: "config_reloaded",
  configMtime: Date.now() - 3 * 86400000,
  changedKeys: ["userPolicies"],
});
pushEvent(makeDate(Math.min(6, days - 1), 21, 5, 0), {
  type: "connection_lost",
  reason: "getUpdates 错误: ret=1 errcode=0",
});
pushEvent(makeDate(Math.min(6, days - 1), 21, 12, 0), {
  type: "connection_restored",
  offlineSec: 420,
});

// 按天写事件文件（合并所有用户后按时间排序）
const byDay = new Map();
for (const e of events) {
  if (!byDay.has(e.day)) byDay.set(e.day, []);
  byDay.get(e.day).push(e);
}
for (const [day, list] of byDay) {
  list.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const file = path.join(outDir, "telemetry", `events-${day}.jsonl`);
  fs.writeFileSync(file, list.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

// 今天的配额账本（沙箱用户）
const today = dayKey(new Date());
fs.mkdirSync(path.join(outDir, "sandbox", "usage"), { recursive: true });
for (const user of users) {
  if (user.local) continue;
  const todays = events.filter(
    (e) => e.userId === user.userId && e.day === today && e.type !== "message_received",
  );
  const completed = todays.filter((e) => e.type === "message_completed");
  const processed = todays.filter(
    (e) => e.type === "message_completed" || e.type === "message_failed" || e.type === "empty_response",
  );
  const replies = user.quotaUser ? user.dailyReplies : processed.length;
  const inputTokens = completed.reduce((sum, e) => sum + (e.tokens?.input || 0), 0);
  const outputTokens = completed.reduce((sum, e) => sum + (e.tokens?.output || 0), 0);
  const cost = completed.reduce((sum, e) => sum + (e.costUsd || 0), 0);
  const rec = {
    date: today,
    replies,
    inputTokens,
    outputTokens,
    cost: Math.round(cost * 1e6) / 1e6,
  };
  fs.writeFileSync(
    path.join(outDir, "sandbox", "usage", `${sandboxIdFor(user.userId)}.json`),
    JSON.stringify(rec, null, 2) + "\n",
  );
}

// 心跳（当前时间；不带 pid，演示模式不因进程检查判死）
fs.writeFileSync(
  path.join(outDir, "telemetry", "heartbeat.json"),
  JSON.stringify(
    {
      ts: new Date().toISOString(),
      uptimeSec: 3600,
      lastPollAt: new Date().toISOString(),
      model: LOCAL_MODEL,
      sandboxMode: true,
      version: "0.1.0",
    },
    null,
    2,
  ) + "\n",
);

// 旧版被拒日志（与事件里的 message_blocked 去重合并）
fs.writeFileSync(
  path.join(outDir, "rejected-users.log"),
  Array.from({ length: Math.max(blockedCount, 1) }, (_, i) =>
    `${new Date(Date.now() - i * 3600000).toISOString()}\t${blockedUser}\n`,
  ).join(""),
);

// 一条审计记录：把 3 号用户的内网策略从 gateway 改成 open（演示改前/改后）
const auditMonth = `${new Date().getFullYear()}-${pad2(new Date().getMonth() + 1)}`;
const auditEntry = {
  ts: makeDate(Math.min(2, days - 1), 16, 30, 0).toISOString(),
  actor: "local-admin",
  action: "user_policy_updated",
  userId: users[2].userId,
  before: { allowed: true, tier: "sandbox", network: "gateway", dailyReplies: 30, dailyTokens: 100000, effectiveMode: "sandbox" },
  after: { allowed: true, tier: "sandbox", network: "open", dailyReplies: 30, dailyTokens: 100000, effectiveMode: "sandbox" },
  patch: { network: "open" },
  sourceIp: "127.0.0.1",
};
fs.writeFileSync(
  path.join(outDir, "telemetry", `admin-audit-${auditMonth}.jsonl`),
  JSON.stringify(auditEntry) + "\n",
);

console.log(`演示数据已生成：${outDir}`);
console.log(`  用户 ${users.length} 个（另有 1 个未授权账号）、事件 ${events.length} 条、跨度 ${days} 天`);
console.log(`启动后台：`);
console.log(
  `  set WEIXIN_CLAUDE_BOT_HOME=${outDir} && set SANDBOX_DIR=${path.join(outDir, "sandbox")} && node admin/server.mjs`,
);
