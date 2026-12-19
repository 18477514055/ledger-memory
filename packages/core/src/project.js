/**
 * 项目清单、V3/V2 路径解析、会话锁与项目生命周期管理
 *
 * 严格兼容 DSH V3 协议：
 * - 清单文件名固定为 .dsh-ledger.json
 * - V3 新建项目默认 memoryRoot = "<项目名>-ledger-memory"
 * - 会话锁与已知项目注册表均落在 PLUGIN_DATA（不污染任何工作区）
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  countLines,
  ensureDir,
  formatLocalTime,
  getLegacyDataDirs,
  getPluginDataDir,
  isAbsoluteAnywhere,
  isUnderReal,
  normalizePathKey,
  normalizeSessionKey,
  readJsonSafe,
  readTextSafe,
  resolveRealSafe,
  withFileLock,
  writeFileAtomic,
  writeJsonAtomic,
} from "./utils.js";
import {
  MANIFEST_FILE,
  MANIFEST_FILE_LEGACY,
  MANIFEST_FILE_V4,
  PROTOCOL_V4,
  findManifestFile,
  fingerprintBrandOf,
  hasAnyManifest,
  manifestFileNameOf,
  protocolVersionOf,
} from "./protocol.js";
import { extractFingerprint, newProjectId, scanFingerprints, stampFingerprint } from "./fingerprint.js";
import { resolveEffectiveSettings } from "./settings.js";
import { estimateTranscriptPressure, resolveTranscriptPath } from "./logs-capsule.js";
import { syncManifestMirror, verifyManifestMirror, writeManifestSynced } from "./manifest-mirror.js";

export { MANIFEST_FILE, MANIFEST_FILE_V4, MANIFEST_FILE_LEGACY };
export const CORE_RESERVED_NAMES = new Set([
  "ledger",
  "decisions",
  "journal",
  "goals",
  "lessons",
  "principles",
]);

function locksFilePath() {
  return path.join(getPluginDataDir(), "locks.json");
}

function registryFilePath() {
  return path.join(getPluginDataDir(), "projects.json");
}

function sessionContextFilePath() {
  return path.join(getPluginDataDir(), "session-context.json");
}

/** 判断某目录是否为插件自身安装目录（防止 MCP 进程默认 cwd 误判为用户项目） */
export function isPluginInstallDir(dirPath) {
  if (!dirPath) return false;
  try {
    const norm = normalizePathKey(dirPath);
    const defaultInstall = normalizePathKey(
      path.join(os.homedir(), ".gemini", "config", "plugins", "agy-ledger-memory")
    );
    if (norm === defaultInstall) return true;
    const pj = path.join(dirPath, "plugin.json");
    if (fs.existsSync(pj)) {
      const m = readJsonSafe(pj, null);
      if (m?.name === "agy-ledger-memory") return true;
    }
  } catch {
    // 忽略
  }
  return false;
}

/** 由 Hook / 插件实时写入当前会话的真实 cwd / workspacePaths / transcriptPath，供 Daemon 与看板共享（按 platform+sessionId 隔离） */
export function recordSessionContext(
  conversationId,
  { cwd = null, workspacePaths = [], transcriptPath = null, platform = null } = {}
) {
  try {
    return withFileLock("session-context", () => {
      const store = readJsonSafe(sessionContextFilePath(), { sessions: {}, lastActive: null });
      const cleanWs = (Array.isArray(workspacePaths) ? workspacePaths : [])
        .filter((p) => typeof p === "string" && p.trim() && !isPluginInstallDir(p) && fs.existsSync(p))
        .map((p) => resolveRealSafe(p));
      const cleanCwd =
        cwd && !isPluginInstallDir(cwd) && fs.existsSync(cwd)
          ? resolveRealSafe(cwd)
          : cleanWs[0] || null;

      const now = Date.now();
      const rawCid = conversationId || "default";
      const key = normalizeSessionKey(rawCid, platform);
      const prev = store.sessions?.[key] || {};
      const entry = {
        conversationId: rawCid,
        sessionKey: key,
        platform: platform || prev.platform || null,
        cwd: cleanCwd || prev.cwd || null,
        workspacePaths: cleanWs.length > 0 ? cleanWs : prev.workspacePaths || [],
        transcriptPath: transcriptPath || prev.transcriptPath || null,
        updatedAt: now,
      };

      store.sessions = store.sessions || {};
      store.sessions[key] = entry;
      const entries = Object.entries(store.sessions)
        .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
        .slice(0, 80);
      store.sessions = Object.fromEntries(entries);
      if (entry.cwd || entry.workspacePaths.length > 0) {
        store.lastActive = entry;
      }
      writeJsonAtomic(sessionContextFilePath(), store);
      return entry;
    });
  } catch {
    return null;
  }
}

/** 读取指定会话或最近活跃会话的真实工作区上下文 */
export function getSessionContext(conversationId = null, platform = null) {
  const store = readJsonSafe(sessionContextFilePath(), { sessions: {}, lastActive: null });
  if (conversationId) {
    const key = normalizeSessionKey(conversationId, platform);
    // A missing explicit session must not inherit the last user's project or transcript.
    return store.sessions?.[key] || null;
  }
  return store.lastActive || null;
}

/** 收集所有近期已知工作区路径（供看板自动发现子项目） */
export function getKnownWorkspacePaths() {
  const store = readJsonSafe(sessionContextFilePath(), { sessions: {}, lastActive: null });
  const set = new Set();
  const add = (p) => {
    if (p && !isPluginInstallDir(p) && fs.existsSync(p)) set.add(resolveRealSafe(p));
  };
  if (store.lastActive) {
    add(store.lastActive.cwd);
    for (const w of store.lastActive.workspacePaths || []) add(w);
  }
  for (const s of Object.values(store.sessions || {})) {
    add(s?.cwd);
    for (const w of s?.workspacePaths || []) add(w);
  }
  return Array.from(set);
}

/** 读取所有会话锁 */
export function loadLocks() {
  return readJsonSafe(locksFilePath(), {});
}

/** 获取指定会话锁定的项目目录（若目录已不存在则自动失效清理） */
export function getSessionLock(conversationId) {
  if (!conversationId) return null;
  const locks = loadLocks();
  const entry = locks[conversationId];
  if (!entry || !entry.projectRoot) return null;
  if (!fs.existsSync(entry.projectRoot)) {
    delete locks[conversationId];
    writeJsonAtomic(locksFilePath(), locks);
    return null;
  }
  return entry;
}

/** 设置或解除会话锁定（写入 PLUGIN_DATA，不碰工作区） */
export function setSessionLock(conversationId, targetPath, cwd = process.cwd()) {
  if (!conversationId) {
    throw new Error("缺少 conversationId，无法记录会话锁。");
  }
  const locks = loadLocks();
  if (!targetPath || targetPath === "off" || targetPath === "unlock") {
    const prev = locks[conversationId] || null;
    delete locks[conversationId];
    writeJsonAtomic(locksFilePath(), locks);
    return { locked: false, previous: prev };
  }
  const resolved = isAbsoluteAnywhere(targetPath)
    ? resolveRealSafe(targetPath)
    : resolveRealSafe(path.join(cwd, targetPath));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`锁定目标目录不存在或不是文件夹: ${resolved}`);
  }
  const entry = {
    projectRoot: resolved,
    lockedAt: formatLocalTime(new Date(), true),
  };
  locks[conversationId] = entry;
  writeJsonAtomic(locksFilePath(), locks);
  registerKnownProject(resolved);
  return { locked: true, ...entry };
}

/** 登记已知项目到 ~/.ledger-memory/projects.json（带文件锁防多 Agent 并发写冲突） */
export function registerKnownProject(projectRoot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return;
  const realRoot = resolveRealSafe(projectRoot);
  const found = findManifestFile(realRoot);
  if (!found) return;
  const manifest = readJsonSafe(found.absPath, null);
  withFileLock("projects", () => {
    const list = readJsonSafe(registryFilePath(), []);
    const key = normalizePathKey(realRoot);
    const now = formatLocalTime(new Date(), true);
    const item = {
      projectRoot: realRoot,
      name: path.basename(realRoot),
      projectId: manifest?.projectId || null,
      protocolVersion: protocolVersionOf(manifest, found.fileName),
      manifestFile: found.fileName,
      lastSeenAt: now,
    };
    const next = list.filter((p) => normalizePathKey(p.projectRoot) !== key);
    next.unshift(item);
    writeJsonAtomic(registryFilePath(), next.slice(0, 120));
  });
}

/** 从历史 DSH / Antigravity 数据目录只读聚合已知项目路径 */
function collectLegacyKnownProjectRoots() {
  const roots = [];
  for (const leg of getLegacyDataDirs()) {
    if (!fs.existsSync(leg.dir)) continue;
    // 1. DSH board-roots.json
    const dshRoots = readJsonSafe(path.join(leg.dir, "board-roots.json"), null);
    if (dshRoots && typeof dshRoots === "object") {
      if (Array.isArray(dshRoots.roots)) {
        for (const r of dshRoots.roots) {
          if (typeof r === "string") roots.push(r);
          else if (typeof r?.root === "string") roots.push(r.root);
        }
      }
      if (dshRoots.sessions && typeof dshRoots.sessions === "object") {
        for (const v of Object.values(dshRoots.sessions)) {
          if (typeof v === "string") roots.push(v);
          else if (typeof v?.root === "string") roots.push(v.root);
        }
      }
    }
    // 2. AGY projects.json
    const agyProjects = readJsonSafe(path.join(leg.dir, "projects.json"), null);
    if (Array.isArray(agyProjects)) {
      for (const p of agyProjects) {
        if (typeof p?.projectRoot === "string") roots.push(p.projectRoot);
      }
    }
  }
  return roots;
}

/** 列出所有已登记且仍存在的项目（聚合主目录 + 历史 DSH/AGY 目录 + Hook 工作区子目录） */
export function listKnownProjects(extraWorkspaceRoots = []) {
  const saved = readJsonSafe(registryFilePath(), []);
  const byKey = new Map();

  const tryAddRoot = (rawDir, fallbackLastSeen = "") => {
    if (!rawDir || isPluginInstallDir(rawDir) || !fs.existsSync(rawDir)) return;
    const found = findManifestFile(rawDir);
    if (!found) return;
    const realRoot = resolveRealSafe(rawDir);
    const key = normalizePathKey(realRoot);
    if (byKey.has(key)) return;
    const m = readJsonSafe(found.absPath, {});
    byKey.set(key, {
      projectRoot: realRoot,
      name: path.basename(realRoot),
      projectId: m.projectId || null,
      protocolVersion: protocolVersionOf(m, found.fileName),
      manifestFile: found.fileName,
      lastSeenAt: fallbackLastSeen || m.updatedAt || "",
    });
  };

  for (const item of saved) {
    if (item?.projectRoot) tryAddRoot(item.projectRoot, item.lastSeenAt || "");
  }
  for (const legRoot of collectLegacyKnownProjectRoots()) {
    tryAddRoot(legRoot);
  }

  const allRoots = [
    ...(Array.isArray(extraWorkspaceRoots) ? extraWorkspaceRoots : []).filter((p) => !isPluginInstallDir(p)),
    ...getKnownWorkspacePaths(),
  ];

  for (const ws of allRoots) {
    if (!ws || !fs.existsSync(ws)) continue;
    const candidates = [ws];
    try {
      for (const ent of fs.readdirSync(ws, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.name.startsWith(".") && ent.name !== "node_modules") {
          candidates.push(path.join(ws, ent.name));
        }
      }
    } catch {
      // 忽略无法读取的目录
    }
    for (const dir of candidates) {
      tryAddRoot(dir);
    }
  }

  return Array.from(byKey.values());
}

/**
 * 解析当前生效的项目根目录（5 级精准解析，同时兼容 V4 与 V3/V2 清单）
 */
export function resolveProjectRoot({ projectRoot, cwd, conversationId, platform } = {}) {
  const ctx = getSessionContext(conversationId, platform);
  const rawCwd = cwd || process.cwd();
  const effectiveCwd = isPluginInstallDir(rawCwd)
    ? (ctx?.cwd || ctx?.workspacePaths?.[0] || rawCwd)
    : rawCwd;

  if (projectRoot) {
    const abs = isAbsoluteAnywhere(projectRoot)
      ? resolveRealSafe(projectRoot)
      : resolveRealSafe(path.join(effectiveCwd, projectRoot));
    return { projectRoot: abs, source: "explicit" };
  }

  const baseCwd = resolveRealSafe(effectiveCwd);
  if (!isPluginInstallDir(baseCwd) && hasAnyManifest(baseCwd)) {
    return { projectRoot: baseCwd, source: "cwd" };
  }

  const targetCid = conversationId || ctx?.conversationId;
  if (targetCid) {
    const lock = getSessionLock(normalizeSessionKey(targetCid, platform));
    if (lock?.projectRoot) {
      return { projectRoot: resolveRealSafe(lock.projectRoot), source: "lock" };
    }
  }

  if (ctx?.cwd && !isPluginInstallDir(ctx.cwd)) {
    const ctxRoot = resolveRealSafe(ctx.cwd);
    if (hasAnyManifest(ctxRoot)) {
      return { projectRoot: ctxRoot, source: "hook-context" };
    }
    return { projectRoot: ctxRoot, source: "hook-context-uninitialized" };
  }

  return { projectRoot: baseCwd, source: "cwd-uninitialized" };
}

/** 读取项目清单（自动优先 .ledger-memory.json，无损回退 .dsh-ledger.json 并记录原文件名） */
export function readManifest(projectRoot) {
  const found = findManifestFile(projectRoot);
  if (!found) return null;
  const manifest = readJsonSafe(found.absPath, null);
  if (!manifest) return null;
  // 记录来源文件名（不落盘），保证老项目在未显式迁移前原样写回 .dsh-ledger.json
  Object.defineProperty(manifest, "_manifestFile", {
    value: found.fileName,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  registerKnownProject(projectRoot);
  return manifest;
}

/** 写入项目清单（自动更新 updatedAt，保留原清单文件名并同步写入子目录镜像 D303） */
export function writeManifest(projectRoot, manifest) {
  const fileName = manifestFileNameOf(manifest, projectRoot);
  const next = {
    ...manifest,
    updatedAt: formatLocalTime(new Date(), false),
  };
  Object.defineProperty(next, "_manifestFile", {
    value: fileName,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const syncResult = writeManifestSynced(projectRoot, next);
  registerKnownProject(projectRoot);
  if (syncResult.mirrorFailed) {
    next._lastMirrorError = syncResult.mirrorError;
  }
  return next;
}

/**
 * 计算项目各类记忆路径（严格守卫路径边界，防止越界逃逸）
 */
export function resolveProjectPaths(projectRoot, manifest) {
  const root = resolveRealSafe(projectRoot);
  const isV3 = Boolean(manifest?.memoryRoot);
  const memoryRoot = isV3 ? path.join(root, manifest.memoryRoot) : root;

  if (!isUnderReal(root, memoryRoot)) {
    throw new Error(`安全拒绝：memoryRoot 越界 (${manifest.memoryRoot})`);
  }

  const safeJoin = (rel) => {
    if (!rel) return null;
    if (isAbsoluteAnywhere(rel)) {
      throw new Error(`安全拒绝：清单中不允许绝对路径 (${rel})`);
    }
    const target = path.join(memoryRoot, rel);
    if (!isUnderReal(memoryRoot, target)) {
      throw new Error(`安全拒绝：记忆路径越界 (${rel})`);
    }
    return target;
  };

  const manifestFile = manifestFileNameOf(manifest, root);
  const protoVer = protocolVersionOf(manifest, manifestFile);
  return {
    projectRoot: root,
    manifestFile,
    manifestPath: path.join(root, manifestFile),
    memoryRoot,
    isV3,
    isV4: protoVer >= PROTOCOL_V4,
    protocolVersion: protoVer,
    activePath: safeJoin(manifest?.active || "LEDGER.md"),
    journalPath: safeJoin(manifest?.journal || "JOURNAL.md"),
    principlesPath: safeJoin(manifest?.principles || "PRINCIPLES.md"),
    decisionsDir: manifest?.decisionsDir ? safeJoin(manifest.decisionsDir) : null,
    decisionsFile: manifest?.decisions ? safeJoin(manifest.decisions) : null,
    goalsDir: manifest?.goalsDir ? safeJoin(manifest.goalsDir) : null,
    lessonsDir: manifest?.lessonsDir ? safeJoin(manifest.lessonsDir) : null,
    archiveDir: safeJoin(manifest?.archiveDir || "_ledger-archive"),
    logDir: manifest?.logDir ? safeJoin(manifest.logDir) : safeJoin("_ledger-log"),
    stashDir: safeJoin(manifest?.stashDir || "_stash"),
    handoffDir: safeJoin(manifest?.handoffDir || "_handoff"),
    extensionsDir: safeJoin("extensions"),
    backupDir: safeJoin("_backup"),
    securityPath: safeJoin("SECURITY.md"),
  };
}

/** 扫描当前容器工作区下的候选子项目（用于未锁定时的引导提示） */
export function discoverSubprojects(workspaceRoot) {
  const found = [];
  try {
    for (const ent of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const full = path.join(workspaceRoot, ent.name);
      if (hasAnyManifest(full)) {
        found.push({ name: ent.name, path: full });
      }
    }
  } catch {
    // 忽略
  }
  return found;
}

/**
 * ledger_init：初始化或补齐项目台账（新建默认 V4 中立协议，可选 protocol:"v3"；绝不偷偷升级既有老项目）
 */
export function initProjectLedger(projectRoot, options = {}) {
  const root = resolveRealSafe(projectRoot);
  ensureDir(root);
  const existing = readManifest(root);
  const now = formatLocalTime(new Date(), false);
  const projectName = path.basename(root);

  const isBrandNew = !existing;
  const wantFlat = options.layout === "flat";
  const wantV3 = options.protocol === "v3" || Number(options.protocolVersion) === 3;
  const memoryRootRel = existing
    ? existing.memoryRoot
    : wantFlat
      ? undefined
      : (options.memoryRoot || `${projectName}-ledger-memory`);

  const targetProtocol = existing
    ? protocolVersionOf(existing)
    : wantFlat
      ? 2
      : wantV3
        ? 3
        : PROTOCOL_V4;
  const manifestFile = existing
    ? manifestFileNameOf(existing, root)
    : targetProtocol >= PROTOCOL_V4
      ? MANIFEST_FILE_V4
      : MANIFEST_FILE_LEGACY;

  const manifest = {
    ...existing,
    version: existing?.version || 1,
    protocolVersion: targetProtocol,
    projectId: existing?.projectId || newProjectId(),
    active: options.active || existing?.active || "LEDGER.md",
    archiveDir: options.archiveDir || existing?.archiveDir || "_ledger-archive",
    maxActiveLines: Number(options.maxActiveLines) || existing?.maxActiveLines || 350,
    autoGitAdd: existing?.autoGitAdd ?? false,
    archiveWeekMode: options.archiveWeekMode || existing?.archiveWeekMode || "month",
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    logDir: options.logDir || existing?.logDir || "_ledger-log",
    logLevels: options.logLevels || existing?.logLevels || {
      L0: true,
      L1: true,
      L2: true,
      L3: false,
      L4: true,
    },
    revision: existing?.revision || 1,
    journal: options.journal || existing?.journal || "JOURNAL.md",
    principles: options.principles || existing?.principles || "PRINCIPLES.md",
    changeRegisterMax: Number(options.changeRegisterMax) || existing?.changeRegisterMax || 12,
    decisionsDir: options.decisionsDir || existing?.decisionsDir || "decisions",
    lessonsDir: options.lessonsDir || existing?.lessonsDir || "lessons",
    goalsDir: options.goalsDir || existing?.goalsDir || "goals",
    ...(memoryRootRel ? { memoryRoot: memoryRootRel } : {}),
  };
  Object.defineProperty(manifest, "_manifestFile", {
    value: manifestFile,
    enumerable: false,
    configurable: true,
    writable: true,
  });

  const paths = resolveProjectPaths(root, manifest);
  ensureDir(paths.memoryRoot);
  ensureDir(paths.archiveDir);
  ensureDir(paths.logDir);
  ensureDir(paths.stashDir);
  ensureDir(paths.handoffDir);
  if (paths.decisionsDir) ensureDir(paths.decisionsDir);
  if (paths.lessonsDir) ensureDir(paths.lessonsDir);
  if (paths.goalsDir) ensureDir(paths.goalsDir);

  const created = [];
  const settings = resolveEffectiveSettings(manifest);
  const fpBrand = fingerprintBrandOf(manifest);
  const maybeStamp = (content, kind, key) =>
    settings.autoStampFingerprint
      ? stampFingerprint(content, { kind, project: manifest.projectId, key, brand: fpBrand })
      : content;

  if (!fs.existsSync(paths.activePath)) {
    const initialActive = options.initialActiveContent ||
      `# ${projectName} · 项目台账\n\n## 一、项目概览与当前状态\n- 初始化时间：${now}\n- 协议版本：V${manifest.protocolVersion}\n\n## 二、当前进展与下一步\n- [ ] 待补充项目目标与任务清单\n\n## 三、变更登记\n- ${now} [init] 初始化项目台账（rev 1）\n`;
    writeFileAtomic(paths.activePath, maybeStamp(initialActive, "active", "LEDGER.md"));
    created.push(path.relative(root, paths.activePath));
  }

  if (!fs.existsSync(paths.journalPath)) {
    const initialJournal = `# 回合流水（JOURNAL）\n\n## ${now.slice(0, 10)}\n- [${now.slice(11)}] 初始化项目台账。\n`;
    writeFileAtomic(paths.journalPath, maybeStamp(initialJournal, "journal", "JOURNAL.md"));
    created.push(path.relative(root, paths.journalPath));
  }

  if (!fs.existsSync(paths.principlesPath)) {
    const initialPrinciples = `# 根本原则（PRINCIPLES）\n\n> 本文件仅限使用者本人修改或批准提案，模型严禁擅自覆盖。\n`;
    writeFileAtomic(paths.principlesPath, maybeStamp(initialPrinciples, "principles", "PRINCIPLES.md"));
    created.push(path.relative(root, paths.principlesPath));
  }

  if (paths.isV3 && !fs.existsSync(paths.securityPath)) {
    const secDoc = `# 安全与隔离说明（SECURITY）\n\n本目录为 V${manifest.protocolVersion} 记忆隔离目录（\`${manifest.memoryRoot}/\`），由 \`.gitignore\` 与路径边界守卫共同隔离。\n模型严禁将本目录内的个人记忆、活动日志或逐字原话暂存并推送到公开代码仓库。\n`;
    writeFileAtomic(paths.securityPath, maybeStamp(secDoc, "security", "SECURITY.md"));
    created.push(path.relative(root, paths.securityPath));
  }

  // V3/V4 项目自动确保 .gitignore 含有记忆目录隔离规则
  if (paths.isV3) {
    const giPath = path.join(root, ".gitignore");
    const giRule = `${manifest.memoryRoot}/`;
    const giExisting = readTextSafe(giPath) || "";
    const giLines = giExisting.split(/\r?\n/).map((l) => l.trim());
    if (!giLines.includes(giRule) && !giLines.includes(`/${giRule}`)) {
      const appended = (giExisting.endsWith("\n") || giExisting === "" ? giExisting : giExisting + "\n") +
        `\n# 项目台账 V${manifest.protocolVersion} 记忆目录隔离\n${giRule}\n${manifestFile}\n`;
      writeFileAtomic(giPath, appended);
    }
  }

  writeManifest(root, manifest);
  return {
    ok: true,
    isBrandNew,
    projectRoot: root,
    manifest,
    paths,
    created,
  };
}

/**
 * ledger_status：只读报告项目台账完整状态
 */
export function getProjectStatus(projectRoot, conversationId = null) {
  const root = resolveRealSafe(projectRoot);
  const manifest = readManifest(root);
  const lock = conversationId ? getSessionLock(conversationId) : null;

  if (!manifest) {
    const subprojects = discoverSubprojects(root);
    return {
      initialized: false,
      projectRoot: root,
      lock,
      subprojects,
      message: subprojects.length > 0
        ? `当前目录未建立台账，但检测到 ${subprojects.length} 个已建台账的子项目，可用 ledger_lock 锁定。`
        : "当前目录尚未初始化项目台账，请征得使用者同意后调用 ledger_init。",
    };
  }

  const paths = resolveProjectPaths(root, manifest);
  const settings = resolveEffectiveSettings(manifest);
  const activeText = readTextSafe(paths.activePath) || "";
  const activeLines = countLines(activeText);

  const countFiles = (dir) => {
    if (!dir || !fs.existsSync(dir)) return 0;
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length;
    } catch {
      return 0;
    }
  };

  const transcriptPath = resolveTranscriptPath(conversationId);
  const contextPressure = estimateTranscriptPressure(transcriptPath, settings.estimatedContextChars, {
    compactionLimitTokens: settings.compactionLimitTokens || null,
  });

  return {
    initialized: true,
    projectRoot: root,
    protocolVersion: protocolVersionOf(manifest, paths.manifestFile),
    manifestFile: paths.manifestFile,
    projectId: manifest.projectId || null,
    memoryRoot: paths.memoryRoot,
    revision: manifest.revision || 1,
    activeFile: path.relative(root, paths.activePath).replace(/\\/g, "/"),
    activeLines,
    maxActiveLines: settings.maxActiveLines,
    overLineLimit: activeLines > settings.maxActiveLines,
    counts: {
      decisions: countFiles(paths.decisionsDir),
      goals: countFiles(paths.goalsDir),
      lessons: countFiles(paths.lessonsDir),
      handoffs: countFiles(paths.handoffDir),
    },
    logLevels: settings.logLevels,
    settingPrecedence: settings.settingPrecedence,
    blockInjection: settings.blockInjection,
    contextPressure,
    lock,
    manifest,
  };
}

/**
 * 当记忆文件在预期路径消失（被改名或搬家）时，利用三处指纹机械寻回
 */
export function locateRelocatedMemoryFile(memoryRoot, projectId, kind, key) {
  if (!memoryRoot || !fs.existsSync(memoryRoot)) return null;
  const scanned = scanFingerprints(memoryRoot, projectId || null);
  const hit = scanned.found.find(
    (item) =>
      item.fp?.kind === kind &&
      (item.fp?.key === key || (!key && item.fp?.key))
  );
  if (!hit) return null;
  return {
    relocated: true,
    absPath: hit.absPath,
    relPath: hit.path,
    fp: hit.fp,
    warning: `文件已被改名或搬家：预期位置未找到 ${kind}/${key}，但通过指纹机械寻回于 \`${hit.path}\`。`,
  };
}

/**
 * 当 .dsh-ledger.json 清单丢失时，从目录内现存指纹记忆文件反查项目 ID 与记忆布局并重建清单
 */
export function recoverManifestFromFingerprints(projectRoot, { write = false } = {}) {
  const root = resolveRealSafe(projectRoot);
  const scanned = scanFingerprints(root, null);
  if (scanned.found.length === 0) {
    return { ok: false, recovered: false, reason: "目录内未扫描到任何有效的 dsh-ledger-fp 指纹文件。" };
  }

  // 按 projectId 频次选出主项目身份
  const counts = new Map();
  for (const item of scanned.found) {
    const pid = item.fp.project;
    counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  const [projectId] = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0];
  const mine = scanned.found.filter((i) => i.fp.project === projectId);

  // 判断是否为 V3 子目录（首段含 -ledger-memory）
  let memoryRootRel = null;
  for (const item of mine) {
    const seg0 = item.path.split("/")[0];
    if (seg0 && seg0.endsWith("-ledger-memory")) {
      memoryRootRel = seg0;
      break;
    }
  }

  const relInMem = (p) => (memoryRootRel && p.startsWith(`${memoryRootRel}/`) ? p.slice(memoryRootRel.length + 1) : p);
  const activeItem = mine.find((i) => i.fp.kind === "active");
  const journalItem = mine.find((i) => i.fp.kind === "journal");
  const prinItem = mine.find((i) => i.fp.kind === "principles");

  const hasV4Brand = mine.some((i) => i.fp?.brand === "v4");
  const recoveredProtocol = hasV4Brand ? PROTOCOL_V4 : memoryRootRel ? 3 : 2;
  const recoveredManifestFile = recoveredProtocol >= PROTOCOL_V4 ? MANIFEST_FILE_V4 : MANIFEST_FILE_LEGACY;

  const now = formatLocalTime(new Date(), false);
  const recoveredManifest = {
    version: 1,
    protocolVersion: recoveredProtocol,
    projectId,
    active: activeItem ? relInMem(activeItem.path) : "LEDGER.md",
    archiveDir: "_ledger-archive",
    maxActiveLines: 350,
    autoGitAdd: false,
    archiveWeekMode: "month",
    createdAt: now,
    updatedAt: now,
    logDir: "_ledger-log",
    logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
    revision: 1,
    journal: journalItem ? relInMem(journalItem.path) : "JOURNAL.md",
    principles: prinItem ? relInMem(prinItem.path) : "PRINCIPLES.md",
    changeRegisterMax: 12,
    decisionsDir: "decisions",
    lessonsDir: "lessons",
    goalsDir: "goals",
    ...(memoryRootRel ? { memoryRoot: memoryRootRel } : {}),
  };
  Object.defineProperty(recoveredManifest, "_manifestFile", {
    value: recoveredManifestFile,
    enumerable: false,
    configurable: true,
    writable: true,
  });

  if (write) {
    writeManifest(root, recoveredManifest);
  }

  return {
    ok: true,
    recovered: write,
    projectId,
    matchedFiles: mine.length,
    manifest: recoveredManifest,
    kindsFound: Array.from(new Set(mine.map((i) => i.fp.kind))),
  };
}

/**
 * ledger_conform：检查既有项目台账合规性，能修的只做加法（支持清单指纹恢复与记忆目录补铺指纹）
 */
export function conformProjectLedger(projectRoot, { fix = false, stampAll = false } = {}) {
  const root = resolveRealSafe(projectRoot);
  let manifest = readManifest(root);
  if (!manifest) {
    const rec = recoverManifestFromFingerprints(root, { write: fix });
    if (rec.ok) {
      if (!fix) {
        return {
          ok: false,
          recoverable: true,
          issues: [`缺少 .dsh-ledger.json 清单，但通过指纹反查到项目 ${rec.projectId}（${rec.matchedFiles} 个记忆文件），传 fix=true 可自动重建清单。`],
          fixed: [],
          recoveredPreview: rec,
        };
      }
      manifest = rec.manifest;
    } else {
      return { ok: false, issues: ["缺少 .dsh-ledger.json 清单"], fixed: [] };
    }
  }
  const paths = resolveProjectPaths(root, manifest);
  const issues = [];
  const fixed = [];

  if (!manifest.projectId) {
    issues.push("清单缺少 16 位 projectId");
    if (fix) {
      manifest.projectId = newProjectId();
      fixed.push(`补齐 projectId=${manifest.projectId}`);
    }
  }

  const requiredDirs = [
    ["archiveDir", paths.archiveDir],
    ["logDir", paths.logDir],
    ["stashDir", paths.stashDir],
    ["handoffDir", paths.handoffDir],
  ];
  for (const [name, dir] of requiredDirs) {
    if (dir && !fs.existsSync(dir)) {
      issues.push(`缺少目录 ${name} (${path.relative(root, dir)})`);
      if (fix) {
        ensureDir(dir);
        fixed.push(`补建目录 ${name}`);
      }
    }
  }

  if (paths.isV3) {
    const giPath = path.join(root, ".gitignore");
    const giText = readTextSafe(giPath) || "";
    const giRule = `${manifest.memoryRoot}/`;
    if (!giText.includes(giRule)) {
      issues.push(`.gitignore 未包含 V3 记忆目录隔离规则 ${giRule}`);
      if (fix) {
        writeFileAtomic(giPath, (giText ? giText.trimEnd() + "\n" : "") + `${giRule}\n`);
        fixed.push(`追加 .gitignore 规则 ${giRule}`);
      }
    }
  }

  // 检查记忆文件改名/搬家状态
  const relocatedFiles = [];
  const expectedCore = [
    ["active", "LEDGER.md", paths.activePath],
    ["journal", "JOURNAL.md", paths.journalPath],
    ["principles", "PRINCIPLES.md", paths.principlesPath],
  ];
  for (const [kind, key, expectedAbs] of expectedCore) {
    if (expectedAbs && !fs.existsSync(expectedAbs)) {
      const hit = locateRelocatedMemoryFile(paths.memoryRoot, manifest.projectId, kind, key);
      if (hit) {
        relocatedFiles.push({ kind, expectedKey: key, actualRelPath: hit.relPath });
        issues.push(hit.warning);
      }
    }
  }

  // 可选：仅在记忆目录内批量补铺缺失的三处指纹（绝不触碰项目源码）
  let stampedCount = 0;
  const fpBrand = fingerprintBrandOf(manifest);
  if (fix && stampAll && manifest.projectId && fs.existsSync(paths.memoryRoot)) {
    const targets = [
      ["active", "LEDGER.md", paths.activePath],
      ["journal", "JOURNAL.md", paths.journalPath],
      ["principles", "PRINCIPLES.md", paths.principlesPath],
      ["security", "SECURITY.md", paths.securityPath],
    ];
    for (const [kind, key, abs] of targets) {
      if (abs && fs.existsSync(abs) && isUnderReal(paths.memoryRoot, abs)) {
        const raw = readTextSafe(abs) || "";
        if (!extractFingerprint(raw)) {
          writeFileAtomic(abs, stampFingerprint(raw, { kind, project: manifest.projectId, key, brand: fpBrand }));
          stampedCount++;
        }
      }
    }
    for (const [kind, dir] of [
      ["decisions", paths.decisionsDir],
      ["goals", paths.goalsDir],
      ["lessons", paths.lessonsDir],
    ]) {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".md") || ent.name.startsWith("_")) continue;
        const abs = path.join(dir, ent.name);
        if (!isUnderReal(paths.memoryRoot, abs)) continue;
        const raw = readTextSafe(abs) || "";
        if (!extractFingerprint(raw)) {
          writeFileAtomic(abs, stampFingerprint(raw, { kind, project: manifest.projectId, key: ent.name.slice(0, -3), brand: fpBrand }));
          stampedCount++;
        }
      }
    }
    if (stampedCount > 0) fixed.push(`为记忆目录内 ${stampedCount} 个文件补铺三处指纹`);
  }

  // 指纹健康检查
  const fpScan = scanFingerprints(paths.memoryRoot, manifest.projectId);
  if (fpScan.rejected.length > 0) {
    issues.push(`发现 ${fpScan.rejected.length} 个指纹校验异常或项目不匹配的文件`);
  }

  // D303 清单双份同步镜像检查（V3/V4 隔离目录项目）
  const mirrorStatus = verifyManifestMirror(root, manifest);
  if (mirrorStatus.applicable && !mirrorStatus.inSync) {
    const mfName = mirrorStatus.fileName || paths.manifestFile;
    issues.push(
      mirrorStatus.reason === "missing_mirror"
        ? `缺少记忆目录清单镜像 (${manifest.memoryRoot}/${mfName})`
        : `记忆目录清单镜像与项目根内容不一致 (${manifest.memoryRoot}/${mfName})`
    );
    if (fix) {
      const synced = syncManifestMirror(root, manifest);
      if (synced.ok) fixed.push(`已同步修复清单镜像 ${manifest.memoryRoot}/${mfName}`);
    }
  }

  if (fix && fixed.length > 0) {
    writeManifest(root, manifest);
  }

  return {
    ok: issues.length === 0,
    projectRoot: root,
    protocolVersion: manifest.protocolVersion || (paths.isV3 ? 3 : 2),
    issues,
    fixed,
    relocatedFiles,
    stampedCount,
    mirrorStatus: fix && mirrorStatus.applicable ? verifyManifestMirror(root, manifest) : mirrorStatus,
    fingerprintSummary: {
      validCount: fpScan.found.length,
      rejectedCount: fpScan.rejected.length,
    },
  };
}

/**
 * ledger_migrate：支持 V2→V3 隔离搬家（v3）、V3/V2→V4 中立协议渐进升级（v4）、单文件决策拆卡（split），默认 dryRun=true
 */
export function migrateProjectLedger(projectRoot, { op = "v4", dryRun = true } = {}) {
  const root = resolveRealSafe(projectRoot);
  const manifest = readManifest(root);
  if (!manifest) {
    return { ok: false, error: "当前目录没有 .ledger-memory.json 或 .dsh-ledger.json，无法迁移。" };
  }
  const paths = resolveProjectPaths(root, manifest);
  const actions = [];

  if (op === "v4") {
    const curProto = protocolVersionOf(manifest, paths.manifestFile);
    const hasLegacyFile = fs.existsSync(path.join(root, MANIFEST_FILE_LEGACY));
    const scanned = scanFingerprints(paths.memoryRoot, manifest.projectId || null);
    const v3FpFiles = scanned.found.filter((f) => f.fp?.brand === "v3");

    if (curProto >= PROTOCOL_V4 && !hasLegacyFile && v3FpFiles.length === 0) {
      return {
        ok: true,
        op: "v4",
        dryRun,
        alreadyV4: true,
        message: "该项目已是 V4 中立协议（.ledger-memory.json + ledger-fp-*），无需迁移。",
        actions: [],
      };
    }

    // 若仍是 V2 扁平布局，提示应先迁 V3 再升 V4，或自动规划一并隔离
    const targetMemoryRootRel = manifest.memoryRoot || `${path.basename(root)}-ledger-memory`;
    if (!paths.isV3) {
      actions.push({ type: "note", detail: `当前为 V2 扁平布局，建议先运行 op:"v3" 隔离到 ${targetMemoryRootRel}/，本步将原地升级清单与指纹为 V4。` });
    }
    if (hasLegacyFile) {
      actions.push({ type: "manifest", from: MANIFEST_FILE_LEGACY, to: MANIFEST_FILE_V4 });
    }
    if (paths.isV3) {
      actions.push({ type: "mirror", to: `${manifest.memoryRoot}/${MANIFEST_FILE_V4}` });
    }
    for (const item of v3FpFiles) {
      actions.push({ type: "restamp_fingerprint", file: item.path, from: "dsh-fp-*", to: "ledger-fp-*" });
    }

    if (!dryRun) {
      // 1. 先原子写出 V4 根清单 + D303 子目录镜像
      const nextManifest = {
        ...manifest,
        protocolVersion: Math.max(curProto, PROTOCOL_V4),
        migratedFrom: curProto,
        migratedAt: formatLocalTime(new Date(), true),
      };
      Object.defineProperty(nextManifest, "_manifestFile", {
        value: MANIFEST_FILE_V4,
        enumerable: false,
        configurable: true,
        writable: true,
      });
      writeManifest(root, nextManifest);

      // 2. 重签记忆目录内所有有效 dsh-fp-* 文件为 ledger-fp-*（正文零改动）
      let restamped = 0;
      for (const item of v3FpFiles) {
        if (!isUnderReal(paths.memoryRoot, item.absPath)) continue;
        const raw = readTextSafe(item.absPath);
        if (raw === null) continue;
        const nextText = stampFingerprint(raw, {
          kind: item.fp.kind,
          project: item.fp.project,
          key: item.fp.key,
          v: item.fp.v,
          brand: "v4",
        });
        writeFileAtomic(item.absPath, nextText);
        restamped++;
      }

      // 3. 更新 .gitignore 增加 .ledger-memory.json（若已有 .gitignore）
      const giPath = path.join(root, ".gitignore");
      if (fs.existsSync(giPath)) {
        const giText = readTextSafe(giPath) || "";
        const giLines = giText.split(/\r?\n/).map((l) => l.trim());
        if (!giLines.includes(MANIFEST_FILE_V4)) {
          const appended = (giText.endsWith("\n") || giText === "" ? giText : giText + "\n") + `${MANIFEST_FILE_V4}\n`;
          writeFileAtomic(giPath, appended);
        }
      }

      // 4. 清理旧清单文件与旧镜像（确保 .ledger-memory.json 已成功落盘后再删旧）
      if (fs.existsSync(path.join(root, MANIFEST_FILE_V4))) {
        const legacyRoot = path.join(root, MANIFEST_FILE_LEGACY);
        if (fs.existsSync(legacyRoot)) {
          try { fs.unlinkSync(legacyRoot); } catch { /* 忽略 */ }
        }
        if (paths.isV3) {
          const legacyMirror = path.join(paths.memoryRoot, MANIFEST_FILE_LEGACY);
          if (fs.existsSync(legacyMirror)) {
            try { fs.unlinkSync(legacyMirror); } catch { /* 忽略 */ }
          }
        }
      }

      return {
        ok: true,
        op: "v4",
        dryRun: false,
        protocolVersion: nextManifest.protocolVersion,
        manifestFile: MANIFEST_FILE_V4,
        memoryRoot: manifest.memoryRoot || null,
        restampedCount: restamped,
        actions,
      };
    }

    return {
      ok: true,
      op: "v4",
      dryRun: true,
      currentProtocol: curProto,
      targetProtocol: Math.max(curProto, PROTOCOL_V4),
      v3FingerprintFiles: v3FpFiles.length,
      zeroDirectoryMove: true,
      actions,
    };
  }

  if (op === "v3") {
    if (paths.isV3) {
      return { ok: true, dryRun, alreadyV3: true, message: "该项目已经是 V3 记忆目录隔离架构，无需迁移。", actions: [] };
    }
    const targetMemoryRootRel = `${path.basename(root)}-ledger-memory`;
    const targetMemoryRoot = path.join(root, targetMemoryRootRel);
    const itemsToMove = [
      manifest.active || "LEDGER.md",
      manifest.journal || "JOURNAL.md",
      manifest.principles || "PRINCIPLES.md",
      manifest.decisionsDir || "decisions",
      manifest.goalsDir || "goals",
      manifest.lessonsDir || "lessons",
      manifest.archiveDir || "_ledger-archive",
      manifest.logDir || "_ledger-log",
      manifest.stashDir || "_stash",
      manifest.handoffDir || "_handoff",
      "extensions",
    ];
    for (const rel of itemsToMove) {
      const src = path.join(root, rel);
      const dst = path.join(targetMemoryRoot, rel);
      if (fs.existsSync(src)) {
        actions.push({ from: rel, to: `${targetMemoryRootRel}/${rel}` });
        if (!dryRun) {
          ensureDir(path.dirname(dst));
          fs.renameSync(src, dst);
        }
      }
    }
    if (!dryRun) {
      manifest.memoryRoot = targetMemoryRootRel;
      manifest.protocolVersion = 3;
      writeManifest(root, manifest);
    }
    return { ok: true, op: "v3", dryRun, targetMemoryRoot: targetMemoryRootRel, actions };
  }

  if (op === "split") {
    const legacyDecisions = path.join(paths.memoryRoot, manifest.decisions || "DECISIONS.md");
    if (!fs.existsSync(legacyDecisions)) {
      return { ok: true, op: "split", dryRun, message: "未检测到单文件 DECISIONS.md，无需拆分。", actions: [] };
    }
    const raw = readTextSafe(legacyDecisions) || "";
    const sections = raw.split(/(?=^##\s+D\d+)/m).filter((s) => /^##\s+D\d+/.test(s.trim()));
    const targetDir = path.join(paths.memoryRoot, manifest.decisionsDir || "decisions");
    for (const sec of sections) {
      const m = sec.match(/^##\s+(D\d+)/);
      if (!m) continue;
      const key = m[1];
      const dst = path.join(targetDir, `${key}.md`);
      actions.push({ key, to: path.relative(root, dst).replace(/\\/g, "/") });
      if (!dryRun) {
        ensureDir(targetDir);
        const content = sec.trim() + "\n";
        const finalText = manifest.projectId
          ? stampFingerprint(content, {
              kind: "decisions",
              project: manifest.projectId,
              key,
              brand: fingerprintBrandOf(manifest),
            })
          : content;
        writeFileAtomic(dst, finalText);
      }
    }
    if (!dryRun) {
      manifest.decisionsDir = manifest.decisionsDir || "decisions";
      writeManifest(root, manifest);
    }
    return { ok: true, op: "split", dryRun, cardCount: actions.length, actions };
  }

  return { ok: false, error: `未知迁移操作 op=${op}，仅支持 "v4"、"v3" 或 "split"。` };
}
