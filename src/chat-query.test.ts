import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canUseChatQuery,
  formatChatQueryResult,
  parseChatQuery,
  parseChatQueryFollowUp,
} from "./chat-query.js";

const config = {
  defaultLimit: 20,
  maxLimit: 50,
};

test("没指定联系人时返回空名字", () => {
  assert.deepEqual(parseChatQuery("查聊天", config), {
    contact: "",
    limit: 20,
  });
});

test("解析联系人和条数", () => {
  assert.deepEqual(parseChatQuery("查聊天 张三 30", config), {
    contact: "张三",
    limit: 30,
  });
});

test("解析最近多少条聊天", () => {
  assert.deepEqual(parseChatQuery("查聊天 张三 最近20条聊天", config), {
    contact: "张三",
    limit: 20,
  });
});

test("条数不超过上限", () => {
  assert.deepEqual(parseChatQuery("查聊天 张三 999", config), {
    contact: "张三",
    limit: 50,
  });
});

test("普通消息不触发查询", () => {
  assert.equal(parseChatQuery("你好", config), null);
});

test("带“消息”的普通提问不触发聊天查询", () => {
  assert.equal(
    parseChatQuery("你只能查到文字消息吗？视频消息看不到吗", config),
    null,
  );
  assert.equal(
    parseChatQuery(
      "我是说，你查聊天记录只能查得到文字聊天记录吗？文字消息能不能查得到我开视频的一些记录",
      config,
    ),
    null,
  );
  assert.equal(parseChatQuery("看看这个消息", config), null);
});

test("自然说法：帮我查一下和某人的近十条聊天记录", () => {
  assert.deepEqual(parseChatQuery("帮我查一下和张三的近十条聊天记录", config), {
    contact: "张三",
    limit: 10,
  });
});

test("自然说法：你帮我看一下，我跟某人近十条聊天记录的内容是什么", () => {
  assert.deepEqual(
    parseChatQuery("你帮我看一下，我跟李四近10条聊天记录的内容是什么？", config),
    {
      contact: "李四",
      limit: 10,
    },
  );
});

test("自然说法：帮我查一下和谁谁谁的近十条聊天记录", () => {
  assert.deepEqual(parseChatQuery("帮我查一下和谁谁谁的近十条聊天记录", config), {
    contact: "谁谁谁",
    limit: 10,
  });
});

test("自然说法：看看我和某人最近的聊天记录", () => {
  assert.deepEqual(parseChatQuery("看看我和张三最近的聊天记录", config), {
    contact: "张三",
    limit: 20,
  });
});

test("自然说法：帮我查一下聊天记录要追问", () => {
  assert.deepEqual(parseChatQuery("帮我查一下聊天记录", config), {
    contact: "",
    limit: 20,
  });
});

test("追问后只回名字", () => {
  assert.deepEqual(parseChatQueryFollowUp("王小明", 20, config), {
    contact: "王小明",
    limit: 20,
  });
});

test("追问后回名字和条数", () => {
  assert.deepEqual(parseChatQueryFollowUp("王小明 30", 20, config), {
    contact: "王小明",
    limit: 30,
  });
});

test("追问后回近十条", () => {
  assert.deepEqual(parseChatQueryFollowUp("王小明 近十条", 20, config), {
    contact: "王小明",
    limit: 10,
  });
});

test("追问后回最近的条数", () => {
  assert.deepEqual(parseChatQueryFollowUp("王小明 最近20条聊天", 20, config), {
    contact: "王小明",
    limit: 20,
  });
});

test("追问后只回数字仍算没指定人", () => {
  assert.deepEqual(parseChatQueryFollowUp("20", 20, config), {
    contact: "",
    limit: 20,
  });
});

test("格式化结果不使用 Markdown", () => {
  const text = formatChatQueryResult(
    {
      ok: true,
      contact: "张三",
      limit: 2,
      count: 1,
      messages: [
        { time: "2026-11-01 01:43", sender: "张三", content: "你好" },
      ],
    },
    { contact: "张三", limit: 2 },
  );
  assert.match(text, /张三最近 2 条文本消息/);
  assert.match(text, /2026-11-01 01:43 张三：你好/);
  assert.doesNotMatch(text, /\*\*|##|`/);
});

test("直连账号默认可以使用聊天查询，不需要额外名单", () => {
  assert.equal(
    canUseChatQuery({ enabled: true, isTrusted: true, useSandbox: false }),
    true,
  );
});

test("非直连账号不能使用聊天查询", () => {
  assert.equal(
    canUseChatQuery({ enabled: true, isTrusted: false, useSandbox: false }),
    false,
  );
});

test("沙箱账号即使被标成直连也不能使用聊天查询", () => {
  assert.equal(
    canUseChatQuery({ enabled: true, isTrusted: true, useSandbox: true }),
    false,
  );
});

test("聊天查询总开关关闭时，谁都不能用", () => {
  assert.equal(
    canUseChatQuery({ enabled: false, isTrusted: true, useSandbox: false }),
    false,
  );
});
