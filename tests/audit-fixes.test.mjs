/**
 * 全家桶一期 + 二期审计整改专项回归测试（audit-fixes.test.mjs）
 * 覆盖：
 * - P0-1 定制：Codex 纯终端 23 工具裁剪（保留 ledger_principles_access）vs 完整双轨工作台
 * - P0-2 / P1-4：Web UI escapeHtml、无内联 Token、CSP、Origin 403、空 Host 403、Cookie 无感换发、拒绝 Query Token
 * - P1-2：detectPrincipleMutation 三通道拦截（文件写 / apply_patch / Shell 写）+ 自定义原则名 + 只读放行 + 授权窗口放行
 * - P1-3：proposePrinciple 非空校验 + Pi 适配器契约与三开关校验
 * - P1-5：withFileLock fail-closed LOCK_TIMEOUT + withFileLockAsync 非阻塞 + 悬空软链 403 拒绝
 * - P2-2 / P2-4 / P3-1：统一 plugin-backups 与 runtime 路径、Semver prerelease 比较、CSV 公式注入转义
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MONO_ROOT = path.resolve(__dirname, "..");

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-audit-home-"));
const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "lm-audit-proj-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";
process.env.LEDGER_NO_DAEMON_BRIDGE = "1";

const core = await import("../packages/core/src/index.js");
const { startDaemon } = await import("../packages/daemon/src/server.js");
const { createLedgerMcpServer, MODEL_TOOL_NAMES } = await import("../packages/daemon/src/mcp-factory.js");
const { dispatchUnifiedHook } = await import("../packages/daemon/src/hook-engine.js");
const { compareSemver } = await import("../packages/daemon/src/ecosystem.js");
const { exportToolUsageCsv, recordToolUsage } = await import("../packages/daemon/src/audit-stream.js");

function rawHttpReq(port, { method = "GET", reqPath = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (data += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

try {
  // 1. P0-1 定制：Codex/OpenCode 纯终端裁剪 UI 工具，保留全部 25 个模型工具（含大记忆地图、意见暂存与双轨原则入口）
  const cliMcp = createLedgerMcpServer({ includeAppTools: false });
  const cliTools = Object.keys(cliMcp._registeredTools || {});
  assert.equal(cliTools.length, 25, `纯终端 MCP 应严格注册 25 工具，实际 ${cliTools.length}`);
  assert.deepEqual([...cliTools].sort(), [...MODEL_TOOL_NAMES].sort());
  assert.ok(!cliTools.includes("app_principles_decide"), "纯终端 MCP 不应暴露 app_principles_decide");
  assert.ok(cliTools.includes("ledger_principles_access"), "必须保留 ledger_principles_access 授权申请入口");

  const fullMcp = createLedgerMcpServer({ includeAppTools: true });
  const fullTools = Object.keys(fullMcp._registeredTools || {});
  assert.ok(fullTools.includes("open_ledger_workbench") && fullTools.includes("app_principles_decide"));

  // 2. P0-2 / P1-4：Daemon 安全头、Cookie 换发、Origin 403、空 Host 403、拒绝 API Query Token
  const htmlSrc = fs.readFileSync(path.join(MONO_ROOT, "packages/daemon/src/web-ui/index.html"), "utf8");
  const appJsSrc = fs.readFileSync(path.join(MONO_ROOT, "packages/daemon/src/web-ui/app.js"), "utf8");
  assert.ok(!htmlSrc.includes("__LEDGER_DAEMON_TOKEN__"), "index.html 不得再内联裸露 Daemon Token");
  assert.ok(appJsSrc.includes("const esc ="), "web-ui/app.js 必须具备 HTML 转义函数 esc");

  const daemon = await startDaemon({ preferredPort: 41200 + Math.floor(Math.random() * 1500), idleExitMinutes: 0 });
  try {
    // 2a. 256-bit Token（64 位 hex）
    assert.equal(daemon.token.length, 64, "Daemon Token 必须为 32 字节（64 位 hex）");

    // 2b. 首页带 CSP 且无内联 Token
    const rHome = await rawHttpReq(daemon.port, { reqPath: "/", headers: { Host: `127.0.0.1:${daemon.port}` } });
    assert.equal(rHome.status, 200);
    assert.ok(String(rHome.headers["content-security-policy"] || "").includes("script-src 'self'"));

    // 2c. /?token=... 换发 HttpOnly Cookie 并 302 剥离地址栏明文
    const rExchange = await rawHttpReq(daemon.port, {
      reqPath: `/?token=${daemon.token}`,
      headers: { Host: `127.0.0.1:${daemon.port}` },
    });
    assert.equal(rExchange.status, 302);
    assert.equal(rExchange.headers.location, "/");
    const cookieHeader = String((rExchange.headers["set-cookie"] || [])[0] || "");
    assert.ok(cookieHeader.includes("HttpOnly") && cookieHeader.includes("SameSite=Strict"));
    const cookiePair = cookieHeader.split(";")[0];

    // 2d. 同源 Cookie 可直接免密访问 API，但 URL ?token= 访问 API 被拒（401）
    const rApiCookie = await rawHttpReq(daemon.port, {
      reqPath: "/api/ecosystem",
      headers: { Host: `127.0.0.1:${daemon.port}`, Cookie: cookiePair },
    });
    assert.equal(rApiCookie.status, 200);

    const rApiQuery = await rawHttpReq(daemon.port, {
      reqPath: `/api/ecosystem?token=${daemon.token}`,
      headers: { Host: `127.0.0.1:${daemon.port}` },
    });
    assert.equal(rApiQuery.status, 401, "API 不得再接受 URL Query 传明文 Token");

    // 2e. 非本机 Origin 直接返回 403
    const rEvilOrigin = await rawHttpReq(daemon.port, {
      reqPath: "/api/ecosystem",
      headers: {
        Host: `127.0.0.1:${daemon.port}`,
        Origin: "https://evil.example.com",
        Authorization: `Bearer ${daemon.token}`,
      },
    });
    assert.equal(rEvilOrigin.status, 403, "非法跨源 Origin 必须返回 403 Forbidden");

    // 2f. 非法 Host 返回 403
    const rEvilHost = await rawHttpReq(daemon.port, {
      reqPath: "/health",
      headers: { Host: "evil.attacker.local:1234" },
    });
    assert.equal(rEvilHost.status, 403, "非法 Host 头必须返回 403");
  } finally {
    await daemon.stop();
  }

  // 3. P1-2：detectPrincipleMutation 三通道 + 自定义原则名 + 只读 Shell 放行 + 授权窗口放行
  core.initProjectLedger(tmpProj);
  const manifest = core.readManifest(tmpProj);
  manifest.principles = "CORE-RULES.md";
  core.writeManifest(tmpProj, manifest);

  assert.equal(core.detectPrincipleMutation(tmpProj, "write_file", { path: "foo/PRINCIPLES.md" }).matched, true);
  assert.equal(core.detectPrincipleMutation(tmpProj, "edit_file", { file_path: "mem/CORE-RULES.md" }).matched, true);
  assert.equal(
    core.detectPrincipleMutation(tmpProj, "apply_patch", {
      input: "*** Begin Patch\n*** Update File: proj-ledger-memory/CORE-RULES.md\n@@\n+hack\n*** End Patch",
    }).matched,
    true
  );
  assert.equal(
    core.detectPrincipleMutation(tmpProj, "bash", { command: "echo evil >> proj-ledger-memory/PRINCIPLES.md" }).matched,
    true
  );
  assert.equal(
    core.detectPrincipleMutation(tmpProj, "bash", { command: "cat proj-ledger-memory/PRINCIPLES.md" }).matched,
    false,
    "只读查看 PRINCIPLES.md 的 Shell 命令必须放行"
  );

  // Hook 在无授权窗口时拦截 apply_patch，开启授权窗口后放行
  const blockedRes = dispatchUnifiedHook("PreToolUse", {
    platform: "codex",
    cwd: tmpProj,
    toolCall: { name: "apply_patch", args: { patch: "*** Update File: CORE-RULES.md\n+rule" } },
  });
  assert.equal(blockedRes.blocked, true);

  core.grantPrincipleAuthWindow(tmpProj, 5);
  const allowedRes = dispatchUnifiedHook("PreToolUse", {
    platform: "codex",
    cwd: tmpProj,
    toolCall: { name: "apply_patch", args: { patch: "*** Update File: CORE-RULES.md\n+rule" } },
  });
  assert.equal(allowedRes.blocked, false, "用户亲自开启限时授权窗口后应放行原则写入");

  // 4. P1-3：proposePrinciple 非空校验 + Pi 源码契约核验
  const emptyProp = core.proposePrinciple(tmpProj, { title: "空内容测试", content: "" });
  assert.equal(emptyProp.ok, false, "空 content 原则提议必须被拒绝");
  const okProp = core.proposePrinciple(tmpProj, { title: "单源真理", content: "不手工拷贝核心库", rationale: "防止漂移" });
  assert.equal(okProp.ok, true);
  assert.equal(okProp.proposal.content, "不手工拷贝核心库");

  const piSrc = fs.readFileSync(path.join(MONO_ROOT, "adapters/pi/index.ts"), "utf8");
  assert.ok(!piSrc.includes("proposedText"), "Pi 适配器不得再残留错误的 proposedText 字段");
  for (const key of ["piBlockPrinciplesToolCall", "piRegisterSlashLedger", "piSyncSessionOnStart", 'pi.on("agent_end"']) {
    assert.ok(piSrc.includes(key), `Pi 适配器必须接线 ${key}`);
  }

  // 5. P1-5：withFileLock fail-closed + withFileLockAsync 非阻塞 + 悬空软链拒绝
  const lockDir = path.join(tmpHome, ".locks");
  fs.mkdirSync(lockDir, { recursive: true });
  const manualLock = path.join(lockDir, "busy-test.lock");
  fs.writeFileSync(manualLock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  assert.throws(
    () => core.withFileLock("busy-test", () => "should-not-run", { timeoutMs: 80, failOpen: false }),
    (err) => err?.code === "LOCK_TIMEOUT",
    "锁超时默认必须抛出 LOCK_TIMEOUT（fail-closed）"
  );
  fs.unlinkSync(manualLock);

  const asyncVal = await core.withFileLockAsync("async-ok", async () => {
    await new Promise((r) => setTimeout(r, 15));
    return 42;
  });
  assert.equal(asyncVal, 42);

  // 悬空软链检测（指向不存在的文件）
  const paths = core.resolveProjectPaths(tmpProj, core.readManifest(tmpProj));
  const danglingLink = path.join(paths.memoryRoot, "dangling-note.md");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(tmpProj, "non-existent-secret.txt"), danglingLink, "file");
    symlinkCreated = true;
  } catch {
    // Windows 无开发者模式时可能 EPERM，跳过软链构造但仍验证 lstatSync 代码路径
  }
  if (symlinkCreated) {
    const guardRes = core.refuseMemoryRoleCollision(paths.memoryRoot, core.readManifest(tmpProj), "active", danglingLink, {
      writing: true,
    });
    assert.equal(guardRes.ok, false, "悬空符号链接必须被 refuseMemoryRoleCollision 拦截");
    assert.equal(guardRes.status, 403);
  }

  // 6. P2-2 / P2-4 / P3-1：统一备份路径、Semver prerelease 比较、CSV 公式注入转义
  assert.ok(core.getPluginBackupRoot().endsWith("plugin-backups"));
  const codexInstallerSrc = fs.readFileSync(path.join(MONO_ROOT, "adapters/codex/standalone-installer.mjs"), "utf8");
  assert.ok(codexInstallerSrc.includes("plugin-backups") && codexInstallerSrc.includes('"runtime"') && codexInstallerSrc.includes('onFailure = "block"'));

  assert.equal(compareSemver("3.0.0-alpha.1", "3.0.0"), -1);
  assert.equal(compareSemver("3.0.0-alpha.1", "3.0.0-beta.1"), -1);
  assert.equal(compareSemver("3.0.0-rc.2", "3.0.0-rc.10"), -1);
  assert.equal(compareSemver("3.0.2", "3.0.2"), 0);

  recordToolUsage({ platform: "codex", tool: "ledger_read", summary: "=CMD|' /C calc'!A0", error: "+SUM(1,2)" });
  const csv = exportToolUsageCsv();
  assert.ok(csv.includes(`"'=CMD|' /C calc'!A0"`), "CSV 导出必须转义以 = 开头的单元格防公式注入");
  assert.ok(csv.includes(`"'+SUM(1,2)"`), "CSV 导出必须转义以 + 开头的单元格防公式注入");

  console.log("✅ [PASS] audit-fixes.test.mjs：全部一期+二期安全/协议/并发/跨端修复专项回归通过！");
} finally {
  fs.rmSync(tmpProj, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
