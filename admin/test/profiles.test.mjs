import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDisplayNameMap,
  getTombstone,
  patchTombstone,
  readDeletedUsers,
  readDisplayNameMap,
  readProfiles,
  resolveDisplayName,
  sanitizeDisplayName,
  saveTombstone,
  updateUserProfile,
  validateProfilePatch,
} from "../lib/profiles.mjs";

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-profiles-"));
  fs.mkdirSync(path.join(root, "telemetry"), { recursive: true });
  return root;
}

function profileOpts(root) {
  return {
    stateDir: root,
    profilesPath: path.join(root, "user-profiles.json"),
    deletedUsersPath: path.join(root, "deleted-users.json"),
    telemetryDir: path.join(root, "telemetry"),
    now: new Date("2026-10-31T03:00:00.000Z"),
  };
}

function auditLines(root) {
  const dir = path.join(root, "telemetry");
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith("admin-audit-") && name.endsWith(".jsonl"))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
}

test("validateProfilePatch：trim、tags 去重，拒绝未知字段/控制字符/超长", () => {
  const patch = validateProfilePatch({
    displayName: "  张三  ",
    note: "市场部试用\n第二行",
    tags: ["市场部", " 试用 ", "市场部", ""],
  });
  assert.deepEqual(patch, {
    displayName: "张三",
    note: "市场部试用\n第二行",
    tags: ["市场部", "试用"],
  });

  assert.throws(() => validateProfilePatch({ allowed: true }), /不支持的字段/);
  assert.throws(() => validateProfilePatch({ displayName: "a\u0007b" }), /控制字符/);
  assert.throws(() => validateProfilePatch({ displayName: "x".repeat(41) }), /最多 40/);
  assert.throws(() => validateProfilePatch({ tags: "市场部" }), /标签必须是数组/);
  assert.throws(
    () => validateProfilePatch({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }),
    /最多 10 个/,
  );
});

test("备注名解析：资料优先、tombstone 回退、清理控制字符与超长", () => {
  assert.equal(resolveDisplayName({ displayName: " 张三 " }, { displayName: "王五" }), "张三");
  assert.equal(resolveDisplayName({ displayName: "   " }, { displayName: " 王五 " }), "王五");
  assert.equal(resolveDisplayName(null, { displayName: "王五" }), "王五");
  assert.equal(resolveDisplayName({ displayName: 123 }, null), "");
  assert.equal(sanitizeDisplayName(" 张\u0007三\n "), "张三");
  assert.equal(Array.from(sanitizeDisplayName("x".repeat(50))).length, 40);
  assert.equal(sanitizeDisplayName(null), "");
});

test("buildDisplayNameMap：profile 优先、tombstone 补空、空名忽略", () => {
  const map = buildDisplayNameMap(
    {
      version: 1,
      users: {
        u1: { displayName: " 张三 " },
        u2: { displayName: "   " },
        u3: null,
      },
    },
    {
      version: 1,
      users: {
        u2: { displayName: "李四" },
        u3: { displayName: "王五" },
        u4: { displayName: "" },
      },
    },
  );
  assert.equal(Object.getPrototypeOf(map), null);
  assert.deepEqual({ ...map }, { u1: "张三", u2: "李四", u3: "王五" });
});

test("readDisplayNameMap：读取临时资料文件；缺失/损坏时返回空 map", () => {
  const root = tempRoot();
  const opts = profileOpts(root);
  fs.writeFileSync(
    opts.profilesPath,
    JSON.stringify({ version: 1, users: { u1: { displayName: " 张三\u0007 " } } }),
    "utf8",
  );
  fs.writeFileSync(
    opts.deletedUsersPath,
    JSON.stringify({ version: 1, users: { u2: { displayName: "李四" } } }),
    "utf8",
  );
  assert.deepEqual({ ...readDisplayNameMap(opts) }, { u1: "张三", u2: "李四" });

  fs.writeFileSync(opts.profilesPath, "{bad json", "utf8");
  fs.writeFileSync(opts.deletedUsersPath, "[]", "utf8");
  assert.deepEqual({ ...readDisplayNameMap(opts) }, {});
});

test("updateUserProfile：写盘、备份与审计先行，无变化不写", async () => {
  const root = tempRoot();
  const opts = profileOpts(root);
  const result = await updateUserProfile("u1@im.wechat", {
    displayName: "张三",
    note: "市场部试用",
    tags: ["市场部", "试用"],
  }, opts);

  assert.equal(result.changed, true);
  const store = readProfiles(opts.profilesPath);
  assert.equal(store.users["u1@im.wechat"].displayName, "张三");
  assert.deepEqual(store.users["u1@im.wechat"].tags, ["市场部", "试用"]);

  const audits = auditLines(root);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "user_profile_updated");
  assert.equal(audits[0].after.displayName, "张三");

  const again = await updateUserProfile("u1@im.wechat", { displayName: "张三" }, opts);
  assert.equal(again.changed, false);
  assert.equal(auditLines(root).length, 1);
});

test("updateUserProfile：清空全部字段会删除该用户 profile key", async () => {
  const root = tempRoot();
  const opts = profileOpts(root);
  await updateUserProfile("u2", { displayName: "李四", tags: ["测试"] }, opts);
  const cleared = await updateUserProfile("u2", { displayName: "", note: "", tags: [] }, opts);
  assert.equal(cleared.changed, true);
  assert.equal(readProfiles(opts.profilesPath).users.u2, undefined);
});

test("updateUserProfile：损坏的 user-profiles.json 拒绝覆盖，审计不追加", async () => {
  const root = tempRoot();
  const opts = profileOpts(root);
  fs.writeFileSync(opts.profilesPath, "{not json", "utf8");
  await assert.rejects(
    updateUserProfile("u1", { displayName: "张三" }, opts),
    /user-profiles\.json/,
  );
  assert.equal(fs.readFileSync(opts.profilesPath, "utf8"), "{not json");
  assert.equal(auditLines(root).length, 0);
});

test("tombstone：保存与局部更新保留 cleanup 其他字段", async () => {
  const root = tempRoot();
  const opts = profileOpts(root);
  await saveTombstone(
    "u3",
    {
      deletedAt: "2026-10-31T03:00:00.000Z",
      displayName: "王五",
      cleanup: { status: "in_progress", removedAccountIds: ["acc-1"] },
    },
    opts,
  );
  await patchTombstone("u3", { restartRequired: true, cleanup: { status: "partial" } }, opts);
  const tombstone = getTombstone("u3", opts);
  assert.equal(tombstone.cleanup.status, "partial");
  assert.deepEqual(tombstone.cleanup.removedAccountIds, ["acc-1"]);
  assert.equal(tombstone.restartRequired, true);
  assert.equal(readDeletedUsers(opts.deletedUsersPath).users.u3.displayName, "王五");
});

test("readProfiles：文件损坏时容错读取返回空 store", () => {
  const root = tempRoot();
  const file = path.join(root, "user-profiles.json");
  fs.writeFileSync(file, "[]", "utf8");
  assert.deepEqual(readProfiles(file), { version: 1, users: {} });
});
