#!/usr/bin/env node
/**
 * opencode-ledger-memory 独立零依赖安装与卸载器（随 npm 包与独立仓库发布）
 *
 * 安装：
 * - 备份并合并 `~/.config/opencode/opencode.json`（支持 `OPENCODE_CONFIG_DIR` 覆盖），
 *   注册 `mcp.servers["ledger-memory"]` 指向本地 stdio 桥并设置 `LEDGER_PLATFORM=opencode`；
 * - 复制打包后的 `dist/opencode-plugin.mjs` 到 `<opencodeDir>/plugins/ledger-memory.js`；
 * - 部署 `SKILL.md` 到 `<opencodeDir>/skills/ledger-memory/SKILL.md`；
 * - 备份文件存入 `$LEDGER_MEMORY_HOME/plugin-backups/opencode/<backupId>/`（兼容记忆枢纽一键回滚）。
 *
 * 卸载（`--uninstall`）：
 * - 无损移除 `mcp.servers["ledger-memory"]`（保留用户其他配置与 MCP 服务），移除插件与运行时文件。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const slash = (s) => s.replaceAll("\\", "/");
const json = (obj) => JSON.stringify(obj, null, 2) + "\n";
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function resolveOpenCodeDir() {
  return path.resolve(
    process.env.OPENCODE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "opencode")
  );
}

function resolveLedgerHome() {
  return path.resolve(
    process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory")
  );
}

function readJsonStrict(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${path.basename(filePath)} 顶层必须为 JSON 对象，未写入`);
  }
  return parsed;
}

function createBackup(home, targetFiles) {
  const backupId = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshot = path.join(home, "plugin-backups", "opencode", backupId);
  fs.mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  const files = [];
  for (const originalPath of targetFiles) {
    if (!fs.existsSync(originalPath)) continue;
    const backupFile = path.basename(originalPath);
    fs.copyFileSync(originalPath, path.join(snapshot, backupFile), fs.constants.COPYFILE_EXCL);
    files.push({ originalPath, backupFile });
  }
  writeAtomic(
    path.join(snapshot, "_meta.json"),
    json({ platformId: "opencode", createdAt: new Date().toISOString(), files })
  );
  return { backupId, snapshot, files };
}

function mergeOpenCodeConfig(doc, bridgePath) {
  if (!isPlainObject(doc)) throw new Error("opencode.json 结构不合法，未写入");
  if ("mcp" in doc && !isPlainObject(doc.mcp)) throw new Error("opencode.json 的 mcp 字段必须为对象，未写入");
  const prevHadMcp = isPlainObject(doc.mcp);
  const prevHadServers = prevHadMcp && isPlainObject(doc.mcp.servers);
  if (prevHadMcp && "servers" in doc.mcp && !isPlainObject(doc.mcp.servers)) {
    throw new Error("opencode.json 的 mcp.servers 字段必须为对象，未写入");
  }

  const next = { ...doc };
  const mcp = { ...(doc.mcp || {}) };
  const servers = { ...(mcp.servers || {}) };
  const existing = isPlainObject(servers["ledger-memory"]) ? servers["ledger-memory"] : null;
  const existingEnv = isPlainObject(existing?.env) ? existing.env : {};

  servers["ledger-memory"] = {
    ...(existing || {}),
    type: "stdio",
    command: "node",
    args: [slash(bridgePath)],
    env: {
      ...existingEnv,
      LEDGER_PLATFORM: "opencode",
    },
    enabled: existing?.enabled === false ? false : true,
  };
  mcp.servers = servers;
  next.mcp = mcp;

  return {
    config: next,
    meta: {
      hadMcp: prevHadMcp,
      hadServers: prevHadServers,
      hadLedgerEntry: Boolean(existing),
    },
  };
}

export function installOpenCode({ sourceDir } = {}) {
  const root = sourceDir || path.resolve(path.dirname(here), "..");
  const meta = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const opencodeDir = resolveOpenCodeDir();
  const home = resolveLedgerHome();
  const runtime = path.join(home, "runtime", "opencode");

  const configPath = path.join(opencodeDir, "opencode.json");
  const pluginPath = path.join(opencodeDir, "plugins", "ledger-memory.js");
  const skillPath = path.join(opencodeDir, "skills", "ledger-memory", "SKILL.md");

  const distPluginSrc = path.join(root, "dist", "opencode-plugin.mjs");
  const pluginSrc = fs.existsSync(distPluginSrc) ? distPluginSrc : path.join(root, "plugin.mjs");
  if (!fs.existsSync(pluginSrc)) {
    throw new Error(`未找到 OpenCode 插件入口：${pluginSrc}`);
  }

  const distBridgeSrc = path.join(root, "dist", "mcp-bridge.mjs");
  const bridge =
    sourceDir && !fs.existsSync(distBridgeSrc)
      ? path.resolve(root, "../../packages/daemon/bin/ledger-stdio-bridge.mjs")
      : path.join(runtime, "mcp-bridge.mjs");

  if (!sourceDir && !fs.existsSync(distBridgeSrc)) {
    throw new Error(`未找到打包后的 MCP 桥接器：${distBridgeSrc}`);
  }

  // 所有读取与 JSON 校验必须在首个写操作前完成，绝不覆盖损坏配置
  const configExisted = fs.existsSync(configPath);
  const prevConfig = configExisted ? readJsonStrict(configPath) : {};
  const merged = mergeOpenCodeConfig(prevConfig, bridge);
  const pluginBytes = fs.readFileSync(pluginSrc);
  const skillSrc = path.join(root, "SKILL.md");
  const hasSkill = fs.existsSync(skillSrc);
  const skillContent = hasSkill ? fs.readFileSync(skillSrc, "utf8") : null;

  // 写入前备份已有目标文件
  const backup = createBackup(home, [configPath, pluginPath, skillPath]);

  // 写入运行时文件与安装状态（供无损卸载）
  const installStatePath = path.join(runtime, "install-state.json");
  const prevInstallState = fs.existsSync(installStatePath)
    ? JSON.parse(fs.readFileSync(installStatePath, "utf8"))
    : null;
  if (!sourceDir || fs.existsSync(distBridgeSrc)) {
    writeAtomic(bridge, fs.readFileSync(distBridgeSrc));
  }
  writeAtomic(
    path.join(runtime, "manifest.json"),
    json({
      name: meta.name,
      version: meta.version,
      protocolV4: true,
      protocolV5: true,
      daemonBridge: true,
      pluginPath: slash(pluginPath),
      configPath: slash(configPath),
      bridgePath: slash(bridge),
      updatedAt: new Date().toISOString(),
    })
  );
  if (!prevInstallState) {
    writeAtomic(
      installStatePath,
      json({
        configExistedBeforeInstall: configExisted,
        hadMcpBeforeInstall: merged.meta.hadMcp,
        hadServersBeforeInstall: merged.meta.hadServers,
        installedSkill: hasSkill,
        installedAt: new Date().toISOString(),
      })
    );
  }

  // 落盘插件、配置与技能文件
  writeAtomic(pluginPath, pluginBytes);
  writeAtomic(configPath, json(merged.config));
  if (hasSkill && skillContent !== null) {
    writeAtomic(skillPath, skillContent);
  }

  return {
    ok: true,
    platform: "opencode",
    version: meta.version,
    backupId: backup.backupId,
    configPath,
    pluginPath,
    skillPath: hasSkill ? skillPath : null,
    bridgePath: bridge,
    next: "重启 OpenCode 后即可使用 ledger-memory（25 个 MCP 工具 + 原生生命周期插件）。",
  };
}

export function uninstallOpenCode() {
  const opencodeDir = resolveOpenCodeDir();
  const home = resolveLedgerHome();
  const runtime = path.join(home, "runtime", "opencode");

  const configPath = path.join(opencodeDir, "opencode.json");
  const pluginPath = path.join(opencodeDir, "plugins", "ledger-memory.js");
  const skillPath = path.join(opencodeDir, "skills", "ledger-memory", "SKILL.md");
  const installStatePath = path.join(runtime, "install-state.json");

  let installState = null;
  if (fs.existsSync(installStatePath)) {
    try {
      installState = JSON.parse(fs.readFileSync(installStatePath, "utf8"));
    } catch {
      installState = null;
    }
  }

  let parsedConfig = null;
  if (fs.existsSync(configPath)) {
    parsedConfig = readJsonStrict(configPath);
  }

  const backup = createBackup(home, [configPath, pluginPath, skillPath]);
  const removed = [];

  if (fs.existsSync(pluginPath)) {
    fs.rmSync(pluginPath, { force: true });
    removed.push(pluginPath);
  }
  if (installState?.installedSkill !== false && fs.existsSync(skillPath)) {
    fs.rmSync(skillPath, { force: true });
    removed.push(skillPath);
  }

  let configAction = "untouched";
  if (parsedConfig) {
    if (isPlainObject(parsedConfig.mcp) && isPlainObject(parsedConfig.mcp.servers)) {
      if ("ledger-memory" in parsedConfig.mcp.servers) {
        delete parsedConfig.mcp.servers["ledger-memory"];
        configAction = "cleaned";
      }
      if (
        Object.keys(parsedConfig.mcp.servers).length === 0 &&
        installState?.hadServersBeforeInstall === false
      ) {
        delete parsedConfig.mcp.servers;
      }
    }
    if (
      isPlainObject(parsedConfig.mcp) &&
      Object.keys(parsedConfig.mcp).length === 0 &&
      installState?.hadMcpBeforeInstall === false
    ) {
      delete parsedConfig.mcp;
    }

    if (
      installState?.configExistedBeforeInstall === false &&
      Object.keys(parsedConfig).length === 0
    ) {
      fs.rmSync(configPath, { force: true });
      removed.push(configPath);
      configAction = "removed_created_empty";
    } else if (configAction === "cleaned") {
      writeAtomic(configPath, json(parsedConfig));
    }
  }

  for (const rel of ["mcp-bridge.mjs", "manifest.json", "install-state.json"]) {
    const fp = path.join(runtime, rel);
    if (fs.existsSync(fp)) fs.rmSync(fp, { force: true });
  }

  return {
    ok: true,
    platform: "opencode",
    uninstalled: true,
    backupId: backup.backupId,
    configPath,
    configAction,
    removed,
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === here) {
  const res = process.argv.includes("--uninstall") ? uninstallOpenCode() : installOpenCode();
  console.log(json(res).trimEnd());
}
