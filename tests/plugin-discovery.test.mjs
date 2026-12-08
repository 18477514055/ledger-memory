/**
 * 本地已安装插件自动发现测试（核心验证“先装插件、后装管理器”的自动探测、一键纳管、备份回滚与本机实盘探测）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-disc-home-"));
const fakeUserHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-fake-user-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;

const {
  discoverAllLocalPlugins,
  autoAdoptPreExistingPlugins,
  backupPluginConfig,
  rollbackPluginConfig,
} = await import("../packages/daemon/src/plugin-discovery.js");

try {
  // 1. 模拟“先独立安装了 DSH 与 Antigravity 插件，后来才装统一管理器”
  const fakeDshMod = path.join(fakeUserHome, ".dsh", "profiles", "desktop", "node_modules", "dsh-ledger-memory");
  fs.mkdirSync(path.join(fakeDshMod, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeDshMod, "package.json"),
    JSON.stringify({ name: "dsh-ledger-memory", version: "1.7.0", ledgerMemory: { protocolV4: true, daemonBridge: true } }),
    "utf8"
  );
  fs.writeFileSync(path.join(fakeDshMod, "lib", "daemon-bridge.js"), "// bridge\n", "utf8");
  fs.writeFileSync(path.join(fakeUserHome, ".dsh", "profiles", "desktop", "cordis.patch.yml"), "dsh-ledger-memory:\n", "utf8");

  const fakeAgyDir = path.join(fakeUserHome, ".gemini", "config", "plugins", "agy-ledger-memory");
  fs.mkdirSync(path.join(fakeAgyDir, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeAgyDir, "plugin.json"),
    JSON.stringify({ name: "agy-ledger-memory", version: "3.0.0", ledgerMemory: { protocolV4: true, daemonBridge: true } }),
    "utf8"
  );
  fs.writeFileSync(path.join(fakeAgyDir, "mcp_config.json"), JSON.stringify({ mcpServers: { ledger: { command: "node" } } }), "utf8");
  fs.writeFileSync(path.join(fakeAgyDir, "hooks.json"), JSON.stringify({ "agy-ledger-memory": { SessionStart: [{}] } }), "utf8");
  for (const f of ["mcp-server.mjs", "hook-dispatch.mjs", "workbench.html"]) {
    fs.writeFileSync(path.join(fakeAgyDir, "dist", f), "/* stub */", "utf8");
  }

  // 首次扫描（管理器刚装，尚未纳管任何插件）
  const first = discoverAllLocalPlugins({ homeDir: fakeUserHome, dshHome: path.join(fakeUserHome, ".dsh") });
  assert.equal(first.summary.installedCount, 2, "必须自动发现早于管理器安装的 2 个本地插件");
  assert.equal(first.summary.preExistingDiscovered, 2, "两者均应标记 discoveredPreExisting=true");
  assert.equal(first.summary.adoptedCount, 0);

  const dshItem = first.plugins.find((p) => p.id === "dsh");
  const agyItem = first.plugins.find((p) => p.id === "antigravity");
  assert.equal(dshItem.discoveredPreExisting, true);
  assert.equal(dshItem.health, "ready_v4_daemon");
  assert.equal(agyItem.discoveredPreExisting, true);
  assert.equal(agyItem.health, "ready_v4_daemon");

  // 一键全部纳管后应全部转为已纳管状态
  const adopted = autoAdoptPreExistingPlugins({ homeDir: fakeUserHome, dshHome: path.join(fakeUserHome, ".dsh") });
  assert.equal(adopted.newlyAdopted.length, 2);
  assert.equal(adopted.scan.summary.adoptedCount, 2);
  assert.equal(adopted.scan.summary.preExistingDiscovered, 0);

  // 2. 配置备份与一键回滚验证
  const mcpCfgPath = path.join(fakeAgyDir, "mcp_config.json");
  const origBytes = fs.readFileSync(mcpCfgPath, "utf8");
  const bk = backupPluginConfig("antigravity", [mcpCfgPath]);
  assert.equal(bk.ok, true);
  fs.writeFileSync(mcpCfgPath, '{"corrupted":true}', "utf8");
  const rb = rollbackPluginConfig("antigravity", bk.backupId);
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(mcpCfgPath, "utf8"), origBytes, "回滚后配置必须逐字节恢复");

  // 3. 真实本机探测验证（不修改任何本机配置，只读核验）
  const realScan = discoverAllLocalPlugins();
  const realDsh = realScan.plugins.find((p) => p.id === "dsh");
  const realAgy = realScan.plugins.find((p) => p.id === "antigravity");
  assert.equal(realDsh.installed, true, "实盘必须探测到本机 DSH 插件");
  assert.equal(realDsh.protocolV4Supported, true, "实盘 DSH 插件应已具备 V4 支持");
  assert.equal(realDsh.daemonBridgeSupported, true, "实盘 DSH 插件应已具备 Daemon 协同桥");
  assert.equal(realAgy.installed, true, "实盘必须探测到本机 Antigravity 插件");
  assert.equal(realAgy.version, "3.0.0", "实盘 Antigravity 插件应已同步为 v3.0.0");
  assert.equal(realAgy.health, "ready_v4_daemon", "实盘 Antigravity 插件应为 ready_v4_daemon");

  console.log("✅ [PASS] plugin-discovery.test.mjs 全绿通过（先装插件自动发现/一键纳管/备份回滚/本机双端实盘均为 ready_v4_daemon）");
} finally {
  fs.rmSync(fakeUserHome, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
