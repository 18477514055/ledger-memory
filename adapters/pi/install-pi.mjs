/**
 * Pi Coding Agent 适配器安装器（安全部署至 ~/.pi/agent/extensions/ledger-memory/，带备份）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, formatLocalTime, readJsonSafe, writeFileAtomic, writeJsonAtomic } from "../../packages/core/src/index.js";
import { backupPluginConfig } from "../../packages/daemon/src/plugin-discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const piAgentDir = path.join(os.homedir(), ".pi", "agent");
const extDir = path.join(piAgentDir, "extensions", "ledger-memory");
const piCfgPath = path.join(piAgentDir, "ledger-memory.json");

if (!fs.existsSync(piAgentDir)) {
  console.error("❌ 未检测到本机 ~/.pi/agent 目录，跳过安装。");
  process.exit(1);
}

const bk = backupPluginConfig("pi", [piCfgPath, path.join(extDir, "index.ts")]);
ensureDir(extDir);

const coreEntry = path.join(repoRoot, "packages", "core", "src", "index.js").replace(/\\/g, "/");
const srcTs = fs.readFileSync(path.join(__dirname, "index.ts"), "utf8").replace("__LEDGER_CORE_ENTRY__", coreEntry);
writeFileAtomic(path.join(extDir, "index.ts"), srcTs);
writeJsonAtomic(path.join(extDir, "manifest.json"), {
  name: "pi-ledger-memory",
  version: "3.0.0",
  protocolV4: true,
  daemonBridge: true,
  coreEntry,
  installedAt: formatLocalTime(new Date(), true),
});

const prevCfg = readJsonSafe(piCfgPath, {});
writeJsonAtomic(piCfgPath, {
  enabled: prevCfg.enabled !== false,
  version: "3.0.0",
  updatedAt: formatLocalTime(new Date(), true),
});

console.log(
  JSON.stringify(
    {
      ok: true,
      platform: "pi",
      backupId: bk.backupId,
      extensionDir: extDir,
      configPath: piCfgPath,
    },
    null,
    2
  )
);
