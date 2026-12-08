import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SANDBOX_MODULE = pathToFileURL(
  path.resolve("src/claude/sandbox.ts"),
).href;

function writeFakeLauncher(body: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-warmup-"));
  const file = path.join(dir, "fake-launcher.mjs");
  fs.writeFileSync(file, body, "utf8");
  return { dir, file };
}

/** 每个用例用不同的 query 绕过 ESM 缓存，确保重新读取 SANDBOX_LAUNCHER。 */
async function importSandboxWith(file: string, tag: string) {
  const old = process.env.SANDBOX_LAUNCHER;
  process.env.SANDBOX_LAUNCHER = file;
  try {
    return await import(`${SANDBOX_MODULE}?${tag}`);
  } finally {
    if (old === undefined) delete process.env.SANDBOX_LAUNCHER;
    else process.env.SANDBOX_LAUNCHER = old;
  }
}

test("warmupSandbox 透传 launcher 的预热结果", async () => {
  const { dir, file } = writeFakeLauncher(`
    export async function askSandbox() {
      return { text: "", durationMs: 0, exitCode: 0, stderr: "" };
    }
    export function resetSandbox() {}
    export async function warmupSandbox(opts) {
      return {
        ok: true,
        docker: true,
        gateway: true,
        waitedMs: 1,
        reason: "opts:" + JSON.stringify(opts),
      };
    }
  `);
  try {
    const mod = await importSandboxWith(file, `warmup=${Date.now()}`);
    const result = await mod.warmupSandbox({ waitMs: 1234 });
    assert.deepEqual(result, {
      ok: true,
      docker: true,
      gateway: true,
      waitedMs: 1,
      reason: 'opts:{"waitMs":1234}',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("旧版 launcher 没有 warmupSandbox 时跳过预热", async () => {
  const { dir, file } = writeFakeLauncher(`
    export async function askSandbox() {
      return { text: "", durationMs: 0, exitCode: 0, stderr: "" };
    }
    export function resetSandbox() {}
  `);
  try {
    const mod = await importSandboxWith(file, `nowarm=${Date.now()}`);
    const result = await mod.warmupSandbox();
    assert.deepEqual(result, { ok: true, reason: "旧版启动器，跳过预热" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("设置 SKIP_DOCKER_WARMUP=1 时跳过预热且不调用 launcher", async () => {
  const { dir, file } = writeFakeLauncher(`
    export async function warmupSandbox() {
      throw new Error("不应该调用 launcher.warmupSandbox");
    }
  `);
  const oldSkip = process.env.SKIP_DOCKER_WARMUP;
  process.env.SKIP_DOCKER_WARMUP = "1";
  try {
    const mod = await importSandboxWith(file, `skip=${Date.now()}`);
    const result = await mod.warmupSandbox({ waitMs: 5000 });
    assert.deepEqual(result, {
      ok: false,
      docker: false,
      gateway: false,
      waitedMs: 0,
      reason: "已设置 SKIP_DOCKER_WARMUP，跳过 Docker 预热",
    });
  } finally {
    if (oldSkip === undefined) delete process.env.SKIP_DOCKER_WARMUP;
    else process.env.SKIP_DOCKER_WARMUP = oldSkip;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldWarmupDockerSandbox 仅在真正有 Docker 沙箱用户时返回 true", async () => {
  const { dir, file } = writeFakeLauncher(`export function resetSandbox() {}`);
  try {
    const mod = await importSandboxWith(file, `need=${Date.now()}`);
    assert.equal(mod.shouldWarmupDockerSandbox({ sandboxMode: false }, {}), false);
    assert.equal(
      mod.shouldWarmupDockerSandbox(
        { sandboxMode: true, allowedUsers: ["u1"], trustedUsers: ["u1"] },
        {},
      ),
      false,
    );
    assert.equal(
      mod.shouldWarmupDockerSandbox(
        {
          sandboxMode: true,
          allowedUsers: ["u1", "u2"],
          trustedUsers: ["u1"],
          userPolicies: { u2: { backend: "antigravity" } },
        },
        {},
      ),
      false,
    );
    assert.equal(
      mod.shouldWarmupDockerSandbox(
        {
          sandboxMode: true,
          allowedUsers: ["u1", "u2"],
          trustedUsers: ["u1"],
          defaultPolicy: { backend: "openai-api" },
        },
        {},
      ),
      false,
    );
    assert.equal(
      mod.shouldWarmupDockerSandbox(
        {
          sandboxMode: true,
          allowedUsers: ["u1", "u2"],
          trustedUsers: ["u1"],
          userPolicies: { u2: { tier: "sandbox" } },
        },
        {},
      ),
      true,
    );
    assert.equal(
      mod.shouldWarmupDockerSandbox(
        {
          sandboxMode: true,
          allowedUsers: ["u1", "u2"],
          trustedUsers: ["u1"],
          userPolicies: { u2: { tier: "sandbox" } },
        },
        { SKIP_DOCKER_WARMUP: "1" },
      ),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
