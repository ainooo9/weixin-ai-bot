/**
 * 沙箱路径安全：ID 校验、路径包含、symlink/junction 拒绝、.trash 移动。
 *
 * 删除是后台唯一会递归删目录的操作，所有路径必须先经过这里：
 *   - 只接受 wx_[0-9a-f]{16}
 *   - 目标必须严格位于对应根目录之下
 *   - 从根到目标的每一级已存在祖先都不能是符号链接/junction
 *   - 先移到 .trash，再递归删除；失败不静默
 */
import fs from "node:fs";
import path from "node:path";

export const SANDBOX_ID_RE = /^wx_[0-9a-f]{16}$/;

export function isValidSandboxId(id) {
  return typeof id === "string" && SANDBOX_ID_RE.test(id);
}

export function assertValidSandboxId(id) {
  if (!isValidSandboxId(id)) {
    throw new Error(`沙箱 ID 不合法：${String(id)}`);
  }
}

function comparable(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** child 是否严格位于 parent 之下（不含 parent 本身）。 */
export function isPathInside(child, parent) {
  const c = comparable(child);
  const p = comparable(parent);
  const rel = path.relative(p, c);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assertPathInside(child, parent, label = "路径") {
  if (!isPathInside(child, parent)) {
    throw new Error(`${label}越界：${child} 不在 ${parent} 之下`);
  }
}

/**
 * 从 boundary（默认 root）到 target 的每一级已存在路径都检查 lstat；
 * 遇到符号链接/junction 直接拒绝。目标存在时再用 realpath 校验一次，
 * 防止 Windows 短路径/大小写/联接绕过。
 *
 * 删除场景必须传 boundary = SANDBOX_DIR：否则 users/usage 分类根目录
 * 自身被替换成 junction 时，realpath 两边会一起指向外部而通过校验。
 */
export function assertNoSymlinkAncestors(target, root, label = "路径", { boundary = root } = {}) {
  const boundaryAbs = path.resolve(boundary);
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(target);
  if (comparable(rootAbs) !== comparable(boundaryAbs)) {
    assertPathInside(rootAbs, boundaryAbs, `${label} 根`);
  }
  assertPathInside(targetAbs, rootAbs, label);

  const rel = path.relative(boundaryAbs, targetAbs);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = boundaryAbs;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw new Error(`检查路径 ${current} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`${label}包含符号链接/junction，已拒绝：${current}`);
    }
  }

  if (fs.existsSync(targetAbs)) {
    const realTarget = fs.realpathSync.native(targetAbs);
    const realBoundary = fs.realpathSync.native(boundaryAbs);
    assertPathInside(realTarget, realBoundary, `${label}（真实路径）`);
  }
}

/**
 * 返回某个 sandboxId 对应的四个固定清理目标。
 * sandboxId 必须已校验；每个目标都做包含关系与 symlink 祖先检查。
 */
export function resolveSandboxTargets(sandboxDir, sandboxId) {
  assertValidSandboxId(sandboxId);
  const usersRoot = path.join(sandboxDir, "users");
  const homesRoot = path.join(usersRoot, ".homes");
  const sessionsRoot = path.join(usersRoot, ".sessions");
  const usageRoot = path.join(sandboxDir, "usage");

  const targets = [
    { kind: "workspace", root: usersRoot, path: path.join(usersRoot, sandboxId) },
    { kind: "home", root: homesRoot, path: path.join(homesRoot, sandboxId) },
    { kind: "session", root: sessionsRoot, path: path.join(sessionsRoot, `${sandboxId}.json`) },
    { kind: "usage", root: usageRoot, path: path.join(usageRoot, `${sandboxId}.json`) },
  ];

  for (const item of targets) {
    assertPathInside(item.path, item.root, `${item.kind} 路径`);
    assertNoSymlinkAncestors(item.path, item.root, `${item.kind} 路径`, {
      boundary: sandboxDir,
    });
  }
  return targets;
}

function stampOf(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, "-");
}

function trashRootOf(sandboxDir) {
  const root = path.join(sandboxDir, ".trash");
  if (!fs.existsSync(root)) {
    try {
      // 非递归创建：父目录 SandboxDir 必须已存在，避免顺手创建意外层级。
      fs.mkdirSync(root);
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
  }
  assertNoSymlinkAncestors(root, sandboxDir, ".trash");
  assertTrashRootRealPath(root, sandboxDir);
  return root;
}

/** 真实路径包含校验：用于 rename 之后确认没有跨出 .trash。 */
function assertRealPathInside(target, root, label) {
  const realTarget = fs.realpathSync.native(target);
  const realRoot = fs.realpathSync.native(root);
  assertPathInside(realTarget, realRoot, `${label}（真实路径）`);
}

/** .trash 的真实父目录必须是 SANDBOX_DIR，防止整个 .trash 被换成外部 junction。 */
function assertTrashRootRealPath(trashRoot, sandboxDir) {
  const realSandbox = fs.realpathSync.native(sandboxDir);
  const realTrash = fs.realpathSync.native(trashRoot);
  if (comparable(path.dirname(realTrash)) !== comparable(realSandbox)) {
    throw new Error(`回收站 .trash 的真实路径不在 SANDBOX_DIR 下：${realTrash}`);
  }
}

/**
 * 把单个目标移动到 .trash/<sandboxId>-<随机后缀>/<kind>[/basename]。
 * 四个目标分开放，避免 workspace/home/session/usage 同名碰撞；
 * 批量删除可传入同一个 batchDir。
 */
export function moveToTrash(
  target,
  { sandboxDir, sandboxId, kind, root, now = new Date(), batchDir: preferredBatch = null } = {},
) {
  assertValidSandboxId(sandboxId);
  assertPathInside(target, root, `${kind} 路径`);
  assertNoSymlinkAncestors(target, root, `${kind} 路径`, { boundary: sandboxDir });
  if (!fs.existsSync(target)) return null;

  const trashRoot = trashRootOf(sandboxDir);
  let batchDir = preferredBatch;
  if (batchDir) {
    assertPathInside(batchDir, trashRoot, "回收站批次");
    assertNoSymlinkAncestors(batchDir, trashRoot, "回收站批次", { boundary: sandboxDir });
  } else {
    // mkdtemp 原子创建唯一目录，避免使用可被预先创建的固定批次名。
    batchDir = fs.mkdtempSync(path.join(trashRoot, `${sandboxId}-${stampOf(now)}-`));
    assertNoSymlinkAncestors(batchDir, trashRoot, "回收站批次", { boundary: sandboxDir });
  }
  const destDir = kind === "workspace" || kind === "home"
    ? path.join(batchDir, kind)
    : path.join(batchDir, kind, path.basename(target));
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  // mkdir 对已存在的 junction 也会成功；rename 前必须确认批次目录链没有联接。
  assertNoSymlinkAncestors(destDir, trashRoot, "回收站目标路径", { boundary: sandboxDir });

  let dest = destDir;
  let suffix = 1;
  while (fs.existsSync(dest)) {
    dest = `${destDir}-${suffix++}`;
  }
  assertPathInside(dest, trashRoot, "回收站路径");
  fs.renameSync(target, dest);
  try {
    // rename 后再用真实路径确认一次，堵住检查与 rename 之间被换成 junction 的窗口。
    assertTrashRootRealPath(trashRoot, sandboxDir);
    assertRealPathInside(dest, trashRoot, "回收站目标路径");
  } catch (err) {
    try {
      fs.renameSync(dest, target);
    } catch (rollbackErr) {
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}；回滚失败：${
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
        }`,
      );
    }
    throw err;
  }
  return { from: target, to: dest, batchDir };
}

/** 递归删除路径；失败返回 {ok:false,error}，由调用方转成 warning。 */
export async function removePath(target) {
  try {
    await fs.promises.rm(target, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 清理一个 .trash 批次目录；传 sandboxDir 时强制校验批次位于 .trash 下。 */
export async function purgeTrashBatch(batchDir, { sandboxDir } = {}) {
  if (sandboxDir) {
    const trashRoot = path.join(sandboxDir, ".trash");
    assertPathInside(batchDir, trashRoot, "回收站批次");
    assertNoSymlinkAncestors(batchDir, trashRoot, "回收站批次", { boundary: sandboxDir });
    if (fs.existsSync(trashRoot)) {
      assertTrashRootRealPath(trashRoot, sandboxDir);
    }
    if (fs.existsSync(batchDir)) {
      assertRealPathInside(batchDir, trashRoot, "回收站批次");
    }
  }
  return removePath(batchDir);
}
