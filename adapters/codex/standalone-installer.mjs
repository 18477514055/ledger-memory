#!/usr/bin/env node
/**
 * codex-ledger-memory 独立零依赖安装器（随 npm 包与独立仓库发布）
 *
 * 自动备份原 ~/.codex/config.toml 与 hooks.json 后幂等写入 MCP 与生命周期 Hooks，
 * 并部署 ledger-memory SKILL.md，支持随时回滚。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const pkgMeta = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const codexDir = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
const cfgPath = path.join(codexDir, "config.toml");
const hooksPath = path.join(codexDir, "hooks.json");
const skillDst = path.join(codexDir, "skills", "ledger-memory", "SKILL.md");

const bridgeScript = path.join(pkgRoot, "dist", "mcp-bridge.mjs").replace(/\\/g, "/");
const hookScript = path.join(pkgRoot, "dist", "hook-dispatch.mjs").replace(/\\/g, "/");

if (!fs.existsSync(codexDir)) {
  fs.mkdirSync(codexDir, { recursive: true });
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

// 1. 备份既有配置至 ~/.ledger-memory/backups/codex/
const homeDir = process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory");
const backupId = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(homeDir, "backups", "codex", backupId);
const backedFiles = [];
for (const fp of [cfgPath, hooksPath]) {
  if (fs.existsSync(fp)) {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(fp, path.join(backupDir, path.basename(fp)));
    backedFiles.push(fp);
  }
}
if (backedFiles.length > 0) {
  writeAtomic(
    path.join(backupDir, "manifest.json"),
    JSON.stringify({ platform: "codex", backupId, files: backedFiles }, null, 2)
  );
}

// 2. 幂等更新 config.toml
const origToml = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
const sectionBlock = [
  "[mcp_servers.ledger_memory]",
  'command = "node"',
  `args = ["${bridgeScript}"]`,
  "enabled = true",
  "",
].join("\n");
const existingRe = /\[mcp_servers\.ledger_memory\][\s\S]*?(?=\r?\n\[|$)/;
const nextToml = existingRe.test(origToml)
  ? origToml.replace(existingRe, sectionBlock.trimEnd())
  : `${origToml}${origToml.endsWith("\n") || origToml === "" ? "\n" : "\n\n"}# Ledger Memory (记忆枢纽) 跨平台项目台账 MCP\n${sectionBlock}`;
writeAtomic(cfgPath, nextToml);

// 3. 幂等合并 hooks.json
let hooksDoc = { hooks: {} };
try {
  if (fs.existsSync(hooksPath)) hooksDoc = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
} catch {
  hooksDoc = { hooks: {} };
}
hooksDoc.hooks = hooksDoc.hooks || {};
for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact", "Stop"]) {
  const list = Array.isArray(hooksDoc.hooks[ev]) ? hooksDoc.hooks[ev] : [];
  const filtered = list.filter((item) => !String(item?.command || "").includes("hook-dispatch.mjs"));
  filtered.push({ command: `node "${hookScript}" --event=${ev}`, timeout: 8 });
  hooksDoc.hooks[ev] = filtered;
}
writeAtomic(hooksPath, JSON.stringify(hooksDoc, null, 2) + "\n");

// 4. 部署 SKILL.md
fs.mkdirSync(path.dirname(skillDst), { recursive: true });
fs.copyFileSync(path.join(pkgRoot, "SKILL.md"), skillDst);

console.log(
  JSON.stringify(
    { ok: true, platform: "codex", version: pkgMeta.version, backupId, configPath: cfgPath, hooksPath, skillPath: skillDst },
    null,
    2
  )
);
console.log("💡 桌面可视化控制台「记忆枢纽」请从 GitHub Releases 获取: https://github.com/18477514055/ledger-memory/releases");
