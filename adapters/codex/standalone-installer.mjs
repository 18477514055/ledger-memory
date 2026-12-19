#!/usr/bin/env node
// 此文件原样复制为 npm 包 bin/install-codex.mjs；源码安装器也复用这里的配置合并逻辑。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const EVENTS = [
  "SessionStart", "SubagentStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
  "PostModelRequest", "PreCompact", "PostCompact", "Stop", "SubagentStop",
];
const slash = (s) => s.replaceAll("\\", "/");
const json = (obj) => JSON.stringify(obj, null, 2) + "\n";
const object = (v) => v && typeof v === "object" && !Array.isArray(v);

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function hookCommand(script, event) {
  const p = slash(script);
  if (/[\r\n]/.test(p) || (process.platform === "win32" && /[%!"]/.test(p))) {
    throw new Error("请换用不含 shell 展开字符的 Ledger Memory 安装路径");
  }
  const quoted = process.platform === "win32" ? `"${p}"` : `'${p.replaceAll("'", "'\\''")}'`;
  return `node ${quoted} --event=${event}`;
}

function mergeHooks(doc, script) {
  if (!object(doc) || ("hooks" in doc && !object(doc.hooks))) throw new Error("hooks.json 结构不合法，未写入");
  doc.hooks ??= {};
  for (const ev of EVENTS) {
    const groups = doc.hooks[ev] ?? [];
    if (!Array.isArray(groups)) throw new Error(`hooks.${ev} 应为数组，未写入`);
    const entry = { type: "command", command: hookCommand(script, ev), timeout: 8 };
    if (ev === "PreToolUse") entry.onFailure = "block";
    if (["PreToolUse", "PostToolUse", "Stop", "SubagentStop"].includes(ev)) entry.includeWorkspaceRoots = true;
    // 只认本适配器的旧扁平命令和新版 handler；不能误删别人的同名 hook-dispatch.mjs。
    const ours = (h) => h?.command === entry.command || (
      typeof h?.command === "string" && /^node\s+["'].*\/(?:adapters|runtime)\/codex\/hook-dispatch\.mjs["']\s+--event=\w+$/i.test(slash(h.command))
    );
    const kept = [];
    for (const group of groups) {
      if (!object(group)) throw new Error(`hooks.${ev} 包含非法分组，未写入`);
      if (!("hooks" in group)) {
        if (!ours(group)) kept.push(group);
        continue;
      }
      if (!Array.isArray(group.hooks)) throw new Error(`hooks.${ev}[].hooks 应为数组，未写入`);
      const hooks = group.hooks.filter((h) => !ours(h));
      if (hooks.length || !group.hooks.length) kept.push({ ...group, hooks });
    }
    doc.hooks[ev] = [...kept, { hooks: [entry] }];
  }
  return doc;
}

function mergeToml(text, bridge) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const args = `args = [${JSON.stringify(slash(bridge))}]`;
  const env = 'LEDGER_PLATFORM = "codex"';
  const header = /^\s*\[mcp_servers\.ledger_memory\]\s*(?:#.*)?$/;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => header.test(l));
  const insert = (at, ...rows) => lines.splice(at, 0, ...rows);
  const endOf = (idx) => {
    const next = lines.findIndex((l, i) => i > idx && /^\s*\[/.test(l));
    return next < 0 ? lines.length : next;
  };
  if (start < 0) {
    if (text && lines.at(-1)) lines.push("");
    lines.push("[mcp_servers.ledger_memory]", 'command = "node"', args, "enabled = true", "");
  } else {
    // 只接管本节的启动命令和参数；超时、用户禁用态、env 等留在原位。
    for (const [pattern, replacement] of [[/^\s*command\s*=/, 'command = "node"'], [/^\s*args\s*=/, args]]) {
      const end = endOf(start);
      const idx = lines.findIndex((l, i) => i > start && i < end && pattern.test(l));
      if (idx < 0) insert(start + 1, replacement);
      else {
        if (replacement === args && !/\]\s*(?:#.*)?$/.test(lines[idx])) throw new Error("请先将 ledger_memory.args 改成单行数组");
        lines[idx] = replacement;
      }
    }
  }
  const server = lines.findIndex((l) => header.test(l));
  const inline = lines.findIndex((l, i) => i > server && i < endOf(server) && /^\s*env\s*=/.test(l));
  if (inline >= 0) {
    const row = lines[inline];
    if (!/^\s*env\s*=\s*\{.*\}\s*(?:#.*)?$/.test(row)) throw new Error("请检查 ledger_memory.env 配置");
    if (!/\bLEDGER_PLATFORM\s*=/.test(row)) lines[inline] = row.replace(/\{\s*/, (s) => s + env + (/\{\s*\}/.test(row) ? "" : ", "));
  } else {
    const idx = lines.findIndex((l) => /^\s*\[mcp_servers\.ledger_memory\.env\]\s*(?:#.*)?$/.test(l));
    if (idx < 0) lines.push("[mcp_servers.ledger_memory.env]", env, "");
    else if (!lines.slice(idx + 1, endOf(idx)).some((l) => /^\s*LEDGER_PLATFORM\s*=/.test(l))) insert(idx + 1, env);
  }
  return lines.join(nl);
}

export function installCodex({ sourceDir } = {}) {
  const root = sourceDir || path.resolve(path.dirname(here), "..");
  const meta = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const dir = path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"));
  if (sourceDir && !fs.existsSync(dir)) throw new Error("未检测到 Codex 目录，跳过源码安装");
  const home = path.resolve(process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory"));
  const runtime = path.join(home, "runtime", "codex");
  const bridge = sourceDir ? path.resolve(root, "../../packages/daemon/bin/ledger-stdio-bridge.mjs") : path.join(runtime, "mcp-bridge.mjs");
  const script = path.join(sourceDir || runtime, "hook-dispatch.mjs");
  const configPath = path.join(dir, "config.toml");
  const hooksPath = path.join(dir, "hooks.json");
  const skillPath = path.join(dir, "skills", "ledger-memory", "SKILL.md");
  const read = (p) => fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
  // 所有解析/校验必须早于首个写操作，尤其不能把损坏的用户配置当空配置覆盖。
  const hooks = mergeHooks(fs.existsSync(hooksPath) ? JSON.parse(read(hooksPath)) : {}, script);
  const toml = mergeToml(fs.existsSync(configPath) ? read(configPath) : "", bridge);
  const targets = new Map([[configPath, toml], [hooksPath, json(hooks)], [skillPath, read(path.join(root, "SKILL.md"))]]);
  if (!sourceDir) {
    targets.set(bridge, fs.readFileSync(path.join(root, "dist/mcp-bridge.mjs")));
    targets.set(script, fs.readFileSync(path.join(root, "dist/hook-dispatch.mjs")));
    targets.set(path.join(runtime, "manifest.json"), json({ name: meta.name, version: meta.version, updatedAt: new Date().toISOString() }));
  }
  const backupId = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshot = path.join(home, "plugin-backups", "codex", backupId);
  fs.mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  const files = [];
  for (const originalPath of targets.keys()) {
    if (!fs.existsSync(originalPath)) continue;
    const backupFile = path.basename(originalPath);
    fs.copyFileSync(originalPath, path.join(snapshot, backupFile), fs.constants.COPYFILE_EXCL);
    files.push({ originalPath, backupFile });
  }
  writeAtomic(path.join(snapshot, "_meta.json"), json({ platformId: "codex", createdAt: new Date().toISOString(), files }));
  for (const [file, body] of targets) writeAtomic(file, body);
  return { ok: true, platform: "codex", version: meta.version, backupId, configPath, hooksPath, skillPath,
    events: EVENTS, next: "重启 Codex，在 /hooks 逐项审阅并信任本适配器命令；未信任的钩子不会执行。" };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === here) console.log(json(installCodex()).trimEnd());
