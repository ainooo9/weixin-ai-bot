import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDeletionPreview,
  deleteUser,
  deleteUserAccess,
} from "../lib/user-delete.mjs";
import { computeSandboxId } from "../lib/sandbox-id.mjs";
import { assertNoSymlinkAncestors, moveToTrash } from "../lib/path-safety.mjs";

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function auditLines(root) {
  const dir = path.join(root, "telemetry");
  if (!fs.existsSync(dir)) return [];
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

function fakeDocker(containers, { failList = false, failRemove = false } = {}) {
  const calls = [];
  let live = containers.map((item) => ({ ...item }));
  const run = async (args) => {
    calls.push([...args]);
    if (args[0] === "ps") {
      if (failList) return { status: 1, stdout: "", stderr: "docker daemon unavailable" };
      return {
        status: 0,
        stdout: live.map((item) => `${item.id}\t${item.name}\t${item.status}`).join("\n"),
        stderr: "",
      };
    }
    if (args[0] === "rm") {
      if (failRemove) return { status: 1, stdout: "", stderr: "remove failed" };
      const id = args[2];
      live = live.filter((item) => item.id !== id);
      return { status: 0, stdout: id, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected docker call" };
  };
  return {
    run,
    calls,
    get live() {
      return live;
    },
  };
}

function makeState(options = {}) {
  const {
    allowedUsers = ["u1", "u2"],
    trustedUsers = [],
    identityAliases = {},
    credentials = { userId: "owner@im.wechat", accountId: "acc-main", botToken: "MAIN_TOKEN" },
    accounts = [],
    heartbeat = { ts: "2026-10-31T03:00:00.000Z", pid: 100 },
    userMap = {},
    withDirs = true,
    runDocker,
  } = options;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-delete-"));
  const sandboxDir = path.join(root, "sandbox");
  const telemetryDir = path.join(root, "telemetry");
  fs.mkdirSync(telemetryDir, { recursive: true });
  fs.mkdirSync(path.join(sandboxDir, "users", ".homes"), { recursive: true });
  fs.mkdirSync(path.join(sandboxDir, "users", ".sessions"), { recursive: true });
  fs.mkdirSync(path.join(sandboxDir, "usage"), { recursive: true });

  const configPath = path.join(root, "config.json");
  const userMapPath = path.join(root, "user-map.json");
  const accountsPath = path.join(root, "accounts.json");
  const credentialsPath = path.join(root, "credentials.json");
  const heartbeatPath = path.join(telemetryDir, "heartbeat.json");
  const profilesPath = path.join(root, "user-profiles.json");
  const deletedUsersPath = path.join(root, "deleted-users.json");

  writeJson(configPath, {
    allowedUsers,
    trustedUsers,
    userPolicies: Object.fromEntries(
      allowedUsers.map((id) => [
        id,
        { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
      ]),
    ),
    defaultPolicy: { tier: "sandbox", network: "gateway", dailyReplies: 100, dailyTokens: 500000 },
    sandboxMode: true,
    identityAliases,
  });
  writeJson(userMapPath, userMap);
  writeJson(accountsPath, accounts);
  writeJson(credentialsPath, credentials);
  writeJson(heartbeatPath, heartbeat);

  if (withDirs) {
    const sid = computeSandboxId("u1");
    fs.mkdirSync(path.join(sandboxDir, "users", sid), { recursive: true });
    fs.writeFileSync(path.join(sandboxDir, "users", sid, "data.txt"), "workspace", "utf8");
    fs.mkdirSync(path.join(sandboxDir, "users", ".homes", sid), { recursive: true });
    fs.writeFileSync(path.join(sandboxDir, "users", ".homes", sid, "home.txt"), "home", "utf8");
    fs.writeFileSync(path.join(sandboxDir, "users", ".sessions", `${sid}.json`), "{}", "utf8");
    fs.writeFileSync(path.join(sandboxDir, "usage", `${sid}.json`), "{}", "utf8");
  }

  const ctx = {
    stateDir: root,
    sandboxDir,
    telemetryDir,
    configPath,
    userMapPath,
    profilesPath,
    deletedUsersPath,
    accountsPath,
    credentialsPath,
    heartbeatPath,
    runDocker: runDocker || fakeDocker([]).run,
    now: () => new Date("2026-10-31T04:00:00.000Z"),
  };

  return { root, sandboxDir, configPath, userMapPath, accountsPath, deletedUsersPath, ctx };
}

test("path safety：分类根目录被替换为 junction 时拒绝删除目标", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-path-safety-"));
  const sandboxDir = path.join(root, "sandbox");
  const outside = path.join(root, "outside");
  const usersRoot = path.join(sandboxDir, "users");
  const sid = computeSandboxId("u1");
  const target = path.join(usersRoot, sid);
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(sandboxDir, { recursive: true });
  try {
    fs.symlinkSync(outside, usersRoot, "junction");
  } catch (err) {
    t.skip(`当前环境无法创建 junction：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  fs.mkdirSync(target, { recursive: true });
  t.after(() => {
    try {
      fs.unlinkSync(usersRoot);
    } catch {
      /* 已清理 */
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.throws(
    () =>
      assertNoSymlinkAncestors(target, usersRoot, "workspace 路径", {
        boundary: sandboxDir,
      }),
    /符号链接\/junction/,
  );
});

test("path safety：.trash 被替换为外部 junction 时拒绝移动且保留原目录", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-trash-safety-"));
  const sandboxDir = path.join(root, "sandbox");
  const usersRoot = path.join(sandboxDir, "users");
  const outside = path.join(root, "outside");
  const sid = computeSandboxId("u1");
  const target = path.join(usersRoot, sid);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "keep.txt"), "keep", "utf8");
  fs.mkdirSync(outside, { recursive: true });
  const trashRoot = path.join(sandboxDir, ".trash");
  try {
    fs.symlinkSync(outside, trashRoot, "junction");
  } catch (err) {
    t.skip(`当前环境无法创建 junction：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  t.after(() => {
    try {
      fs.unlinkSync(trashRoot);
    } catch {
      /* 已清理 */
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.throws(
    () => moveToTrash(target, { sandboxDir, sandboxId: sid, kind: "workspace", root: usersRoot }),
    /符号链接\/junction|回收站/,
  );
  // 拒绝必须发生在 rename 之前：原目录和文件原地保留，外部目录没有被写入。
  assert.equal(fs.existsSync(path.join(target, "keep.txt")), true);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("deletion preview：容器、路径、归属账号、共享与 blockers", async () => {  const sid = computeSandboxId("u1");
  const docker = fakeDocker([
    { id: "aaaaaaaaaaaa", name: `claude-u-${sid}-abc`, status: "Up 2 minutes" },
  ]);
  const state = makeState({
    identityAliases: { inbound: "u1", u1: "shared-target" },
    accounts: [
      { userId: "u1", accountId: "acc-1", botToken: "TOKEN_ONE", savedAt: "2026-10-01" },
      { userId: "u2", accountId: "acc-2", botToken: "TOKEN_TWO", savedAt: "2026-10-02" },
    ],
    runDocker: docker.run,
  });

  const preview = await buildDeletionPreview("u1", state.ctx);
  assert.equal(preview.ownSandboxId, sid);
  assert.equal(preview.runtimeSandboxId, computeSandboxId("shared-target"));
  assert.equal(preview.sharedWithActor, true);
  assert.deepEqual(preview.ownedAccountIds, ["acc-1"]);
  assert.equal(preview.containerCount, 1);
  assert.equal(preview.dockerAvailable, true);
  assert.equal(preview.paths.length, 4);
  assert.ok(preview.paths.every((item) => item.exists));
  assert.ok(preview.inboundAliasIds.includes("inbound"));
  assert.ok(preview.purgeBlockers.some((text) => text.includes("共享")));
  assert.ok(preview.warnings.some((text) => text.includes("共享数据")));
  assert.equal(JSON.stringify(preview).includes("TOKEN_ONE"), false);
  assert.equal(docker.calls[0][0], "ps");
  assert.ok(docker.calls[0].includes(`name=^claude-u-${sid}-`));
});

test("deleteUserAccess：移除权限与双向别名，保留账号和沙箱", async () => {
  const state = makeState({
    identityAliases: { u1: "shared-target", inbound: "u1" },
    trustedUsers: ["u1"],
    accounts: [{ userId: "u1", accountId: "acc-1", botToken: "TOKEN_ONE" }],
  });

  const result = await deleteUserAccess("u1", { ...state.ctx, now: state.ctx.now() });
  assert.equal(result.changed, true);
  assert.equal(result.removedAliases, 2);

  const config = readJson(state.configPath);
  assert.deepEqual(config.allowedUsers, ["u2"]);
  assert.deepEqual(config.trustedUsers, []);
  assert.equal(config.userPolicies.u1, undefined);
  assert.deepEqual(config.identityAliases, {});
  assert.equal(readJson(state.accountsPath).length, 1);
  assert.ok(fs.existsSync(path.join(state.sandboxDir, "users", computeSandboxId("u1"))));
  assert.ok(auditLines(state.root).some((entry) => entry.action === "user_access_removed"));
});

test("deleteUser：confirm 不匹配时拒绝，且不写删除审计", async () => {
  const state = makeState();
  await assert.rejects(deleteUser("u1", { confirm: "wrong" }, state.ctx), /确认内容不匹配/);
  assert.equal(
    auditLines(state.root).some((entry) => entry.action === "user_delete_requested"),
    false,
  );
  assert.equal(readJson(state.configPath).allowedUsers.includes("u1"), true);
});

test("deleteUser：彻底删除权限、账号、映射、容器、四类路径与本地状态", async () => {
  const sid = computeSandboxId("u1");
  const decoySid = computeSandboxId("someone-else");
  const docker = fakeDocker([
    { id: "aaaaaaaaaaaa", name: `claude-u-${sid}-one`, status: "Up" },
    { id: "bbbbbbbbbbbb", name: `claude-u-${sid}-two`, status: "Exited" },
  ]);
  const state = makeState({
    userMap: { u1: decoySid },
    accounts: [
      { userId: "u1", accountId: "acc-1", botToken: "TOKEN_ONE", savedAt: "2026-10-01" },
      { userId: "u2", accountId: "acc-2", botToken: "TOKEN_TWO", savedAt: "2026-10-02" },
    ],
    runDocker: docker.run,
  });
  fs.writeFileSync(
    path.join(state.root, "session-ids.json"),
    JSON.stringify({ u1: "session-1", u2: "session-2" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(state.root, "context-tokens.json"),
    JSON.stringify({ u1: { tokens: 1 }, u2: { tokens: 2 } }),
    "utf8",
  );
  // 诱饵目录：user-map 指向它，但删除只能按计算出的 sandboxId
  const decoyDir = path.join(state.sandboxDir, "users", decoySid);
  fs.mkdirSync(decoyDir, { recursive: true });
  fs.writeFileSync(path.join(decoyDir, "keep.txt"), "keep", "utf8");

  const result = await deleteUser("u1", { confirm: "u1" }, state.ctx);
  assert.equal(result.partial, false);
  assert.equal(result.removedAliases, 0);
  assert.deepEqual(result.removedAccountIds, ["acc-1"]);
  assert.equal(result.restartRequired, true);
  assert.equal(JSON.stringify(result).includes("TOKEN_ONE"), false);
  assert.equal(JSON.stringify(result).includes("TOKEN_TWO"), false);

  const config = readJson(state.configPath);
  assert.deepEqual(config.allowedUsers, ["u2"]);
  assert.equal(config.userPolicies.u1, undefined);

  const accounts = readJson(state.accountsPath);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].accountId, "acc-2");
  assert.equal(accounts[0].botToken, "TOKEN_TWO");

  assert.equal(Object.prototype.hasOwnProperty.call(readJson(state.userMapPath), "u1"), false);
  assert.ok(fs.existsSync(path.join(decoyDir, "keep.txt")));

  assert.equal(fs.existsSync(path.join(state.sandboxDir, "users", sid)), false);
  assert.equal(fs.existsSync(path.join(state.sandboxDir, "users", ".homes", sid)), false);
  assert.equal(fs.existsSync(path.join(state.sandboxDir, "users", ".sessions", `${sid}.json`)), false);
  assert.equal(fs.existsSync(path.join(state.sandboxDir, "usage", `${sid}.json`)), false);
  assert.deepEqual(fs.readdirSync(path.join(state.sandboxDir, ".trash")), []);
  assert.equal(docker.live.length, 0);
  assert.ok(docker.calls.some((args) => args[0] === "rm" && args[1] === "-f"));

  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.equal(tombstone.cleanup.status, "complete");
  assert.equal(tombstone.restartRequired, true);
  assert.equal(tombstone.heartbeatPidAtDelete, 100);

  assert.deepEqual(readJson(path.join(state.root, "session-ids.json")), { u2: "session-2" });
  assert.deepEqual(readJson(path.join(state.root, "context-tokens.json")), { u2: { tokens: 2 } });

  const audits = auditLines(state.root);
  assert.ok(audits.some((entry) => entry.action === "user_delete_requested"));
  const deleted = audits.find((entry) => entry.action === "user_deleted");
  assert.equal(deleted.status, "complete");
  assert.equal(JSON.stringify(audits).includes("TOKEN_ONE"), false);
});

test("deleteUser：Docker 不可用时返回 partial，保留沙箱目录供重试", async () => {
  const sid = computeSandboxId("u1");
  const docker = fakeDocker([], { failList: true });
  const state = makeState({ runDocker: docker.run });
  const result = await deleteUser("u1", { confirm: "u1" }, state.ctx);

  assert.equal(result.partial, true);
  assert.ok(result.warnings.some((text) => text.includes("Docker")));
  assert.ok(fs.existsSync(path.join(state.sandboxDir, "users", sid)));
  assert.equal(fs.existsSync(path.join(state.sandboxDir, "usage", `${sid}.json`)), true);
  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.equal(tombstone.cleanup.status, "partial");

  const preview = await buildDeletionPreview("u1", state.ctx);
  assert.equal(preview.deleted, true);
  assert.equal(preview.dockerAvailable, false);
});

test("deleteUser：accounts.json 损坏时跳过账号清理，但标记 partial", async () => {
  const state = makeState({
    accounts: [{ userId: "u1", accountId: "acc-1", botToken: "TOKEN_ONE" }],
  });
  fs.writeFileSync(state.accountsPath, "{not json", "utf8");
  const result = await deleteUser("u1", { confirm: "u1" }, state.ctx);
  assert.equal(result.partial, true);
  assert.ok(result.warnings.some((text) => text.includes("accounts.json 损坏")));
  assert.equal(fs.readFileSync(state.accountsPath, "utf8"), "{not json");
  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.equal(tombstone.cleanup.status, "partial");
});

test("deleteUser：预览后新增入站共享会中止且不撤销权限", async () => {
  const state = makeState();
  let mutated = false;
  const runDocker = async (args) => {
    if (args[0] === "ps" && !mutated) {
      mutated = true;
      const config = readJson(state.configPath);
      config.identityAliases = { newcomer: "u1" };
      fs.writeFileSync(state.configPath, JSON.stringify(config, null, 2), "utf8");
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  await assert.rejects(
    deleteUser("u1", { confirm: "u1" }, { ...state.ctx, runDocker }),
    /入站共享/,
  );
  const config = readJson(state.configPath);
  assert.ok(config.allowedUsers.includes("u1"));
  assert.equal(fs.existsSync(state.deletedUsersPath), false);
});

test("deleteUser：归属账号缺少 accountId 时仍从 accounts.json 移除", async () => {
  const state = makeState({
    accounts: [{ userId: "u1" }, { userId: "u2", accountId: "acc-2", botToken: "TOKEN_TWO" }],
  });
  const result = await deleteUser("u1", { confirm: "u1" }, state.ctx);
  assert.equal(result.partial, false);
  assert.deepEqual(result.removedAccountIds, []);
  const accounts = readJson(state.accountsPath);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].accountId, "acc-2");
});

test("deleteUser：重试清理保留旧的账号移除重启要求", async () => {
  const state = makeState({ allowedUsers: ["u1", "u2"] });
  writeJson(state.deletedUsersPath, {
    version: 1,
    users: {
      u1: {
        deletedAt: "2026-10-30T00:00:00.000Z",
        displayName: "离职用户",
        tags: [],
        restartRequired: true,
        heartbeatPidAtDelete: 100,
        cleanup: { status: "partial", removedAccountIds: ["acc-old"] },
      },
    },
  });
  // 首次删除后 Bot 已重启（PID 变化）；重试清理不能把判定锚点改成新进程。
  writeJson(path.join(state.root, "telemetry", "heartbeat.json"), {
    ts: "2026-10-31T05:00:00.000Z",
    pid: 200,
  });

  const result = await deleteUser("u1", { confirm: "离职用户" }, state.ctx);
  assert.equal(result.restartRequired, true);
  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.equal(tombstone.restartRequired, true);
  assert.equal(tombstone.deletedAt, "2026-10-30T00:00:00.000Z");
  assert.equal(tombstone.heartbeatPidAtDelete, 100);
  assert.deepEqual(tombstone.cleanup.removedAccountIds, ["acc-old"]);
  assert.equal(tombstone.cleanup.status, "complete");
});

test("deletion preview：空白名单下重新添加的 tombstone 用户仍阻止彻底删除", async () => {
  const state = makeState({
    allowedUsers: [],
    accounts: [{ userId: "u1", accountId: "acc-1", botToken: "TOKEN_ONE" }],
  });
  writeJson(state.deletedUsersPath, {
    version: 1,
    users: {
      u1: {
        deletedAt: "2026-10-30T00:00:00.000Z",
        displayName: "旧用户",
        restartRequired: false,
        cleanup: { status: "partial", removedAccountIds: [] },
      },
    },
  });

  const preview = await buildDeletionPreview("u1", state.ctx);
  assert.equal(preview.deleted, false);
  assert.equal(preview.previouslyDeleted, true);
  assert.ok(preview.purgeBlockers.some((text) => text.includes("白名单为空")));
  await assert.rejects(
    deleteUser("u1", { confirm: "旧用户" }, state.ctx),
    /白名单为空/,
  );
});

test("deleteUser：重试清理会删除上次 quarantinedPaths", async () => {
  const state = makeState({ allowedUsers: ["u1", "u2"] });
  const batch = path.join(state.sandboxDir, ".trash", "old-batch");
  fs.mkdirSync(path.join(batch, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(batch, "workspace", "left.txt"), "left", "utf8");
  writeJson(state.deletedUsersPath, {
    version: 1,
    users: {
      u1: {
        deletedAt: "2026-10-30T00:00:00.000Z",
        displayName: "旧用户",
        restartRequired: false,
        cleanup: { status: "partial", removedAccountIds: [], quarantinedPaths: [batch] },
      },
    },
  });

  const result = await deleteUser("u1", { confirm: "旧用户" }, state.ctx);
  assert.equal(result.partial, false);
  assert.equal(fs.existsSync(batch), false);
  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.deepEqual(tombstone.cleanup.quarantinedPaths, []);
  assert.equal(tombstone.cleanup.status, "complete");
});

test("deleteUser：越界的 quarantinedPaths 不删除且保持 partial", async () => {
  const state = makeState({ allowedUsers: ["u1", "u2"] });
  const outside = path.join(state.root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep", "utf8");
  writeJson(state.deletedUsersPath, {
    version: 1,
    users: {
      u1: {
        deletedAt: "2026-10-30T00:00:00.000Z",
        displayName: "旧用户",
        restartRequired: false,
        cleanup: { status: "partial", removedAccountIds: [], quarantinedPaths: [outside] },
      },
    },
  });

  const result = await deleteUser("u1", { confirm: "旧用户" }, state.ctx);
  assert.equal(result.partial, true);
  assert.ok(result.warnings.some((text) => text.includes("路径校验失败")));
  assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
  const tombstone = readJson(state.deletedUsersPath).users.u1;
  assert.ok(tombstone.cleanup.quarantinedPaths.includes(outside));
});

test("deleteUser：最终容器清扫 failed 会标记 partial", async () => {
  let psCount = 0;
  const runDocker = async (args) => {
    if (args[0] === "ps") {
      psCount++;
      if (psCount === 4) {
        return { status: 0, stdout: "aaaaaaaaaaaa\tterm-one\tUp", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "rm") return { status: 1, stdout: "", stderr: "locked" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const state = makeState({ runDocker });

  const result = await deleteUser("u1", { confirm: "u1" }, state.ctx);
  assert.equal(result.partial, true);
  assert.ok(result.warnings.some((text) => text.includes("最终容器清理失败")));
});

test("deleteUser：主账号 owner 与最后一个白名单用户被阻止", async () => {
  const owner = makeState({
    allowedUsers: ["u1", "u2"],
    credentials: { userId: "u1", accountId: "acc-main", botToken: "MAIN_TOKEN" },
  });
  const ownerPreview = await buildDeletionPreview("u1", owner.ctx);
  assert.ok(ownerPreview.purgeBlockers.some((text) => text.includes("主账号")));
  await assert.rejects(deleteUser("u1", { confirm: "u1" }, owner.ctx), /主账号/);

  const last = makeState({ allowedUsers: ["u1"] });
  const lastPreview = await buildDeletionPreview("u1", last.ctx);
  assert.ok(lastPreview.purgeBlockers.some((text) => text.includes("最后一个白名单")));
  await assert.rejects(deleteUser("u1", { confirm: "u1" }, last.ctx), /最后一个白名单/);
});
