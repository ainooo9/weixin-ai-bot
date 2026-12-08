/**
 * 跨平台空白虚拟机验收脚本（供 GitHub Actions windows-latest / ubuntu-latest / macos-latest 自动执行）。
 * 零外部依赖，绝不读写任何真实用户凭证或宿主机状态目录。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const REPO = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clean-vm-verify-"));

function runNode(args, extraEnv = {}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (
      key === "CLAUDECODE" ||
      key.startsWith("CLAUDE_") ||
      key.startsWith("ORCA_") ||
      key.startsWith("ANTHROPIC_") ||
      key.startsWith("OPENAI_") ||
      key.startsWith("TELEGRAM_") ||
      key.startsWith("FEISHU_") ||
      key.startsWith("QQ_BOT_") ||
      key.startsWith("SANDBOX_") ||
      key === "GEMINI_API_KEY"
    ) {
      delete cleanEnv[key];
    }
  }
  return execFileSync(process.execPath, args, {
    cwd: REPO,
    env: { ...cleanEnv, ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
  });
}

function walkByExt(dir, ext, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkByExt(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

try {
  console.log(`=== 云端空白虚拟机验收：${process.platform} ${process.arch} / Node ${process.version} ===`);

  const fakeHome = path.join(tmpRoot, "empty-home");
  const fakeState = path.join(tmpRoot, "empty-state");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeState, { recursive: true });

  const isolatedEnv = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    WEIXIN_CLAUDE_BOT_HOME: fakeState,
  };

  // 1. 确认 detect-agent --json 在空白虚拟机返回纯合法 JSON
  const detRaw = runNode(["--import", "tsx", "scripts/detect-agent.ts", "--json"], isolatedEnv);
  const det = JSON.parse(detRaw);
  assert.equal(Array.isArray(det.agents), true);
  assert.equal(det.agents.length, 10, `应探测 10 种智能体，实际 ${det.agents.length}`);
  console.log(`✅ [1/6] detect-agent --json 正常（10 种引擎，推荐=${det.recommended}，就绪=${det.recommendedReady}）`);

  // 2. 确认 detect-agent --apply --json 输出纯合法 JSON 且正确写入 config.json
  const applyRaw = runNode(["--import", "tsx", "scripts/detect-agent.ts", "--apply", "--json"], isolatedEnv);
  const applied = JSON.parse(applyRaw);
  assert.equal(applied.applied, true);
  const writtenCfg = JSON.parse(fs.readFileSync(path.join(fakeState, "config.json"), "utf8"));
  assert.equal(writtenCfg.localBackend, applied.recommended);
  console.log(`✅ [2/6] detect-agent --apply --json 纯 JSON 写入成功（localBackend=${writtenCfg.localBackend}）`);

  // 3. 确认 doctor：首次空环境不误报 Docker 红灯 + 单人免 Docker 可 0 失败通过 + --full 准确拦截未配置项
  const doctorState = path.join(tmpRoot, "doctor-state");
  fs.mkdirSync(doctorState, { recursive: true });
  let firstRunRaw = "";
  try {
    firstRunRaw = runNode(["--import", "tsx", "scripts/doctor.ts", "--json"], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      WEIXIN_CLAUDE_BOT_HOME: doctorState,
    });
  } catch (err) {
    firstRunRaw = String(err?.stdout || "");
  }
  const firstJsonStart = firstRunRaw.indexOf("{");
  assert.ok(firstJsonStart >= 0, "首次 doctor 未输出 JSON");
  const firstDoc = JSON.parse(firstRunRaw.slice(firstJsonStart));
  assert.equal(
    (firstDoc.checks || []).find((c) => c.id === "sandbox_docker")?.level,
    "warn",
    "首次空环境体检不应把未装 Docker 判为 fail",
  );

  // 模拟单人免 Docker 配好（凭证 + 白名单 + sandboxMode=false + openai-api 密钥），无需 Docker 即可 0 失败通过
  const liteState = path.join(tmpRoot, "lite-state");
  fs.mkdirSync(liteState, { recursive: true });
  fs.writeFileSync(
    path.join(liteState, "credentials.json"),
    JSON.stringify({
      botToken: "ci_dummy_token",
      accountId: "ci_bot@im.bot",
      baseUrl: "https://ilinkai.weixin.qq.com",
      userId: "ci_owner@im.wechat",
      savedAt: new Date().toISOString(),
    }),
  );
  fs.writeFileSync(
    path.join(liteState, "config.json"),
    JSON.stringify({
      localBackend: "openai-api",
      sandboxMode: false,
      permissionMode: "acceptEdits",
      allowedUsers: ["ci_owner@im.wechat"],
      trustedUsers: ["ci_owner@im.wechat"],
      cwd: tmpRoot,
    }),
  );
  const liteRaw = runNode(["--import", "tsx", "scripts/doctor.ts", "--json"], {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    WEIXIN_CLAUDE_BOT_HOME: liteState,
    OPENAI_BASE_URL: "https://api.deepseek.com/v1",
    OPENAI_API_KEY: "ci_valid_demo_key_9f8e7d6c5b4a",
    OPENAI_MODEL: "deepseek-chat",
  });
  const liteDoc = JSON.parse(liteRaw.slice(liteRaw.indexOf("{")));
  assert.equal(liteDoc.failCount, 0, `单人免 Docker 配置应 0 失败通过，实际：${JSON.stringify(liteDoc.checks)}`);

  let docRaw = "";
  try {
    docRaw = runNode(["--import", "tsx", "scripts/doctor.ts", "--full", "--json"], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      WEIXIN_CLAUDE_BOT_HOME: doctorState,
    });
  } catch (err) {
    // 空白环境缺少微信扫码与 API Key，退出码 1 属预期
    docRaw = String(err?.stdout || "");
  }
  const jsonStart = docRaw.indexOf("{");
  assert.ok(jsonStart >= 0, "doctor 未输出 JSON");
  const doc = JSON.parse(docRaw.slice(jsonStart));
  const exeCheck = (doc.checks || []).find((c) => c.id === "ai_backend_exe");
  assert.equal(exeCheck?.level, "pass", `内置引擎应为 pass，实际：${JSON.stringify(exeCheck)}`);
  assert.ok(doc.failCount >= 4, `空白环境 --full 应拦截待配置项，实际 failCount=${doc.failCount}`);
  console.log(
    `✅ [3/6] doctor 体检通过（首次空环境免 Docker 红灯、单人免 Docker 0 失败、--full 准确拦截 ${doc.failCount} 项）`,
  );

  // 4. 确认多平台二维码合集（PNG 头 + 单文件离线 invite-card.html）+ 单人无沙箱模式拒绝出码
  const invState = path.join(tmpRoot, "invite-state");
  fs.mkdirSync(invState, { recursive: true });
  fs.writeFileSync(
    path.join(invState, "config.json"),
    JSON.stringify({ sandboxMode: true, allowedUsers: ["owner@im.wechat"], trustedUsers: ["owner@im.wechat"] }),
  );
  const invRaw = runNode(["--import", "tsx", "scripts/invite.ts", "--remark", "VM验收", "--json"], {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    WEIXIN_CLAUDE_BOT_HOME: invState,
    TELEGRAM_BOT_TOKEN: "123456:vm_ci_demo_token",
    TELEGRAM_BOT_USERNAME: "vm_demo_bot",
    FEISHU_APP_ID: "cli_vmdemo01",
    FEISHU_APP_SECRET: "vm_demo_secret",
    QQ_BOT_QR_URL: "https://qun.qq.com/qunpro/robot/qunshare?robot_uin=10001",
    QQ_BOT_NAME: "官方QQ示例",
  });
  const inv = JSON.parse(invRaw);
  assert.equal(inv.items.length, 3, "应生成 Telegram + 飞书 + QQ 3 个平台 PNG");
  for (const item of inv.items) {
    const buf = fs.readFileSync(item.pngPath);
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
  }
  const cardHtml = fs.readFileSync(inv.htmlCardPath, "utf8");
  assert.equal(/<script[^>]+src=["']https?:\/\//i.test(cardHtml), false, "invite-card.html 不得含外链脚本");

  const unsafeState = path.join(tmpRoot, "unsafe-state");
  fs.mkdirSync(unsafeState, { recursive: true });
  fs.writeFileSync(path.join(unsafeState, "config.json"), JSON.stringify({ sandboxMode: false }));
  let blockedUnsafe = false;
  try {
    runNode(["--import", "tsx", "scripts/invite.ts", "--json"], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      WEIXIN_CLAUDE_BOT_HOME: unsafeState,
    });
  } catch {
    blockedUnsafe = true;
  }
  assert.equal(blockedUnsafe, true, "sandboxMode=false 必须拒绝生成邀请码");
  console.log(`✅ [4/6] 多平台二维码合集生成 & 无沙箱安全拦截通过（${inv.invite.code}）`);

  // 5. 校验全部 .mjs ESM 语法
  const mjsFiles = walkByExt(REPO, ".mjs");
  for (const f of mjsFiles) {
    execFileSync(process.execPath, ["--check", f], { windowsHide: true, stdio: "ignore" });
  }
  console.log(`✅ [5/6] 全部 ${mjsFiles.length} 个 .mjs 脚本语法检查通过`);

  // 6. 校验 INSTALL-GUIDE.html 单文件离线、无外链 CDN、外链安全属性、相对链接存在、内联 JS 语法合法
  const html = fs.readFileSync(path.join(REPO, "INSTALL-GUIDE.html"), "utf8");
  assert.equal(/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(html), false, "HTML 指南不得含外链 script");
  assert.equal(/<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i.test(html), false, "HTML 指南不得含外链 link");
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(scriptMatch, "HTML 指南缺少内联 script");
  new vm.Script(scriptMatch[1]);
  const extLinks = [...html.matchAll(/<a\b([^>]*)href="(https?:\/\/[^"]+)"([^>]*)>/gi)];
  assert.ok(extLinks.length >= 16, `外链数量不足：${extLinks.length}`);
  for (const m of extLinks) {
    assert.match(m[1] + m[3], /target="_blank"/i);
    assert.match(m[1] + m[3], /noopener/i);
  }
  for (const m of html.matchAll(/<a\b[^>]*href="([^":#]+)"/gi)) {
    assert.equal(fs.existsSync(path.join(REPO, m[1])), true, `HTML 相对死链：${m[1]}`);
  }
  console.log(`✅ [6/6] INSTALL-GUIDE.html 离线结构、内联 JS 与 ${extLinks.length} 个可点击外链检查通过`);

  console.log("=== 全部 6 项云端空白虚拟机验收通过！ ===");
} finally {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
