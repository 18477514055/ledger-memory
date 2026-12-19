/**
 * 统一「台账工作台」后端服务层（供 MCP App 前端与模型共享，保证零口径分叉）
 *
 * v2.0.0 能力覆盖：
 * 1. 项目列表与会话锁定状态
 * 2. 六类核心记忆目录与分页搜索
 * 3. 逐条读取（带 ETag 与结构化字段）、协议格式预览（preview）、CAS 冲突保护保存与角色防混用
 * 4. 原则审批队列与限时授权窗口（严格仅 app-only 入口可调用批准/授权）
 * 5. 44+ 项标准设置四页展示与保存广播
 * 6. G4 四大只读回溯视图（归档 / 胶囊与交接 / 活动日志五视图 / 被压段路标）+ 8 MiB / 2000 项安全上限
 */
import fs from "node:fs";
import path from "node:path";
import { formatLocalTime, isUnderReal, readTextSafe } from "./utils.js";
import {
  listKnownProjects,
  getKnownWorkspacePaths,
  getProjectStatus,
  getSessionContext,
  getSessionLock,
  setSessionLock,
  readManifest,
  resolveProjectPaths,
} from "./project.js";
import {
  SETTING_SPECS,
  broadcastSettingsToAll,
  getSettingsBroadcast,
  loadPanelSettings,
  savePanelSettings,
  resolveEffectiveSettings,
} from "./settings.js";
import { listCards, readCard, writeCard } from "./cards.js";
import {
  readCoreDocument,
  writeActiveLedger,
  editActiveLedgerSection,
  appendJournalEntry,
  listPrincipleProposals,
  decidePrincipleProposal,
  grantPrincipleAuthWindow,
  getPrincipleAuthStatus,
} from "./ledger.js";
import { listExtensions, registerExtension, removeExtension } from "./extensions.js";
import { searchMemory } from "./search.js";
import {
  estimateTranscriptPressure,
  queryActivityLogs,
  resolveTranscriptPath,
} from "./logs-capsule.js";
import { getShadowedSegments, readShadowedStore } from "./compactor.js";
import { stripFingerprints } from "./fingerprint.js";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";

/** G4 只读回溯安全上限（对齐原 DSH board-model.js：单文件 8 MiB / 目录扫描 2000 项） */
export const BOARD_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const BOARD_MAX_SCAN_ITEMS = 2000;

/** 获取工作台初始化快照（项目列表 + 当前项目状态 + 设置 + 广播序号 + 原则待审批数） */
export function getWorkbenchBootstrap({ projectRoot = null, conversationId = null, workspacePaths = [] } = {}) {
  const sessionCtx = getSessionContext(conversationId);
  const activeConversationId = conversationId || sessionCtx?.conversationId || null;
  const mergedWorkspaces = Array.from(new Set([...(workspacePaths || []), ...getKnownWorkspacePaths()]));
  const projects = listKnownProjects(mergedWorkspaces);
  const lock = activeConversationId ? getSessionLock(activeConversationId) : null;
  const activeRoot = projectRoot || lock?.projectRoot || projects[0]?.projectRoot || null;
  const status = activeRoot ? getProjectStatus(activeRoot, activeConversationId) : null;
  const manifest = activeRoot ? readManifest(activeRoot) : null;
  const panelSettings = loadPanelSettings();
  const effectiveSettings = resolveEffectiveSettings(manifest, panelSettings);
  const proposals = listPrincipleProposals(activeRoot);
  const pendingCount = proposals.filter((p) => p.status === "pending").length;
  const authWindow = activeRoot ? getPrincipleAuthStatus(activeRoot) : { active: false };
  const extensions = activeRoot && manifest ? listExtensions(activeRoot) : [];
  const contextPressure =
    status?.contextPressure ||
    estimateTranscriptPressure(resolveTranscriptPath(activeConversationId), effectiveSettings.estimatedContextChars, {
      compactionLimitTokens: effectiveSettings.compactionLimitTokens || null,
    });
  const shadowedCount = activeConversationId ? getShadowedSegments(activeConversationId).length : 0;

  return {
    ok: true,
    activeConversationId,
    activeProjectRoot: activeRoot,
    lock,
    projects,
    status,
    contextPressure,
    shadowedCount,
    panelSettings,
    effectiveSettings,
    settingsBroadcast: getSettingsBroadcast(),
    settingSpecs: SETTING_SPECS,
    principlePendingCount: pendingCount,
    principleAuthWindow: authWindow,
    extensions,
  };
}

/** 列出指定项目的六类核心记忆目录 */
export function listCoreMemoryItems(projectRoot, kind = "all", filter = "", { includeRetired = false } = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, error: "项目尚未初始化台账。", items: [] };

  const f = String(filter || "").trim().toLowerCase();
  const items = [];

  if (kind === "all" || kind === "active") {
    const doc = readCoreDocument(projectRoot, "active");
    items.push({ kind: "active", key: "LEDGER.md", title: "活跃台账（LEDGER.md）", etag: doc.etag, lines: doc.lines, editable: true });
  }
  if (kind === "all" || kind === "journal") {
    const doc = readCoreDocument(projectRoot, "journal");
    items.push({ kind: "journal", key: "JOURNAL.md", title: "回合流水（JOURNAL.md · 只追加）", etag: doc.etag, lines: doc.lines, editable: false, appendOnly: true });
  }
  if (kind === "all" || kind === "principles") {
    const doc = readCoreDocument(projectRoot, "principles");
    items.push({ kind: "principles", key: "PRINCIPLES.md", title: "根本原则（PRINCIPLES.md · 看板只读）", etag: doc.etag, lines: doc.lines, editable: false, readOnly: true });
  }
  for (const ck of ["decisions", "goals", "lessons"]) {
    if (kind === "all" || kind === ck) {
      for (const card of listCards(projectRoot, ck, { includeRetired })) {
        items.push({
          kind: ck,
          key: card.key,
          title: card.title,
          etag: card.etag,
          updatedAt: card.updatedAt,
          v5Status: card.v5.status,
          statusLabel: card.v5.statusLabel,
          replacedBy: card.v5.replacedBy,
          isRetired: card.isRetired,
          isDeprecated: card.isDeprecated,
          stars: card.stars,
          editable: true,
        });
      }
    }
  }

  const filtered = f
    ? items.filter((x) => [x.key, x.title, x.v5Status, x.statusLabel].join(" ").toLowerCase().includes(f))
    : items;

  return { ok: true, total: filtered.length, items: filtered };
}

/** 读取单条记忆条目（供看板编辑器打开，支持 active 按 sectionKey 章节定位） */
export function getMemoryItemDetail(projectRoot, kind, key, sectionKey = null) {
  if (kind === "active" || kind === "journal" || kind === "principles") {
    const doc = readCoreDocument(projectRoot, kind);
    const sections = (doc.sections || []).map((s) => ({
      key: s.key,
      level: s.level,
      title: s.title,
    }));
    let selectedSection = null;
    let bodyContent = doc.content;
    if (kind === "active" && sectionKey) {
      const hit = (doc.sections || []).find((s) => s.key === sectionKey);
      if (!hit) return { ok: false, error: `未找到章节 ${sectionKey}` };
      selectedSection = { key: hit.key, level: hit.level, title: hit.title };
      bodyContent = hit.text;
    }
    return {
      ok: true,
      kind,
      key: doc.absPath.split(/[\\/]/).pop(),
      etag: doc.etag,
      revision: doc.revision,
      content: bodyContent,
      fullContent: doc.content,
      sections,
      sectionKey: selectedSection?.key || null,
      selectedSection,
      relocated: doc.relocated,
      warning: doc.warning,
      readOnly: kind === "principles",
      appendOnly: kind === "journal",
    };
  }
  if (kind === "decisions" || kind === "goals" || kind === "lessons") {
    const card = readCard(projectRoot, kind, key);
    if (!card) return { ok: false, error: `未找到卡片 ${kind}/${key}` };
    return {
      ok: true,
      kind,
      key: card.key,
      title: card.title,
      fields: card.fields,
      v5: card.v5,
      v5Status: card.v5.status,
      isRetired: card.isRetired,
      replacedBy: card.v5.replacedBy,
      body: card.body,
      content: card.rawClean,
      etag: card.etag,
      stars: card.stars,
      isDeprecated: card.isDeprecated,
      updatedAt: card.updatedAt,
      relocated: card.relocated,
      warning: card.warning,
      readOnly: false,
    };
  }
  return { ok: false, error: `不支持的记忆类别: ${kind}` };
}

/** 保存或预览看板编辑（强制 CAS 保护 + 跨角色守卫；禁止改写原则或流水历史） */
export function saveOrPreviewMemoryItem(projectRoot, {
  kind,
  key,
  expectedKey = null,
  sectionKey = null,
  title,
  fields,
  body,
  content,
  v5,
  reason,
  ifMatch,
  preview = false,
  conversationId = "board",
}) {
  if (kind === "principles") {
    return { ok: false, error: "保护边界：原则在看板中只读，请通过「原则审批」标签页批准提案或开启限时授权窗口。" };
  }
  const manifest = readManifest(projectRoot);
  if (manifest) {
    const paths = resolveProjectPaths(projectRoot, manifest);
    const targetAbs =
      kind === "active"
        ? paths.activePath
        : kind === "journal"
          ? paths.journalPath
          : null;
    if (targetAbs) {
      const guard = refuseMemoryRoleCollision(paths.memoryRoot, manifest, kind, targetAbs, { writing: true });
      if (!guard.ok) return { ok: false, error: guard.reason };
    }
  }
  if (kind === "journal") {
    if (preview) {
      return { ok: true, preview: true, formatted: `- [${conversationId}] ${String(content || body || "").trim()}` };
    }
    return appendJournalEntry(projectRoot, { content: content || body || "", conversationId });
  }
  if (kind === "active") {
    if (sectionKey) {
      return editActiveLedgerSection(projectRoot, {
        sectionKey,
        newSectionText: content ?? body ?? "",
        ifMatch,
        conversationId,
        preview,
      });
    }
    return writeActiveLedger(projectRoot, {
      mode: "replace",
      content: content ?? body ?? "",
      summary: "看板保存活跃台账",
      ifMatch,
      conversationId,
      preview,
    });
  }
  if (kind === "decisions" || kind === "goals" || kind === "lessons") {
    return writeCard(projectRoot, kind, key, {
      expectedKey: expectedKey || key,
      title,
      fields,
      body,
      content,
      v5,
      reason,
      conversationId,
      ifMatch,
      preview,
      preserveUnknownFields: true,
    });
  }
  return { ok: false, error: `不支持保存的类别: ${kind}` };
}

/** 看板扩展记忆快捷管理 */
export function manageExtensionFromBoard(projectRoot, { op = "list", id, name, mode, description, injectSummary, deleteFiles = false }) {
  if (op === "list") return { ok: true, items: listExtensions(projectRoot) };
  if (op === "register") return registerExtension(projectRoot, { id, name, mode, description, injectSummary });
  if (op === "remove") return removeExtension(projectRoot, id, { deleteFiles });
  return { ok: false, error: `不支持的扩展操作: ${op}` };
}

// ═══════════════════════════════════════════════════════════════════════════
// G4：工作台四大只读回溯视图（归档 / 胶囊与交接 / 活动日志 / 被压段路标）
// 严格执行：8 MiB 文件大小上限 + 2000 项扫描上限 + 符号链接拒绝 + 记忆目录边界
// ═══════════════════════════════════════════════════════════════════════════

function scanMarkdownFilesBounded(baseDir, memoryRoot, category, { maxItems = BOARD_MAX_SCAN_ITEMS, filterDirName = null } = {}) {
  const results = [];
  let truncatedByCap = false;
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { items: [], truncatedByCap: false };
  }

  function walk(dir, depth = 0) {
    if (depth > 8 || results.length >= maxItems) {
      if (results.length >= maxItems) truncatedByCap = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxItems) {
        truncatedByCap = true;
        break;
      }
      const full = path.join(dir, ent.name);
      try {
        if (fs.lstatSync(full).isSymbolicLink()) continue; // 拒绝符号链接
      } catch {
        continue;
      }
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        if (filterDirName && path.basename(dir) !== filterDirName) continue;
        try {
          const stat = fs.statSync(full);
          const relInMem = path.relative(memoryRoot, full).replace(/\\/g, "/");
          results.push({
            category,
            name: ent.name,
            relPath: relInMem,
            bytes: stat.size,
            tooLarge: stat.size > BOARD_MAX_FILE_BYTES,
            mtimeMs: stat.mtimeMs,
            updatedAt: formatLocalTime(stat.mtimeMs, true),
          });
        } catch {
          // 跳过不可读项
        }
      }
    }
  }

  walk(baseDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { items: results, truncatedByCap };
}

/** G4 视图 1：归档只读浏览目录（受 maxArchiveList 与 2000 项扫描硬顶保护） */
export function boardArchiveInventory(projectRoot) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, error: "项目尚未初始化台账。", items: [] };
  const paths = resolveProjectPaths(projectRoot, manifest);
  const settings = resolveEffectiveSettings(manifest);
  const maxList = Math.min(BOARD_MAX_SCAN_ITEMS, Math.max(10, Number(settings.maxArchiveList) || 80));
  const scanned = scanMarkdownFilesBounded(paths.archiveDir, paths.memoryRoot, "archive", {
    maxItems: BOARD_MAX_SCAN_ITEMS,
  });
  const sliced = scanned.items.slice(0, maxList);
  return {
    ok: true,
    totalScanned: scanned.items.length,
    shown: sliced.length,
    maxArchiveList: maxList,
    truncated: scanned.truncatedByCap || scanned.items.length > maxList,
    items: sliced,
  };
}

/** G4 视图 2：胶囊与交接单只读列表（_ledger-log/.../capsules/*.md + _handoff/*.md） */
export function boardCapsulesAndHandoffsList(projectRoot) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, error: "项目尚未初始化台账。", capsules: [], handoffs: [] };
  const paths = resolveProjectPaths(projectRoot, manifest);

  const caps = scanMarkdownFilesBounded(paths.logDir, paths.memoryRoot, "capsule", {
    maxItems: BOARD_MAX_SCAN_ITEMS,
    filterDirName: "capsules",
  });
  const handoffs = scanMarkdownFilesBounded(paths.handoffDir, paths.memoryRoot, "handoff", {
    maxItems: BOARD_MAX_SCAN_ITEMS,
  });

  return {
    ok: true,
    capsules: caps.items,
    handoffs: handoffs.items,
    truncated: caps.truncatedByCap || handoffs.truncatedByCap,
  };
}

/** G4 统一安全只读文件内容（严格校验记忆目录边界 + 禁止符号链接 + 8 MiB 单文件硬顶） */
export function boardReadOnlyFile(projectRoot, relPathInMemory) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, error: "项目尚未初始化台账。" };
  if (!relPathInMemory || typeof relPathInMemory !== "string") {
    return { ok: false, error: "缺少相对路径 relPath。" };
  }
  const paths = resolveProjectPaths(projectRoot, manifest);
  const targetAbs = path.resolve(paths.memoryRoot, relPathInMemory);
  if (!isUnderReal(paths.memoryRoot, targetAbs)) {
    return { ok: false, error: "安全拒绝：只读路径越出记忆目录边界。" };
  }
  if (!fs.existsSync(targetAbs)) {
    return { ok: false, error: `文件不存在：${relPathInMemory}` };
  }
  try {
    const lstat = fs.lstatSync(targetAbs);
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: "安全拒绝：禁止读取符号链接。" };
    }
    if (!lstat.isFile()) {
      return { ok: false, error: "目标不是普通文件。" };
    }
    if (lstat.size > BOARD_MAX_FILE_BYTES) {
      return {
        ok: false,
        tooLarge: true,
        bytes: lstat.size,
        limitBytes: BOARD_MAX_FILE_BYTES,
        error: `安全上限拒绝：文件体积 ${(lstat.size / (1024 * 1024)).toFixed(2)} MiB 超过 8 MiB 只读浏览硬顶。`,
      };
    }
    const raw = readTextSafe(targetAbs) || "";
    return {
      ok: true,
      relPath: path.relative(paths.memoryRoot, targetAbs).replace(/\\/g, "/"),
      bytes: lstat.size,
      updatedAt: formatLocalTime(lstat.mtimeMs, true),
      content: stripFingerprints(raw),
      readOnly: true,
    };
  } catch (err) {
    return { ok: false, error: `读取失败：${err?.message || err}` };
  }
}

/** 归档读取别名（语义清晰，供测试与前端调用） */
export function boardArchiveRead(projectRoot, relPathInMemory) {
  return boardReadOnlyFile(projectRoot, relPathInMemory);
}

/** G4 视图 3：活动日志五语义视图与游标分页查看 */
export function boardActivityLogs(projectRoot, { view = "audit", level = "all", limit = null, cursor = 0, query = "" } = {}) {
  return queryActivityLogs(projectRoot, { view, level, limit, cursor, query });
}

/** G4 视图 4：被压段路标状态面板（读取 shadowed.json 全量永久只追加历史） */
export function boardShadowedIndex(conversationId = null) {
  const store = readShadowedStore();
  const bySession = store.bySession || {};
  const sessions = Object.entries(bySession).map(([cid, segs]) => ({
    conversationId: cid,
    segmentCount: Array.isArray(segs) ? segs.length : 0,
    segments: Array.isArray(segs) ? segs : [],
  }));
  const activeSegments = conversationId ? getShadowedSegments(conversationId) : [];
  return {
    ok: true,
    activeConversationId: conversationId,
    activeSegments,
    totalSessions: sessions.length,
    sessions,
  };
}

export {
  searchMemory,
  setSessionLock,
  savePanelSettings,
  broadcastSettingsToAll,
  listPrincipleProposals,
  decidePrincipleProposal,
  grantPrincipleAuthWindow,
};
