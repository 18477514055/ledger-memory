#!/usr/bin/env node
/**
 * pi-ledger-memory 独立零依赖安装器（随 npm 包与独立仓库发布）
 *
 * 将扩展与自包含 @ledger-memory/core 部署至 ~/.pi/agent/extensions/ledger-memory/，
 * 安装前自动备份既有配置。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const pkgMeta = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
const extDir = path.join(piAgentDir, "extensions", "ledger-memory");
const piCfgPath = path.join(piAgentDir, "ledger-memory.json");
const forceCreate = process.argv.includes("--force");

if (!fs.existsSync(piAgentDir) && !forceCreate) {
  console.log(`ℹ️ 未检测到本机 Pi 目录 (${piAgentDir})，已安全跳过安装（如需强制创建请追加 --force）。`);
  process.exit(0);
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

// 1. 备份既有配置至统一目录 ~/.ledger-memory/plugin-backups/pi/（与记忆枢纽一键回滚对齐）
const homeDir = process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory");
const backupId = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(homeDir, "plugin-backups", "pi", backupId);
const backedFiles = [];
for (const fp of [piCfgPath, path.join(extDir, "index.ts")]) {
  if (fs.existsSync(fp)) {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(fp, path.join(backupDir, path.basename(fp)));
    backedFiles.push(fp);
  }
}
if (backedFiles.length > 0) {
  writeAtomic(
    path.join(backupDir, "manifest.json"),
    JSON.stringify({ platform: "pi", backupId, files: backedFiles }, null, 2)
  );
}

// 2. 拷贝自包含 core 与 index.ts
fs.mkdirSync(extDir, { recursive: true });
const installedCore = path.join(extDir, "ledger-core.mjs");
fs.copyFileSync(path.join(pkgRoot, "dist", "ledger-core.mjs"), installedCore);

const coreEntry = installedCore.replace(/\\/g, "/");
const srcTs = fs.readFileSync(path.join(pkgRoot, "ext", "index.ts"), "utf8").replace('"__LEDGER_CORE_ENTRY__"', () => JSON.stringify(coreEntry));
writeAtomic(path.join(extDir, "index.ts"), srcTs);
writeAtomic(
  path.join(extDir, "manifest.json"),
  JSON.stringify(
    {
      name: "pi-ledger-memory",
      version: pkgMeta.version,
      protocolV4: true,
      protocolV5: true,
      daemonBridge: true,
      coreEntry,
      installedAt: new Date().toISOString(),
    },
    null,
    2
  ) + "\n"
);

// 3. 幂等写入 ~/.pi/agent/ledger-memory.json
let prevCfg = {};
try {
  if (fs.existsSync(piCfgPath)) prevCfg = JSON.parse(fs.readFileSync(piCfgPath, "utf8"));
} catch {
  prevCfg = {};
}
writeAtomic(
  piCfgPath,
  JSON.stringify(
    {
      ...prevCfg,
      enabled: prevCfg.enabled !== false,
      version: pkgMeta.version,
      updatedAt: new Date().toISOString(),
    },
    null,
    2
  ) + "\n"
);

console.log(
  JSON.stringify(
    { ok: true, platform: "pi", version: pkgMeta.version, backupId, extensionDir: extDir, configPath: piCfgPath },
    null,
    2
  )
);
console.log("💡 桌面可视化控制台「记忆枢纽」请从 GitHub Releases 获取: https://github.com/18477514055/ledger-memory/releases");
