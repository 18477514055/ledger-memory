/**
 * 反向/变异探针套件（验证每条核心安全守卫被破坏时必定报错，杜绝假绿）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agySource } from './agy-source.mjs';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-mut-home-"));
const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "lm-mut-proj-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";

const core = await import("../packages/core/src/index.js");
const { dispatchUnifiedHook, dispatchHookViaDaemon, startDaemon, localHttpRequest } = await import("../packages/daemon/src/index.js");
process.env.LEDGER_NO_AUTO_DAEMON = '1';
process.env.LEDGER_NO_DAEMON_BRIDGE = '0';

let daemon = null;
try {
  // P1：破坏 V4 指纹 check 自证位 -> 绝不能降级信任行内信标
  const pid = core.newProjectId();
  const stamped = core.stampFingerprint("# V4 测试\n正文", { kind: "active", project: pid, key: "LEDGER.md", brand: "v4" });
  const tampered = stamped.replace(/check=[0-9a-f]{8}/g, "check=deadbeef");
  const fp = core.extractFingerprint(tampered);
  assert.equal(fp.valid, false, "P1 篡改 V4 指纹 check 位必须判无效");
  assert.equal(fp.tampered, true);

  // P2：篡改 V4 子目录镜像 -> verifyManifestMirror 与 conform 必红
  core.initProjectLedger(tmpProj);
  const mirrorPath = path.join(tmpProj, `${path.basename(tmpProj)}-ledger-memory`, ".ledger-memory.json");
  fs.writeFileSync(mirrorPath, '{"drifted":true}\n', "utf8");
  assert.equal(core.verifyManifestMirror(tmpProj, core.readManifest(tmpProj)).inSync, false, "P2 镜像漂移必红");
  assert.equal(core.conformProjectLedger(tmpProj, { fix: false }).ok, false, "P2 conform 检出镜像漂移必红");

  // P3：任意平台 BeforeTool 尝试写 PRINCIPLES.md -> 必须被物理防线拦截
  const p3 = dispatchUnifiedHook("BeforeTool", {
    platform: "codex",
    toolCall: { name: "apply_patch", args: { path: path.join(tmpProj, "PRINCIPLES.md") } },
  });
  assert.equal(p3.decision, "force_ask", "P3 写 PRINCIPLES.md 必须强拦截");
  assert.equal(p3.blocked, true);

  // P4：无 Bearer Token 调用原则审批与写接口 -> 必须返回 401
  daemon = await startDaemon({ preferredPort: 41200, idleExitMinutes: 0 });
  const p4a = await localHttpRequest({
    port: daemon.port,
    method: "POST",
    urlPath: "/api/principles/grant",
    body: { projectRoot: tmpProj, minutes: 10 },
  });
  assert.equal(p4a.status, 401, "P4 无令牌开启原则授权窗口必拒 401");
  const p4b = await localHttpRequest({
    port: daemon.port,
    method: "POST",
    urlPath: "/api/board/save",
    token: "wrong-token",
    body: { projectRoot: tmpProj, kind: "active", content: "hack" },
  });
  assert.equal(p4b.status, 401, "P4 错误令牌写看板必拒 401");
  await daemon.stop();
  daemon = null;

  // P5：Daemon 离线时，AGY Daemon 桥必须快速返回 fallback=true 触发内置 Core 优雅降级
  const p5 = await dispatchHookViaDaemon('SessionStart', { cwd:tmpProj }, { autoSpawn:false, requestTimeoutMs:300 });
  assert.equal(p5.ok, false);
  assert.equal(p5.fallback, true, "P5 Daemon 离线时必须触发优雅降级信号");
  const bridge = agySource('core/daemon-bridge.js');
  if (bridge) {
    const { tryDispatchAgyHookViaDaemon } = await import(bridge);
    const agy = await tryDispatchAgyHookViaDaemon('SessionStart', { cwd:tmpProj }, { timeoutMs:300 });
    assert.equal(agy.ok, false);
    assert.equal(agy.fallback, true);
    console.log('PASS Antigravity offline fallback');
  } else console.log('SKIP standalone Antigravity bridge: sibling checkout absent');

  console.log("✅ [PASS] mutation-probes.test.mjs 5/5 反向变异探针全部精准拦截（零假绿）");
} finally {
  if (daemon) await daemon.stop();
  fs.rmSync(tmpProj, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
