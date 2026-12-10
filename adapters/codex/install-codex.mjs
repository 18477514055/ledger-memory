/**
 * Codex CLI 适配器安装器（先自动备份原 config.toml 与 hooks.json，支持一键回滚）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, readJsonSafe, writeFileAtomic, writeJsonAtomic } from "../../packages/core/src/index.js";
import { backupPluginConfig } from "../../packages/daemon/src/plugin-discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const codexDir = process.env.CODEX_HOME?.trim() ? path.resolve(process.env.CODEX_HOME.trim()) : path.join(os.homedir(), ".codex");
const cfgPath = path.join(codexDir, "config.toml");
const hooksPath = path.join(codexDir, "hooks.json");
const skillDst = path.join(codexDir, "skills", "ledger-memory", "SKILL.md");

const bridgeScript = path.join(repoRoot, "packages", "daemon", "bin", "ledger-stdio-bridge.mjs").replace(/\\/g, "/");
const hookScript = path.join(__dirname, "hook-dispatch.mjs").replace(/\\/g, "/");

if (!fs.existsSync(codexDir)) {
  console.error("❌ 未检测到本机 ~/.codex 目录，跳过安装。");
  process.exit(1);
}

// 1. 先自动备份原配置（可在「记忆枢纽」一键回滚）
const bk = backupPluginConfig("codex", [cfgPath, hooksPath]);

// 2. 幂等更新 ~/.codex/config.toml 追加 [mcp_servers.ledger_memory]（绝不触碰其他节）
const origToml = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
const sectionBlock = [
  "[mcp_servers.ledger_memory]",
  'command = "node"',
  `args = ["${bridgeScript}"]`,
  "enabled = true",
  "",
].join("\n");

let nextToml;
const existingRe = /\[mcp_servers\.ledger_memory\][\s\S]*?(?=\r?\n\[|$)/;
if (existingRe.test(origToml)) {
  nextToml = origToml.replace(existingRe, sectionBlock.trimEnd());
} else {
  const sep = origToml.endsWith("\n") || origToml === "" ? "\n" : "\n\n";
  nextToml = `${origToml}${sep}# Ledger Memory (记忆枢纽) 跨平台项目台账 MCP\n${sectionBlock}`;
}
writeFileAtomic(cfgPath, nextToml);

// 3. 幂等合并 ~/.codex/hooks.json（保留用户其他 hook）
const hooksDoc = readJsonSafe(hooksPath, { hooks: {} });
hooksDoc.hooks = hooksDoc.hooks || {};
const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact", "Stop"];
for (const ev of events) {
  const list = Array.isArray(hooksDoc.hooks[ev]) ? hooksDoc.hooks[ev] : [];
  const filtered = list.filter((item) => !String(item?.command || "").includes("hook-dispatch.mjs"));
  const entry = {
    command: `node "${hookScript}" --event=${ev}`,
    timeout: 8,
  };
  if (ev === "PreToolUse") entry.onFailure = "block";
  filtered.push(entry);
  hooksDoc.hooks[ev] = filtered;
}
writeJsonAtomic(hooksPath, hooksDoc);

// 4. 安装 Codex SKILL.md
ensureDir(path.dirname(skillDst));
fs.copyFileSync(path.join(__dirname, "SKILL.md"), skillDst);

console.log(
  JSON.stringify(
    {
      ok: true,
      platform: "codex",
      backupId: bk.backupId,
      configPath: cfgPath,
      hooksPath,
      skillPath: skillDst,
    },
    null,
    2
  )
);
