/**
 * 本地已安装插件多维度自动探测器与管理引擎（Plugin Discovery & Hub）
 *
 * 核心能力（响应“先装插件、后装管理器”的真实场景）：
 * 1. 自动扫描本机已安装的各 Coding Agent 宿主与对应 Ledger Memory 插件：
 *    - DSH（~/.dsh/profiles/<profile>/node_modules/dsh-ledger-memory + cordis.patch.yml + plugin-data）
 *    - Antigravity（~/.gemini/config/plugins/agy-ledger-memory + dist 完整性 + mcp_config/hooks）
 *    - Codex CLI（~/.codex/config.toml + hooks.json · Phase 2 宿主探测）
 *    - OpenCode（~/.config/opencode/plugins/ · Phase 2 宿主探测）
 *    - Pi coding agent（~/.pi/ · Phase 2 宿主探测）
 * 2. 即使插件是在管理器之前手动/独立安装的，也会立刻识别其安装路径、软链/实目录、版本号、
 *    协议支持代次（V3/V4）、Daemon 协同状态，并支持一键纳管（Adopt）、健康诊断、按需同步与备份回滚！
 * 3. 安全红线：对 DSH cordis.patch.yml 仅做只读解析，绝不擅自改写 DSH 宿主私有配置文件。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  formatLocalTime,
  getLedgerMemoryHome,
  getPluginBackupRoot,
  getRuntimeRoot,
  readJsonSafe,
  readTextSafe,
  resolveRealSafe,
  writeJsonAtomic,
  writeFileAtomic,
  ensureDir,
} from "@ledger-memory/core";

export const SUPPORTED_PLATFORMS = [
  {
    id: "dsh",
    name: "DeepSeek Harness (DSH)",
    packageName: "dsh-ledger-memory",
    phase: 1,
    adapterMode: "in-process-core+daemon-bridge",
    description: "深度 Cordis 原生插件（6 类同步事件、原生多层压缩、/ledger 12 子命令、交互卡片与原生看板），直调核心并与 Daemon 协同状态。",
  },
  {
    id: "antigravity",
    name: "Antigravity (反重力)",
    packageName: "agy-ledger-memory",
    phase: 1,
    adapterMode: "mcp+hooks+mcp-app",
    description: "5 大生命周期 Hooks、23 工具 MCP（自动桥接 Daemon + 离线降级）、原生单文件 MCP App 侧边栏工作台与外部高保真压缩器。",
  },
  {
    id: "codex",
    name: "OpenAI Codex CLI",
    packageName: "codex-ledger-memory",
    phase: 1,
    adapterMode: "mcp+hooks+skills",
    description: "通过 config.toml 接入本地 MCP 桥接器、hooks.json（含 PreToolUse 原则阻断与 Pre/PostCompact 压缩钩子）与 SKILL.md。",
  },
  {
    id: "pi",
    name: "Pi Coding Agent",
    packageName: "pi-ledger-memory",
    phase: 1,
    adapterMode: "ts-extension+commands",
    description: "原生 Pi TypeScript Extension：注册核心台账工具与 /ledger 命令、tool_call 物理拦截 PRINCIPLES.md、挂载会话生命周期并与记忆枢纽同步。",
  },
  {
    id: "opencode",
    name: "OpenCode",
    packageName: "opencode-ledger-memory",
    phase: 1,
    adapterMode: "mcp-stdio+js-plugin",
    description: "原生 OpenCode 插件（plugins/ledger-memory.js，含 tool.execute.before 原则物理防线、系统提示注入、压前固化与压后恢复）+ 本地 MCP Stdio 桥接（25 工具），支持 Daemon 协同与离线降级。",
  },
];

function platformStatePath() {
  return path.join(getLedgerMemoryHome(), "platform-state.json");
}

export function loadPlatformStates() {
  return readJsonSafe(platformStatePath(), { enabled: {} });
}

export function isPlatformEnabled(platformId) {
  const st = loadPlatformStates();
  if (platformId in (st.enabled || {})) return Boolean(st.enabled[platformId]);
  return true;
}

export function setPlatformEnabledState(platformId, enabled) {
  const st = loadPlatformStates();
  st.enabled = st.enabled || {};
  st.enabled[platformId] = Boolean(enabled);
  st.updatedAt = formatLocalTime(new Date(), true);
  writeJsonAtomic(platformStatePath(), st);
  return st;
}

function managedPluginsPath() {
  return path.join(getLedgerMemoryHome(), "managed-plugins.json");
}

function backupsRootPath() {
  return getPluginBackupRoot();
}

export function loadManagedPlugins() {
  return readJsonSafe(managedPluginsPath(), { schemaVersion: 1, adopted: {}, sources: {} });
}

export function saveManagedPlugins(data) {
  writeJsonAtomic(managedPluginsPath(), {
    schemaVersion: 1,
    updatedAt: formatLocalTime(new Date(), true),
    ...data,
  });
}

function inspectLinkInfo(targetPath) {
  try {
    const lstat = fs.lstatSync(targetPath);
    const isSymlink = lstat.isSymbolicLink();
    const realPath = resolveRealSafe(targetPath);
    return { exists: true, isSymlink, realPath };
  } catch {
    return { exists: false, isSymlink: false, realPath: null };
  }
}

/** 探测本地 DSH 宿主与 dsh-ledger-memory 插件（全只读） */
export function discoverDshPlugin({ homeDir = os.homedir(), dshHome = null } = {}) {
  const resolvedDshHome =
    dshHome ||
    (process.env.DSH_HOME && process.env.DSH_HOME.trim()
      ? path.resolve(process.env.DSH_HOME.trim())
      : path.join(homeDir, ".dsh"));

  const hostDetected = fs.existsSync(resolvedDshHome);
  const profilesDir = path.join(resolvedDshHome, "profiles");
  const installs = [];

  if (fs.existsSync(profilesDir)) {
    let profiles = [];
    try {
      profiles = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      profiles = [];
    }

    for (const prof of profiles) {
      const modPath = path.join(profilesDir, prof, "node_modules", "dsh-ledger-memory");
      const linkInfo = inspectLinkInfo(modPath);
      const patchFile = path.join(profilesDir, prof, "cordis.patch.yml");
      const patchText = readTextSafe(patchFile) || "";
      const enabledInPatch = patchText.includes("dsh-ledger-memory");
      const hasLegacyAlias = patchText.includes("dsh-int-project-ledger");

      if (linkInfo.exists) {
        const pkg = readJsonSafe(path.join(modPath, "package.json"), {});
        const hasV4Support =
          fs.existsSync(path.join(modPath, "lib", "daemon-bridge.js")) ||
          Boolean(pkg?.ledgerMemory?.protocolV4);
        const hasDaemonBridge = fs.existsSync(path.join(modPath, "lib", "daemon-bridge.js"));
        installs.push({
          profile: prof,
          installPath: modPath,
          realPath: linkInfo.realPath,
          isLink: linkInfo.isSymlink,
          version: pkg.version || "unknown",
          name: pkg.name || "dsh-ledger-memory",
          enabledInPatch,
          hasLegacyAlias,
          protocolV4Supported: hasV4Support,
          daemonBridgeSupported: hasDaemonBridge,
          ledgerMemoryMeta: pkg.ledgerMemory || null,
        });
      }
    }
  }

  const dataDir = path.join(resolvedDshHome, "plugin-data", "dsh-ledger-memory");
  const dataFiles = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((f) => f.endsWith(".json"))
    : [];

  const primary = installs.find((i) => i.profile === "desktop") || installs[0] || null;
  return {
    platform: "dsh",
    hostDetected,
    hostPath: resolvedDshHome,
    installed: Boolean(primary),
    version: primary?.version || null,
    installPath: primary?.installPath || null,
    realPath: primary?.realPath || null,
    isLink: primary?.isLink || false,
    protocolV4Supported: Boolean(primary?.protocolV4Supported),
    daemonBridgeSupported: Boolean(primary?.daemonBridgeSupported),
    installs,
    legacyDataDir: dataDir,
    legacyDataFiles: dataFiles,
    health: !hostDetected
      ? "host_not_found"
      : !primary
        ? "not_installed"
        : primary.protocolV4Supported && primary.daemonBridgeSupported
          ? "ready_v4_daemon"
          : "installed_legacy_pre_manager",
  };
}

/** 探测本地 Antigravity 宿主与 agy-ledger-memory 插件（全只读） */
export function discoverAntigravityPlugin({ homeDir = os.homedir(), agyPluginsDir = null } = {}) {
  const geminiRoot = path.join(homeDir, ".gemini");
  const pluginsRoot = agyPluginsDir || path.join(geminiRoot, "config", "plugins");
  const installDir = path.join(pluginsRoot, "agy-ledger-memory");
  const hostDetected = fs.existsSync(geminiRoot);
  const installed = fs.existsSync(installDir) && fs.existsSync(path.join(installDir, "plugin.json"));

  const pluginJson = installed ? readJsonSafe(path.join(installDir, "plugin.json"), {}) : null;
  const mcpConfig = installed ? readJsonSafe(path.join(installDir, "mcp_config.json"), null) : null;
  const hooksJson = installed ? readJsonSafe(path.join(installDir, "hooks.json"), null) : null;

  const distFiles = ["mcp-server.mjs", "hook-dispatch.mjs", "workbench.html"];
  const distChecks = distFiles.map((f) => {
    const p = path.join(installDir, "dist", f);
    return { file: f, exists: fs.existsSync(p), size: fs.existsSync(p) ? fs.statSync(p).size : 0 };
  });
  const distComplete = distChecks.every((c) => c.exists && c.size > 0);
  const ledgerMeta = pluginJson?.ledgerMemory || null;
  const protocolV4Supported = Boolean(ledgerMeta?.protocolV4) || Number(pluginJson?.version?.split(".")[0]) >= 3;
  const daemonBridgeSupported = Boolean(ledgerMeta?.daemonBridge);

  const legacyDataDir = path.join(geminiRoot, "config", "plugin-data", "agy-ledger-memory");
  return {
    platform: "antigravity",
    hostDetected,
    hostPath: geminiRoot,
    installed,
    version: pluginJson?.version || null,
    installPath: installed ? installDir : null,
    realPath: installed ? resolveRealSafe(installDir) : null,
    isLink: inspectLinkInfo(installDir).isSymlink,
    protocolV4Supported,
    daemonBridgeSupported,
    distComplete,
    distChecks,
    hookEvents: hooksJson?.["agy-ledger-memory"] ? Object.keys(hooksJson["agy-ledger-memory"]) : [],
    mcpServers: mcpConfig?.mcpServers ? Object.keys(mcpConfig.mcpServers) : [],
    ledgerMemoryMeta: ledgerMeta,
    legacyDataDir,
    legacyDataExists: fs.existsSync(legacyDataDir),
    health: !hostDetected
      ? "host_not_found"
      : !installed
        ? "not_installed"
        : !distComplete
          ? "broken_dist"
          : protocolV4Supported && daemonBridgeSupported
            ? "ready_v4_daemon"
            : "installed_legacy_pre_manager",
  };
}

/** 探测 Codex CLI / Pi Coding Agent / OpenCode 的安装与启停状态（全只读） */
export function discoverUpcomingHosts({ homeDir = os.homedir() } = {}) {
  // 1. Codex CLI（尊重 CODEX_HOME，默认 ~/.codex）
  const codexDir =
    process.env.CODEX_HOME && process.env.CODEX_HOME.trim()
      ? path.resolve(process.env.CODEX_HOME.trim())
      : path.join(homeDir, ".codex");
  const codexCfgPath = path.join(codexDir, "config.toml");
  const codexHooksPath = path.join(codexDir, "hooks.json");
  const codexSkillPath = path.join(codexDir, "skills", "ledger-memory", "SKILL.md");
  const codexRuntimeMeta = readJsonSafe(path.join(getRuntimeRoot("codex"), "manifest.json"), null);
  const codexCfg = readTextSafe(codexCfgPath) || "";
  const codexHooks = readJsonSafe(codexHooksPath, null);
  const codexHasMcp = /\[mcp_servers\.ledger_memory\]/.test(codexCfg) || codexCfg.includes("ledger-stdio-bridge") || codexCfg.includes("mcp-bridge.mjs");
  const codexHasHooks = Boolean(codexHooks?.hooks && JSON.stringify(codexHooks).includes("ledger"));
  const codexInstalled = codexHasMcp || codexHasHooks;
  const codexDisabledInToml = /\[mcp_servers\.ledger_memory\][\s\S]*?enabled\s*=\s*false/.test(codexCfg);

  // 2. Pi Coding Agent（尊重 PI_CODING_AGENT_DIR，默认 ~/.pi/agent）
  const piAgentDir =
    process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim()
      ? path.resolve(process.env.PI_CODING_AGENT_DIR.trim())
      : path.join(homeDir, ".pi", "agent");
  const piDir = path.dirname(piAgentDir);
  const piExtDir = path.join(piAgentDir, "extensions", "ledger-memory");
  const piExtEntry = path.join(piExtDir, "index.ts");
  const piMeta = readJsonSafe(path.join(piExtDir, "manifest.json"), null);
  const piCfg = readJsonSafe(path.join(piAgentDir, "ledger-memory.json"), { enabled: true });
  const piInstalled = fs.existsSync(piExtEntry) || fs.existsSync(path.join(piAgentDir, "extensions", "ledger-memory.ts"));

  // 3. OpenCode（尊重 OPENCODE_CONFIG_DIR，默认 ~/.config/opencode）
  const opencodeDir =
    process.env.OPENCODE_CONFIG_DIR && process.env.OPENCODE_CONFIG_DIR.trim()
      ? path.resolve(process.env.OPENCODE_CONFIG_DIR.trim())
      : path.join(homeDir, ".config", "opencode");
  const opencodePlugins = path.join(opencodeDir, "plugins");
  const opencodePluginFile = path.join(opencodePlugins, "ledger-memory.js");
  const opencodeLegacyPluginDir = path.join(opencodePlugins, "opencode-ledger-memory");
  const opencodeCfgPath = path.join(opencodeDir, "opencode.json");
  const opencodeSkillPath = path.join(opencodeDir, "skills", "ledger-memory", "SKILL.md");
  const opencodeRuntimeMeta = readJsonSafe(path.join(getRuntimeRoot("opencode"), "manifest.json"), null);
  const opencodeCfg = readJsonSafe(opencodeCfgPath, null);
  const opencodeMcpEntry = opencodeCfg?.mcp?.servers?.["ledger-memory"] || opencodeCfg?.mcp?.["ledger-memory"] || null;
  const opencodeHasPlugin = fs.existsSync(opencodePluginFile) || fs.existsSync(opencodeLegacyPluginDir);
  const opencodeHasMcp = Boolean(opencodeMcpEntry);
  const opencodeInstalled = opencodeHasPlugin || opencodeHasMcp;
  const opencodeDisabledInJson = opencodeMcpEntry?.enabled === false;

  return [
    {
      platform: "codex",
      hostDetected: fs.existsSync(codexDir),
      hostPath: codexDir,
      installed: codexInstalled,
      version: codexInstalled ? codexRuntimeMeta?.version || "3.0.1" : null,
      installPath: codexInstalled ? codexCfgPath : null,
      realPath: codexInstalled ? codexDir : null,
      isLink: false,
      protocolV4Supported: codexInstalled,
      daemonBridgeSupported: codexInstalled,
      hasMcp: codexHasMcp,
      hasHooks: codexHasHooks,
      hasSkill: fs.existsSync(codexSkillPath),
      serviceEnabled: codexInstalled ? !codexDisabledInToml && isPlatformEnabled("codex") : false,
      health: !fs.existsSync(codexDir)
        ? "host_not_found"
        : !codexInstalled
          ? "not_installed"
          : codexHasMcp && codexHasHooks
            ? "ready_v4_daemon"
            : "installed_partial",
    },
    {
      platform: "pi",
      hostDetected: fs.existsSync(piAgentDir) || fs.existsSync(piDir),
      hostPath: piAgentDir,
      installed: piInstalled,
      version: piMeta?.version || piCfg?.version || (piInstalled ? "3.0.1" : null),
      installPath: piInstalled ? piExtDir : null,
      realPath: piInstalled ? resolveRealSafe(piExtDir) : null,
      isLink: false,
      protocolV4Supported: piInstalled,
      daemonBridgeSupported: piInstalled,
      serviceEnabled: piInstalled ? piCfg.enabled !== false && isPlatformEnabled("pi") : false,
      health: !fs.existsSync(piDir)
        ? "host_not_found"
        : !piInstalled
          ? "not_installed"
          : "ready_v4_daemon",
    },
    {
      platform: "opencode",
      hostDetected: fs.existsSync(opencodeDir),
      hostPath: opencodeDir,
      installed: opencodeInstalled,
      version: opencodeInstalled ? opencodeRuntimeMeta?.version || "3.2.0" : null,
      installPath: opencodeHasPlugin
        ? fs.existsSync(opencodePluginFile)
          ? opencodePluginFile
          : opencodeLegacyPluginDir
        : opencodeHasMcp
          ? opencodeCfgPath
          : null,
      realPath: opencodeInstalled ? resolveRealSafe(opencodeDir) : null,
      isLink: false,
      protocolV4Supported: opencodeInstalled,
      daemonBridgeSupported: opencodeInstalled,
      hasPlugin: opencodeHasPlugin,
      hasMcp: opencodeHasMcp,
      hasSkill: fs.existsSync(opencodeSkillPath),
      serviceEnabled: opencodeInstalled ? !opencodeDisabledInJson && isPlatformEnabled("opencode") : false,
      health: !fs.existsSync(opencodeDir)
        ? "host_not_found"
        : !opencodeInstalled
          ? "not_installed"
          : opencodeHasPlugin && opencodeHasMcp
            ? "ready_v4_daemon"
            : "installed_external",
    },
  ];
}

/**
 * 执行全平台自动发现，并与 managed-plugins.json 纳管记录合并
 * 即使先装插件、后装管理器，也能自动把本地已安装的插件识别为 discoveredPreExisting=true 并展示一键纳管！
 */
export function discoverAllLocalPlugins(opts = {}) {
  const managed = loadManagedPlugins();
  const dsh = discoverDshPlugin(opts);
  const agy = discoverAntigravityPlugin(opts);
  const upcoming = discoverUpcomingHosts(opts);

  const byId = new Map([
    ["dsh", dsh],
    ["antigravity", agy],
    ...upcoming.map((u) => [u.platform, u]),
  ]);

  const plugins = SUPPORTED_PLATFORMS.map((meta) => {
    const found = byId.get(meta.id) || { platform: meta.id, hostDetected: false, installed: false, health: "unknown" };
    const adoptedRecord = managed.adopted?.[meta.id] || null;
    const discoveredPreExisting = Boolean(found.installed && !adoptedRecord);
    return {
      ...meta,
      ...found,
      serviceEnabled: found.serviceEnabled !== undefined ? found.serviceEnabled : found.installed && isPlatformEnabled(meta.id),
      adopted: Boolean(adoptedRecord),
      adoptedAt: adoptedRecord?.adoptedAt || null,
      sourceDir: adoptedRecord?.sourceDir || managed.sources?.[meta.id] || null,
      discoveredPreExisting,
      statusLabel:
        found.installed && adoptedRecord
          ? "已纳管"
          : discoveredPreExisting
            ? "自动发现（安装早于管理器）"
            : found.hostDetected
              ? meta.phase === 1
                ? "检测到宿主 · 未安装插件"
                : "检测到宿主 · Phase 2 规划中"
              : "未检测到宿主",
    };
  });

  return {
    ok: true,
    scannedAt: formatLocalTime(new Date(), true),
    summary: {
      totalPlatforms: plugins.length,
      hostsDetected: plugins.filter((p) => p.hostDetected).length,
      installedCount: plugins.filter((p) => p.installed).length,
      preExistingDiscovered: plugins.filter((p) => p.discoveredPreExisting).length,
      adoptedCount: plugins.filter((p) => p.adopted).length,
    },
    plugins,
  };
}

/**
 * 一键纳管本机已发现的插件（先装插件后装管理器时，将其安全纳入统一管理器追踪，不破坏任何原文件）
 */
export function adoptDiscoveredPlugin(platformId, { sourceDir = null, discoverOpts = {} } = {}) {
  const scan = discoverAllLocalPlugins(discoverOpts);
  const target = scan.plugins.find((p) => p.id === platformId);
  if (!target) {
    return { ok: false, error: `未知平台: ${platformId}` };
  }
  if (!target.installed) {
    return { ok: false, error: `本机尚未检测到已安装的 ${target.name} 插件，无法纳管。` };
  }
  const managed = loadManagedPlugins();
  managed.adopted = managed.adopted || {};
  managed.sources = managed.sources || {};
  managed.adopted[platformId] = {
    platform: platformId,
    installPath: target.installPath,
    realPath: target.realPath,
    version: target.version,
    sourceDir: sourceDir || target.realPath || null,
    adoptedAt: formatLocalTime(new Date(), true),
  };
  if (sourceDir) {
    managed.sources[platformId] = resolveRealSafe(sourceDir);
  }
  saveManagedPlugins(managed);
  return {
    ok: true,
    platform: platformId,
    adopted: managed.adopted[platformId],
  };
}

/**
 * 自动纳管所有「先装插件、后装管理器」发现的本地插件（管理器首次启动时可调用）
 */
export function autoAdoptPreExistingPlugins(discoverOpts = {}) {
  const scan = discoverAllLocalPlugins(discoverOpts);
  const newlyAdopted = [];
  for (const p of scan.plugins) {
    if (p.discoveredPreExisting) {
      const res = adoptDiscoveredPlugin(p.id, { discoverOpts });
      if (res.ok) newlyAdopted.push({ platform: p.id, version: p.version, installPath: p.installPath });
    }
  }
  return { ok: true, newlyAdopted, scan: discoverAllLocalPlugins(discoverOpts) };
}

/**
 * 为目标插件目录创建配置备份快照（支持一键回滚）
 */
export function backupPluginConfig(platformId, files = []) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapDir = path.join(backupsRootPath(), platformId, stamp);
  ensureDir(snapDir);
  const saved = [];
  for (const filePath of files) {
    if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const base = path.basename(filePath);
      const dst = path.join(snapDir, base);
      fs.copyFileSync(filePath, dst);
      saved.push({ originalPath: filePath, backupFile: base });
    }
  }
  writeJsonAtomic(path.join(snapDir, "_meta.json"), {
    platformId,
    createdAt: formatLocalTime(new Date(), true),
    files: saved,
  });
  return { ok: true, backupId: stamp, snapDir, files: saved };
}

/**
 * 从最近一次备份一键回滚插件配置文件
 */
export function rollbackPluginConfig(platformId, backupId = null) {
  const dir = path.join(backupsRootPath(), platformId);
  if (!fs.existsSync(dir)) {
    return { ok: false, error: `平台 ${platformId} 暂无可回滚的备份快照。` };
  }
  const snaps = fs.readdirSync(dir).sort().reverse();
  const pick = backupId && snaps.includes(backupId) ? backupId : snaps[0];
  if (!pick) return { ok: false, error: "未找到有效备份快照。" };

  const snapDir = path.join(dir, pick);
  const meta = readJsonSafe(path.join(snapDir, "_meta.json"), null);
  if (!meta || !Array.isArray(meta.files)) {
    return { ok: false, error: "备份快照元数据损坏。" };
  }
  const restored = [];
  for (const item of meta.files) {
    const src = path.join(snapDir, item.backupFile);
    if (fs.existsSync(src)) {
      ensureDir(path.dirname(item.originalPath));
      fs.copyFileSync(src, item.originalPath);
      restored.push(item.originalPath);
    }
  }
  return { ok: true, platformId, backupId: pick, restored };
}

/**
 * 从本地源码目录安全同步 Antigravity 插件产物到目标插件目录（先备份原配置再逐字节校验）
 */
export function syncAntigravityPluginFromSource({
  sourceDir,
  targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "agy-ledger-memory"),
} = {}) {
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    return { ok: false, error: `源目录不存在: ${sourceDir}` };
  }
  const srcRoot = resolveRealSafe(sourceDir);
  const pluginSrc = path.join(srcRoot, "plugin");
  const distSrc = path.join(srcRoot, "dist");
  if (!fs.existsSync(pluginSrc) || !fs.existsSync(distSrc)) {
    return { ok: false, error: "源目录缺少 plugin/ 或 dist/（请先执行构建）。" };
  }

  // 先备份原有配置（支持一键回滚）
  const backup = backupPluginConfig("antigravity", [
    path.join(targetDir, "plugin.json"),
    path.join(targetDir, "mcp_config.json"),
    path.join(targetDir, "hooks.json"),
  ]);

  const copyPairs = [
    [path.join(pluginSrc, "plugin.json"), path.join(targetDir, "plugin.json")],
    [path.join(pluginSrc, "mcp_config.json"), path.join(targetDir, "mcp_config.json")],
    [path.join(pluginSrc, "hooks.json"), path.join(targetDir, "hooks.json")],
    [path.join(pluginSrc, "assets", "logo.svg"), path.join(targetDir, "assets", "logo.svg")],
    [path.join(pluginSrc, "rules", "AGENTS.md"), path.join(targetDir, "rules", "AGENTS.md")],
    [path.join(pluginSrc, "skills", "ledger-workflow", "SKILL.md"), path.join(targetDir, "skills", "ledger-workflow", "SKILL.md")],
    [path.join(distSrc, "mcp-server.mjs"), path.join(targetDir, "dist", "mcp-server.mjs")],
    [path.join(distSrc, "hook-dispatch.mjs"), path.join(targetDir, "dist", "hook-dispatch.mjs")],
    [path.join(distSrc, "workbench.html"), path.join(targetDir, "dist", "workbench.html")],
  ];

  let synced = 0;
  for (const [src, dst] of copyPairs) {
    if (!fs.existsSync(src)) continue;
    ensureDir(path.dirname(dst));
    const buf = fs.readFileSync(src);
    writeFileAtomic(dst, buf.toString("utf8"));
    const verify = fs.readFileSync(dst);
    if (!buf.equals(verify)) {
      return { ok: false, error: `逐字节回读校验失败: ${path.basename(dst)}`, backupId: backup.backupId };
    }
    synced++;
  }

  adoptDiscoveredPlugin("antigravity", {
    sourceDir: srcRoot,
    discoverOpts: { agyPluginsDir: path.dirname(targetDir) },
  });

  return {
    ok: true,
    platform: "antigravity",
    syncedFiles: synced,
    targetDir,
    backupId: backup.backupId,
  };
}

/**
 * 一键启用或停用某平台的台账服务（严格备份、不破坏用户原有配置、不修改 DSH cordis.patch.yml）
 */
export function togglePlatformService(platformId, enabled, { homeDir = os.homedir() } = {}) {
  const on = Boolean(enabled);
  setPlatformEnabledState(platformId, on);

  if (platformId === "codex") {
    const cfgPath = path.join(homeDir, ".codex", "config.toml");
    if (fs.existsSync(cfgPath)) {
      const bk = backupPluginConfig("codex", [cfgPath]);
      let text = fs.readFileSync(cfgPath, "utf8");
      const blockRe = /(\[mcp_servers\.ledger_memory\][\s\S]*?)(\r?\n\[|$)/;
      const m = text.match(blockRe);
      if (m) {
        let block = m[1];
        if (/^\s*enabled\s*=/m.test(block)) {
          block = block.replace(/^\s*enabled\s*=\s*(true|false)/m, `enabled = ${on ? "true" : "false"}`);
        } else {
          block = block.trimEnd() + `\nenabled = ${on ? "true" : "false"}\n`;
        }
        text = text.replace(blockRe, `${block}${m[2]}`);
        writeFileAtomic(cfgPath, text);
      }
      return { ok: true, platform: "codex", enabled: on, backupId: bk.backupId, note: "已更新 Codex config.toml 启用态（重启 Codex 会话生效）" };
    }
    return { ok: true, platform: "codex", enabled: on, note: "已记录全局开关" };
  }

  if (platformId === "pi") {
    const piCfgPath = path.join(homeDir, ".pi", "agent", "ledger-memory.json");
    const prev = readJsonSafe(piCfgPath, {});
    if (fs.existsSync(piCfgPath)) backupPluginConfig("pi", [piCfgPath]);
    writeJsonAtomic(piCfgPath, { ...prev, enabled: on, updatedAt: formatLocalTime(new Date(), true) });
    return { ok: true, platform: "pi", enabled: on, note: "已更新 Pi 扩展运行开关（立即生效）" };
  }

  if (platformId === "opencode") {
    const ocDir =
      process.env.OPENCODE_CONFIG_DIR && process.env.OPENCODE_CONFIG_DIR.trim()
        ? path.resolve(process.env.OPENCODE_CONFIG_DIR.trim())
        : path.join(homeDir, ".config", "opencode");
    const ocCfgPath = path.join(ocDir, "opencode.json");
    if (fs.existsSync(ocCfgPath)) {
      const cfg = readJsonSafe(ocCfgPath, null);
      if (cfg?.mcp?.servers?.["ledger-memory"]) {
        const bk = backupPluginConfig("opencode", [ocCfgPath]);
        cfg.mcp.servers["ledger-memory"].enabled = on;
        writeJsonAtomic(ocCfgPath, cfg);
        return {
          ok: true,
          platform: "opencode",
          enabled: on,
          backupId: bk.backupId,
          note: "已更新 OpenCode opencode.json 与全局开关（Hook 立即生效，MCP 重启生效）",
        };
      }
    }
    return { ok: true, platform: "opencode", enabled: on, note: "已切换 OpenCode 服务开关（Hook 引擎将立即生效）。" };
  }

  if (platformId === "dsh") {
    return {
      ok: true,
      platform: "dsh",
      enabled: on,
      note: "已切换 DSH ⇄ Daemon 协同开关（遵循安全红线，DSH 宿主内插件启停请在 DSH 设置面板管理，绝不擅改 cordis.patch.yml）。",
    };
  }

  return {
    ok: true,
    platform: platformId,
    enabled: on,
    note: `已切换 ${platformId} 服务开关为 ${on ? "开启" : "暂停"}（Hook 引擎将立即生效）。`,
  };
}

