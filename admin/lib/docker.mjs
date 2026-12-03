/**
 * Docker 容器枚举与删除（仅用户沙箱容器）。
 *
 * 命名规则（src/../launcher.mjs）：claude-u-<sandboxId>-<base36 时间戳>
 * 没有 label、没有 named volume；正常 --rm，--keep 会留下停止容器。
 *
 * 所有命令都用参数数组调用，绝不拼接 shell；测试可注入 runDocker。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertValidSandboxId } from "./path-safety.mjs";

const execFileAsync = promisify(execFile);
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/;

export class DockerError extends Error {
  constructor(message) {
    super(message);
    this.name = "DockerError";
  }
}

/** 默认 runner：返回 {status, stdout, stderr}，不抛异常。 */
export async function defaultRunDocker(args, { timeout = 5000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      encoding: "utf8",
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { status: 0, stdout: stdout || "", stderr: stderr || "" };
  } catch (err) {
    const status = typeof err?.code === "number" ? err.code : 1;
    return {
      status,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : err instanceof Error ? err.message : String(err),
    };
  }
}

function containerFilter(sandboxId) {
  assertValidSandboxId(sandboxId);
  return `name=^claude-u-${sandboxId}-`;
}

/** 列出某个 sandboxId 的运行中和已停止容器。 */
export async function listUserContainers(sandboxId, runDocker = defaultRunDocker) {
  const filter = containerFilter(sandboxId);
  const result = await runDocker([
    "ps",
    "-a",
    "--filter",
    filter,
    "--format",
    "{{.ID}}\t{{.Names}}\t{{.Status}}",
  ]);
  if (!result || result.status !== 0) {
    const detail = String(result?.stderr || "").trim().slice(0, 300);
    throw new DockerError(`Docker 不可用或查询失败${detail ? `：${detail}` : ""}`);
  }
  const containers = [];
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [id, name = "", status = ""] = line.split("\t");
    if (!CONTAINER_ID_RE.test(id)) continue;
    containers.push({ id, name, status });
  }
  return containers;
}

/**
 * 删除容器；返回 {removed, failed, remaining}。
 * 删除后再查一次，只有最终列表为空才算彻底删掉。
 */
export async function removeUserContainers(sandboxId, runDocker = defaultRunDocker) {
  assertValidSandboxId(sandboxId);
  const before = await listUserContainers(sandboxId, runDocker);
  const removed = [];
  const failed = [];
  for (const container of before) {
    if (!CONTAINER_ID_RE.test(container.id)) {
      failed.push({ id: container.id, error: "容器 ID 格式不合法" });
      continue;
    }
    const result = await runDocker(["rm", "-f", container.id]);
    if (result && result.status === 0) {
      removed.push(container);
    } else {
      failed.push({
        id: container.id,
        name: container.name,
        error: String(result?.stderr || "").trim().slice(0, 300) || "docker rm 失败",
      });
    }
  }

  let remaining = [];
  try {
    remaining = await listUserContainers(sandboxId, runDocker);
  } catch (err) {
    failed.push({ id: "list-after-remove", error: err instanceof Error ? err.message : String(err) });
  }
  return { removed, failed, remaining };
}
