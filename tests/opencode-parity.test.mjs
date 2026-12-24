/**
 * OpenCode 适配器端到端隔离测试（node tests/opencode-parity.test.mjs）
 *
 * 覆盖：
 * 1. 独立安装器：损坏 JSON 保护、安全合并 opencode.json、部署 plugins/ledger-memory.js、幂等重装、
 *    plugin-discovery 探测（phase 1 / ready_v4_daemon）、备份回滚与 --uninstall 无损卸载；
 * 2. 原生 OpenCode 插件（default & LedgerMemoryPlugin）：
 *    - tool.execute.before 物理拦截未授权写 PRINCIPLES.md（抛 Error）
 *    - tool.execute.after 采集文件修改与错误（失败不置 turnOwed）
 *    - experimental.chat.system.transform 首回合合并 SessionStart+BeforeTurn、空转零注入、防重
 *    - experimental.session.compacting 调用 BeforeCompact 固化胶囊并追加到 output.context / output.prompt
 *    - event 监听 session.created / session.compacted（触发下轮 AfterCompact 恢复）/ session.idle（TurnStop）
 *    - isPlatformEnabled("opencode") 启停尊重
 * 3. MCP Stdio 25 工具实调（含 ledger_map / ledger_opinions / workItem）
 * 4. 本地 Daemon 在线 HTTP /api/hooks/dispatch 协同与离线自动回落内置 Core
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "lm-opencode-"));
const project = path.join(base, "project");
const opencodeDir = path.join(base, "opencode-config");
const home = path.join(base, "memory-home");
const adapterDir = path.resolve(import.meta.dirname, "../adapters/opencode");

for (const d of [project, opencodeDir, home]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  OPENCODE_CONFIG_DIR: opencodeDir,
  LEDGER_MEMORY_HOME: home,
  LEDGER_MEMORY_ISOLATE_LEGACY: "1",
  LEDGER_NO_AUTO_DAEMON: "1",
  LEDGER_NO_DAEMON_BRIDGE: "1",
});

const c = await import("../packages/core/src/index.js");
const d = await import("../packages/daemon/src/index.js");
const pluginMod = await import("../adapters/opencode/plugin.mjs");

function runCli(scriptPath, args = [], expectedStatus = 0) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: project,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env },
  });
  assert.equal(res.status, expectedStatus, `${scriptPath} ${args.join(" ")}: ${res.stderr} ${res.stdout}`);
  return res;
}

let daemon;
try {
  // ── 1. 独立安装器：模拟发布包目录布局、损坏保护、幂等、探测、回滚与 --uninstall ──
  const pkg = path.join(base, "pkg");
  for (const sub of ["bin", "dist", "plugin"]) fs.mkdirSync(path.join(pkg, sub), { recursive: true });
  for (const name of ["package.json", "SKILL.md"]) {
    fs.copyFileSync(path.join(adapterDir, name), path.join(pkg, name));
  }
  const standaloneBin = path.join(pkg, "bin", "install-opencode.mjs");
  fs.copyFileSync(path.join(adapterDir, "standalone-installer.mjs"), standaloneBin);
  fs.writeFileSync(path.join(pkg, "dist", "opencode-plugin.mjs"), "// fixture-opencode-plugin\n", "utf8");
  fs.writeFileSync(path.join(pkg, "dist", "mcp-bridge.mjs"), "// fixture-mcp-bridge\n", "utf8");

  const configPath = path.join(opencodeDir, "opencode.json");
  const pluginFile = path.join(opencodeDir, "plugins", "ledger-memory.js");

  // 损坏 JSON 拒绝覆盖
  fs.writeFileSync(configPath, "{ broken json", "utf8");
  runCli(standaloneBin, [], 1);
  assert.equal(fs.readFileSync(configPath, "utf8"), "{ broken json");

  // 正常合并既有配置并保留用户其他字段与其他 MCP 服务
  const userOriginal = {
    theme: "dark",
    mcp: {
      servers: {
        other: { command: "echo", args: ["ok"] },
      },
    },
  };
  const originalText = JSON.stringify(userOriginal, null, 2) + "\n";
  fs.writeFileSync(configPath, originalText, "utf8");

  const receipt = JSON.parse(runCli(standaloneBin).stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.platform, "opencode");
  assert.equal(fs.existsSync(pluginFile), true);
  assert.equal(fs.readFileSync(pluginFile, "utf8"), "// fixture-opencode-plugin\n");
  assert.equal(fs.existsSync(path.join(home, "runtime", "opencode", "mcp-bridge.mjs")), true);

  const installedCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(installedCfg.theme, "dark");
  assert.deepEqual(installedCfg.mcp.servers.other, userOriginal.mcp.servers.other);
  const ledgerMcp = installedCfg.mcp.servers["ledger-memory"];
  assert.equal(ledgerMcp.command, "node");
  assert.equal(ledgerMcp.env.LEDGER_PLATFORM, "opencode");
  assert.match(ledgerMcp.args[0], /runtime\/opencode\/mcp-bridge\.mjs$/);

  // 幂等重装
  const firstSnapshot = fs.readFileSync(configPath, "utf8");
  runCli(standaloneBin);
  assert.equal(fs.readFileSync(configPath, "utf8"), firstSnapshot);

  // plugin-discovery 探测校验（phase 1 + ready_v4_daemon）
  const scan = d.discoverAllLocalPlugins({ homeDir: base });
  const ocDisc = scan.plugins.find((p) => p.id === "opencode");
  assert.equal(ocDisc.phase, 1);
  assert.equal(ocDisc.installed, true);
  assert.equal(ocDisc.hasPlugin, true);
  assert.equal(ocDisc.hasMcp, true);
  assert.equal(ocDisc.health, "ready_v4_daemon");
  assert.equal(ocDisc.version, "3.2.0");

  // 回滚验证
  const rb = d.rollbackPluginConfig("opencode", receipt.backupId);
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(configPath, "utf8"), originalText);

  // 重装后 --uninstall 无损移除
  runCli(standaloneBin);
  assert.equal(fs.existsSync(pluginFile), true);
  const unRes = JSON.parse(runCli(standaloneBin, ["--uninstall"]).stdout);
  assert.equal(unRes.ok, true);
  assert.equal(unRes.uninstalled, true);
  assert.equal(fs.existsSync(pluginFile), false);
  const afterUninstall = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(afterUninstall, userOriginal);

  // ── 2. 原生 OpenCode 插件生命周期全量验证（离线内置 Core 模式） ──
  assert.equal(typeof pluginMod.default, "function");
  assert.equal(pluginMod.LedgerMemoryPlugin, pluginMod.default);

  c.initProjectLedger(project, {
    initialActiveContent: "# OpenCode Fixture\n\n## Working\n- [ ] opencode-parity-sentinel-99",
  });
  const sid = "oc-session-1";
  const fullSid = `opencode:${sid}`;
  const { memBase } = c.v5Context(project);
  assert.ok(
    c.runV5Tool(
      "ledger_write",
      {
        target: "decisions",
        content: "## D10 · OpenCode 规则\n\n细节内容",
        v5: { status: "active", summary: "opencode-v5-recall-sentinel", triggers: ["ocRecallProbe"] },
      },
      { projectRoot: project, sessionId: sid, platform: "opencode" }
    ).ok
  );

  const hooks = await pluginMod.LedgerMemoryPlugin({ directory: project, worktree: project });

  // 2a. tool.execute.before：物理拦截未授权写 PRINCIPLES.md，放行读操作
  const principlesPath = path.join(memBase, "PRINCIPLES.md");
  await assert.rejects(
    () =>
      hooks["tool.execute.before"](
        { tool: "write", sessionID: sid, callID: "call-block" },
        { args: { path: principlesPath, content: "unauthorized" } }
      ),
    /PRINCIPLES|安全防线/i
  );
  await hooks["tool.execute.before"](
    { tool: "read", sessionID: sid, callID: "call-read" },
    { args: { path: principlesPath } }
  );

  // 2b. experimental.chat.system.transform：首回合合并 SessionStart + BeforeTurn，空转零注入、防重
  const sysOut1 = { system: [] };
  await hooks["experimental.chat.system.transform"](
    { sessionID: sid, userMessage: "请核对 ocRecallProbe" },
    sysOut1
  );
  assert.equal(sysOut1.system.length, 1);
  assert.match(sysOut1.system[0], /opencode-parity-sentinel-99/);
  assert.match(sysOut1.system[0], /opencode-v5-recall-sentinel/);

  // 空转回合：无变化、无用户消息，必须零注入
  const sysOutIdle = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid }, sysOutIdle);
  assert.equal(sysOutIdle.system.length, 0, `空转回合不应重复注入，实际：${JSON.stringify(sysOutIdle.system)}`);

  // 2c. tool.execute.after：失败工具记录错误但不置 turnOwed；成功改文件写入会话态与 L2
  await hooks["tool.execute.before"](
    { tool: "edit", sessionID: sid, callID: "call-fail" },
    { args: { path: "src/app.ts" } }
  );
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: sid, callID: "call-fail" },
    { isError: true, error: "opencode-tool-err-fixture" }
  );
  assert.equal(c.loadSessionState(fullSid).turnOwed, false);
  assert.match(JSON.stringify(c.loadCapsule(fullSid).errors), /opencode-tool-err-fixture/);

  await hooks["tool.execute.before"](
    { tool: "edit", sessionID: sid, callID: "call-ok" },
    { args: { path: "src/app.ts" } }
  );
  // 故意不在 after 中重复传 args，验证插件利用 before 缓存的 callID 参数成功采集文件
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: sid, callID: "call-ok" },
    { title: "Edited src/app.ts", output: "ok" }
  );
  assert.ok(c.loadSessionState(fullSid).touchedFilesThisTurn.includes("src/app.ts"));
  assert.equal(c.loadSessionState(fullSid).turnOwed, true);
  assert.match(JSON.stringify(c.queryActivityLogs(project, { view: "files" })), /src[\\/]app\.ts/);

  // 2d. event: session.idle 触发 TurnStop 并更新回合完成状态（不改动 Core settings.js 的 stopRecoveryGate 平台列表）
  assert.equal(c.loadSessionState(fullSid).hookTurnFinished, false);
  const idleRes = await hooks.event({ event: { type: "session.idle", properties: { sessionID: sid } } });
  assert.equal(idleRes?.ok, true);
  assert.equal(idleRes?.event, "TurnStop");
  assert.ok(["stop", "continue"].includes(idleRes?.decision));
  assert.equal(c.loadSessionState(fullSid).hookTurnFinished, idleRes.decision === "stop");

  // 2e. experimental.session.compacting：BeforeCompact 预固化胶囊并追加到 output.context 与 output.prompt
  const compactCtxOut = { context: [] };
  await hooks["experimental.session.compacting"]({ sessionID: sid, tokensBefore: 12000 }, compactCtxOut);
  assert.equal(compactCtxOut.context.length, 1);
  assert.match(compactCtxOut.context[0], /保留/);
  assert.ok(c.loadCycleState(fullSid).lastPreSolidifyAt > 0);

  const compactPromptOut = { prompt: "Base compact instruction" };
  await hooks["experimental.session.compacting"]({ sessionID: sid, tokensBefore: 12000 }, compactPromptOut);
  assert.match(compactPromptOut.prompt, /^Base compact instruction\n\n/);
  assert.match(compactPromptOut.prompt, /保留/);

  // 2f. event: session.compacted → 下一次 system.transform 走 AfterCompact 恢复
  await hooks.event({ event: { type: "session.compacted", properties: { sessionID: sid } } });
  const sysAfterCompact = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid }, sysAfterCompact);
  assert.equal(sysAfterCompact.system.length, 1);
  assert.match(sysAfterCompact.system[0], /压缩后高保真重注/);

  // 恢复后再次空转不得重复注压后恢复
  const sysAfterCompactIdle = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid }, sysAfterCompactIdle);
  assert.equal(sysAfterCompactIdle.system.length, 0);

  // 2g. event: session.created 重置会话态并在首轮注入
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "oc-fresh" } } } });
  const freshOut = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "oc-fresh" }, freshOut);
  assert.equal(freshOut.system.length, 1);
  assert.match(freshOut.system[0], /opencode-parity-sentinel-99/);

  // 2h. isPlatformEnabled("opencode") 停用时跳过拦截与注入
  d.setPlatformEnabledState("opencode", false);
  await hooks["tool.execute.before"](
    { tool: "write", sessionID: sid, callID: "call-disabled" },
    { args: { path: principlesPath, content: "bypassed-when-disabled" } }
  );
  const disabledOut = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "oc-disabled" }, disabledOut);
  assert.equal(disabledOut.system.length, 0);
  d.setPlatformEnabledState("opencode", true);

  // ── 3. MCP 25 工具 Stdio 实调（LEDGER_PLATFORM=opencode） ──
  const bridgeScript = path.resolve(import.meta.dirname, "../packages/daemon/bin/ledger-stdio-bridge.mjs");
  const mcpMsgs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "opencode-parity", version: "1.0.0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ledger_write", arguments: { projectRoot: project, sessionId: sid, platform: "opencode", target: "active", workItem: { id: "oc-wi-1", goal: "OpenCode 25 tools", progress: "Testing MCP", gap: "None", next: "Done", evidence: "opencode-parity.test.mjs", status: "active" } } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ledger_map", arguments: { projectRoot: project, sessionId: sid, platform: "opencode", op: "overview" } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ledger_opinions", arguments: { projectRoot: project, sessionId: sid, platform: "opencode", op: "add", text: "OpenCode opinion fixture", targetCard: "D10" } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "ledger_opinions", arguments: { projectRoot: project, sessionId: sid, platform: "opencode", op: "list", status: "open" } } },
  ];
  const mcpRun = spawnSync(process.execPath, [bridgeScript], {
    cwd: project,
    input: mcpMsgs.map((m) => JSON.stringify(m)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, LEDGER_NO_AUTO_DAEMON: "1", LEDGER_PLATFORM: "opencode" },
  });
  assert.equal(mcpRun.status, 0, mcpRun.stderr);
  const byId = new Map(
    (mcpRun.stdout || "").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.id != null).map((r) => [r.id, r])
  );
  const toolNames = (byId.get(2)?.result?.tools || []).map((t) => t.name);
  assert.equal(toolNames.length, 25, `OpenCode MCP 应暴露 25 个标准模型工具，实际 ${toolNames.length}`);
  assert.ok(toolNames.includes("ledger_map") && toolNames.includes("ledger_opinions"));
  assert.ok(!toolNames.includes("app_principles_decide"));
  assert.equal(byId.get(3)?.result?.structuredContent?.ok, true);
  assert.equal(byId.get(4)?.result?.structuredContent?.ok, true);
  assert.equal(byId.get(5)?.result?.structuredContent?.ok, true);
  assert.ok(
    (byId.get(6)?.result?.structuredContent?.items || byId.get(6)?.result?.structuredContent?.opinions || [])
      .some((o) => String(o.text || "").includes("OpenCode opinion fixture"))
  );

  // ── 4. Daemon 在线 HTTP 协同 + 离线自动降级内置 Core ──
  daemon = await d.startDaemon({ preferredPort: 41480, idleExitMinutes: 0 });
  process.env.LEDGER_NO_DAEMON_BRIDGE = "0";
  let daemonHits = 0;
  daemon.server.on("request", (req) => {
    if (req.url === "/api/hooks/dispatch") daemonHits++;
  });
  const onlineOut = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "oc-daemon-online" }, onlineOut);
  assert.ok(daemonHits >= 1, `期望走本地 Daemon HTTP /api/hooks/dispatch，实际命中 ${daemonHits}`);
  assert.equal(onlineOut.system.length, 1);
  assert.match(onlineOut.system[0], /opencode-parity-sentinel-99/);

  // 停掉 Daemon（保留 daemon.json 指向离线端口），验证优雅降级到内置 Core 不报错且仍正常拦截与注入
  await daemon.stop();
  daemon = null;
  const offlineOut = { system: [] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "oc-daemon-offline" }, offlineOut);
  assert.equal(offlineOut.system.length, 1);
  assert.match(offlineOut.system[0], /opencode-parity-sentinel-99/);
  await assert.rejects(
    () =>
      hooks["tool.execute.before"](
        { tool: "write", sessionID: "oc-daemon-offline", callID: "call-off-block" },
        { args: { path: principlesPath, content: "offline-blocked" } }
      ),
    /PRINCIPLES|安全防线/i
  );

  console.log("PASS OpenCode installer, rollback, uninstall, plugin lifecycle, 25 MCP tools, Daemon online + offline fallback");
} finally {
  if (daemon) await daemon.stop();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
