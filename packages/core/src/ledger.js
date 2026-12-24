/**
 * 活跃台账（LEDGER.md）、回合流水（JOURNAL.md）、根本原则（PRINCIPLES.md）、
 * 归档（_ledger-archive）、一次性问题记录（ledger_note）、交接单（_handoff）与分流（ledger_triage）
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  computeEtag,
  countLines,
  ensureDir,
  formatLocalTime,
  formatTimeAgo,
  getArchiveSubdir,
  getPluginDataDir,
  isUnderReal,
  readJsonSafe,
  readTextSafe,
  withFileLock,
  withProjectWriter,
  resolveRealSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from "./utils.js";
import { stampFingerprint, stripFingerprints } from "./fingerprint.js";
import { fingerprintBrandOf } from "./protocol.js";
import { locateRelocatedMemoryFile, readManifest, resolveProjectPaths, writeManifest } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { appendActivityLog } from "./logs-capsule.js";
import { parseMarkdownSections } from "./cards.js";
import { backupBeforeWrite } from "./backup.js";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";
import { extractV5ActiveBlocks } from './v5-cooling.js';

export const PRESERVE_HEADING = "## 其他会话的进展（自动保留，未合并）";

function principleStatePath() {
  return path.join(getPluginDataDir(), "principles-auth.json");
}

function triageStatePath() {
  return path.join(getPluginDataDir(), "triage-state.json");
}

function assertRoleSafe(memoryRoot, manifest, role, absPath, { writing = false } = {}) {
  const check = refuseMemoryRoleCollision(memoryRoot, manifest, role, absPath, { writing });
  if (!check.ok) {
    throw new Error(check.reason || `角色防混用拒绝: ${role}`);
  }
}

/**
 * 读取活跃台账 / 流水 / 原则（支持改名/搬家指纹机械寻回并明报告警）
 */
export function readCoreDocument(projectRoot, target = "active") {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);

  let filePath;
  let canonicalKind;
  let canonicalKey;
  if (target === "active" || target === "ledger") {
    filePath = paths.activePath;
    canonicalKind = "active";
    canonicalKey = "LEDGER.md";
  } else if (target === "journal") {
    filePath = paths.journalPath;
    canonicalKind = "journal";
    canonicalKey = "JOURNAL.md";
  } else if (target === "principles") {
    filePath = paths.principlesPath;
    canonicalKind = "principles";
    canonicalKey = "PRINCIPLES.md";
  } else {
    throw new Error(`不支持的读取目标: ${target}`);
  }

  let relocated = false;
  let actualRelPath = null;
  let warning = null;
  if (!fs.existsSync(filePath)) {
    const hit = locateRelocatedMemoryFile(paths.memoryRoot, manifest.projectId, canonicalKind, canonicalKey);
    if (hit) {
      filePath = hit.absPath;
      relocated = true;
      actualRelPath = hit.relPath;
      warning = hit.warning;
    }
  }

  assertRoleSafe(paths.memoryRoot, manifest, canonicalKind, filePath, { writing: false });

  const raw = readTextSafe(filePath) || "";
  const clean = stripFingerprints(raw);
  return {
    target,
    absPath: filePath,
    revision: manifest.revision || 1,
    etag: computeEtag(raw),
    lines: countLines(clean),
    content: clean,
    raw,
    relocated,
    actualRelPath,
    warning,
    sections: parseMarkdownSections(clean),
  };
}

/** 剥离变更登记区（用于并发防互吞与归档对齐，避免插件自动附注干扰正文判断） */
export function splitChangeRegister(text) {
  const src = String(text ?? "");
  const block = extractV5ActiveBlocks(src).find(b => /^##[ \t]+(?:[一二三四五六七八九十]+、)?[ \t]*变更登记(?:[ \t]*[（(].*[）)])?$/.test(b.heading));
  if (!block) return { body: src, register: '' };
  const offset = src.split('\n', block.startIdx).reduce((n,line) => n + line.length + 1, 0);
  return { body: src.slice(0,offset), register: src.slice(offset) };
}

/**
 * 尺子 1（对齐原版 part1.js）：按列表条目粒度提取行（忽略标题、空行、代码围栏，防止并发防互吞假告警）
 */
export function extractEntryLines(text) {
  const { body } = splitChangeRegister(text);
  const lines = body.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "").replace(/\s+$/, "");
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*(?:[-*+]|\d+\.)\s+\S/.test(line)) {
      out.push(line);
    }
  }
  return out;
}

/** 计算并发写入时在 prevText 中存在但 nextText 中数量不足的条目（保留计数语义） */
export function lostEntries(prevText, nextText) {
  const tally = (arr) => {
    const m = new Map();
    for (const l of arr) m.set(l, (m.get(l) || 0) + 1);
    return m;
  };
  const before = tally(extractEntryLines(prevText));
  const after = tally(extractEntryLines(nextText));
  const missing = [];
  for (const [line, count] of before) {
    const kept = after.get(line) || 0;
    for (let i = kept; i < count; i++) missing.push(line);
  }
  return missing;
}

/**
 * 尺子 2（对齐原版 D287）：整份正文逐行计数对比（仅排除纯空行与标题行，用于归档重写提示）
 */
export function lostLines(prevText, nextText) {
  const norm = (l) => String(l).replace(/\r$/, "").replace(/\s+$/, "");
  const tally = (t) => {
    const m = new Map();
    for (const raw of splitChangeRegister(t).body.split(/\r?\n/)) {
      const l = norm(raw);
      if (!l.trim() || /^\s*#{1,6}\s/.test(l)) continue;
      m.set(l, (m.get(l) || 0) + 1);
    }
    return m;
  };
  const before = tally(prevText);
  const after = tally(nextText);
  const out = [];
  for (const [l, n] of before) {
    const kept = after.get(l) || 0;
    for (let i = kept; i < n; i++) out.push(l);
  }
  return out;
}

/**
 * 归档真实性守卫（对齐原版 D287）：校验 entriesText 非空，且在原活跃台账中作为连续片段真实存在
 */
export function archiveSegmentOf(priorText, entriesText) {
  const norm = (l) => String(l).replace(/\r$/, "").replace(/\s+$/, "");
  const prior = splitChangeRegister(priorText).body.split(/\r?\n/).map(norm);
  const raw = splitChangeRegister(entriesText).body.split(/\r?\n/).map(norm);
  if (raw.every((l) => l.trim() === "")) {
    return { ok: false, why: "拒绝归档空内容（entriesText 全为空白）。" };
  }
  // 去掉首尾空白噪声行
  let s = 0;
  let e = raw.length - 1;
  while (s <= e && raw[s].trim() === "") s++;
  while (e >= s && raw[e].trim() === "") e--;
  const needle = raw.slice(s, e + 1);

  for (let i = 0; i <= prior.length - needle.length; i++) {
    let allMatch = true;
    for (let j = 0; j < needle.length; j++) {
      if (prior[i + j] !== needle[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return { ok: true, startLine: i + 1, endLine: i + needle.length, lineCount: needle.length };
    }
  }
  return {
    ok: false,
    why: "归档守卫拦截：entriesText 不是原活跃台账中连续逐字存在的片段（禁止编造或拼接归档）。请直接截取 LEDGER.md 原文连续段落，或显式传 allowSynthetic=true。",
  };
}

/**
 * 在活跃台账末尾维护变更登记（受 changeRegisterMax 限制）
 */
function updateChangeRegister(cleanText, entryLine, maxEntries = 12) {
  const { body, register } = splitChangeRegister(cleanText);
  if (!register) {
    return `${cleanText.trimEnd()}\n\n## 变更登记\n- ${entryLine}\n`;
  }
  const idx = body.length + register.split(/\r?\n/, 1)[0].length;
  const before = cleanText.slice(0, idx);
  const after = cleanText.slice(idx);
  const nextHeading = after.search(/\n##\s+/);
  const sectionBody = nextHeading === -1 ? after : after.slice(0, nextHeading);
  const tail = nextHeading === -1 ? "" : after.slice(nextHeading);

  const existingItems = sectionBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));
  existingItems.unshift(`- ${entryLine}`);
  const trimmed = existingItems.slice(0, Math.max(1, maxEntries));

  return `${before}\n${trimmed.join("\n")}\n${tail}`;
}

/**
 * 写入活跃台账（支持 append / replace，带 ifRevision / ifMatch 冲突保护与防互吞合并）
 */
export function writeActiveLedger(projectRoot, options) {
  return withProjectWriter(projectRoot, () => writeActiveLocked(projectRoot, options));
}

function writeActiveLocked(projectRoot, {
  mode = "append",
  content = "",
  summary = "更新台账",
  ifRevision = null,
  ifMatch = null,
  conversationId = "unknown",
  preview = false,
  onBeforeWrite = null,
} = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  assertRoleSafe(paths.memoryRoot, manifest, "active", paths.activePath, { writing: true });
  const settings = resolveEffectiveSettings(manifest);

  const prevRaw = readTextSafe(paths.activePath) || "";
  const prevClean = stripFingerprints(prevRaw);
  const prevEtag = computeEtag(prevRaw);
  const curRev = manifest.revision || 1;
  const shortSid = String(conversationId || "local").slice(0, 8);
  const now = formatLocalTime(new Date(), false);

  if (ifMatch && ifMatch !== prevEtag) {
    return {
      ok: false,
      conflict: true,
      error: `ETag 冲突（期望 ${ifMatch}，当前 ${prevEtag}），请先读取最新台账再保存。`,
      currentRevision: curRev,
      currentEtag: prevEtag,
    };
  }

  let mergedClean;
  let preservedOtherSession = false;
  let preservedEntriesCount = 0;

  if (mode === "replace") {
    if (ifRevision !== null && ifRevision !== undefined && Number(ifRevision) !== curRev) {
      // 并发精准防互吞：按列表条目粒度 diff，仅保留旧版中本写入未包含的条目到标准小节
      const missing = lostEntries(prevClean, String(content));
      if (missing.length > 0) {
        preservedOtherSession = true;
        preservedEntriesCount = missing.length;
        const preserveBlock =
          `\n\n${PRESERVE_HEADING}\n` +
          `> 修订号 ${ifRevision} → ${curRev} 并发自动保留以下 ${missing.length} 条其他会话进展（下次维护时请合并进正文并删除本小节）：\n` +
          missing.join("\n") +
          "\n";
        mergedClean = String(content).trim() + preserveBlock;
      } else {
        mergedClean = String(content).trim() + "\n";
      }
    } else {
      mergedClean = String(content).trim() + "\n";
    }
  } else {
    // append 模式：始终插入在「变更登记」区之前，保证变更登记永驻文件末尾且新条目进入正文区
    const stampedItem = `- [${shortSid} · ${now}] ${String(content).trim().replace(/^-\s*/, "")}`;
    const { body, register } = splitChangeRegister(prevClean);
    mergedClean = `${body.trimEnd()}\n${stampedItem}\n${register ? `\n${register.trimStart()}` : ""}`;
  }

  const nextRev = curRev + 1;
  mergedClean = updateChangeRegister(
    mergedClean,
    `${now} [${shortSid}] ${summary}（rev ${nextRev}）`,
    settings.changeRegisterMax
  );

  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(mergedClean, { kind: "active", project: manifest.projectId, key: "LEDGER.md", brand: fingerprintBrandOf(manifest) })
    : mergedClean;

  if (preview) {
    return {
      ok: true,
      preview: true,
      nextRevision: nextRev,
      lines: countLines(mergedClean),
      overLineLimit: countLines(mergedClean) > settings.maxActiveLines,
      formatted: mergedClean,
      etag: computeEtag(finalRaw),
      preservedOtherSession,
      preservedEntriesCount,
    };
  }

  const backup = backupBeforeWrite(paths.memoryRoot, paths.activePath, "active");
  if (!backup.ok) return { ok: false, error: backup.error };
  if (typeof onBeforeWrite === "function") onBeforeWrite(finalRaw);
  writeFileAtomic(paths.activePath, finalRaw);
  manifest.revision = nextRev;
  manifest.lastWriterConversationId = conversationId;
  writeManifest(projectRoot, manifest);

  appendActivityLog(projectRoot, "L0", {
    conversationId,
    action: `ledger_write(active/${mode})`,
    revision: nextRev,
    summary,
    preservedEntriesCount,
  });

  return {
    ok: true,
    revision: nextRev,
    etag: computeEtag(finalRaw),
    lines: countLines(mergedClean),
    maxActiveLines: settings.maxActiveLines,
    overLineLimit: countLines(mergedClean) > settings.maxActiveLines,
    preservedOtherSession,
    preservedEntriesCount,
  };
}

/**
 * 对活跃台账按 Markdown 章节（section:N）执行无损局部编辑（带 CAS ifMatch 校验）
 */
export function editActiveLedgerSection(projectRoot, { sectionKey, newSectionText, ifMatch = null, summary = "看板局部更新章节", conversationId = "board", preview = false }) {
  const doc = readCoreDocument(projectRoot, "active");
  if (ifMatch && ifMatch !== doc.etag) {
    return {
      ok: false,
      conflict: true,
      error: `章节保存冲突（期望 ${ifMatch}，当前 ${doc.etag}），请先读取最新内容后再保存。`,
      currentEtag: doc.etag,
    };
  }
  const sec = (doc.sections || []).find((s) => s.key === sectionKey);
  if (!sec) {
    return { ok: false, error: `未找到章节 ${sectionKey}` };
  }
  const replacement = String(newSectionText ?? "").trimEnd() + "\n";
  const nextFull = doc.content.slice(0, sec.start) + replacement + doc.content.slice(sec.end);
  return writeActiveLedger(projectRoot, {
    mode: "replace",
    content: nextFull,
    summary: `${summary}（${sec.title}）`,
    ifMatch,
    conversationId,
    preview,
  });
}

/**
 * 追加回合流水（JOURNAL.md 只追加、绝不覆盖历史）
 */
export function appendJournalEntry(projectRoot, options) {
  return withProjectWriter(projectRoot, () => appendJournalLocked(projectRoot, options));
}

function appendJournalLocked(projectRoot, { content, conversationId = "unknown" }) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  assertRoleSafe(paths.memoryRoot, manifest, "journal", paths.journalPath, { writing: true });
  const settings = resolveEffectiveSettings(manifest);

  const prevRaw = readTextSafe(paths.journalPath) || "# 回合流水（JOURNAL）\n";
  const prevClean = stripFingerprints(prevRaw).trimEnd();
  const now = formatLocalTime(new Date(), true);
  const today = now.slice(0, 10);
  const shortSid = String(conversationId || "local").slice(0, 8);

  const needsDateHeading = !prevClean.includes(`## ${today}`);
  const addition = `${needsDateHeading ? `\n\n## ${today}` : ""}\n- [${now.slice(11)} · ${shortSid}] ${String(content).trim()}\n`;
  const nextClean = prevClean + addition;

  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(nextClean, { kind: "journal", project: manifest.projectId, key: "JOURNAL.md", brand: fingerprintBrandOf(manifest) })
    : nextClean;

  backupBeforeWrite(paths.memoryRoot, paths.journalPath, "journal");
  writeFileAtomic(paths.journalPath, finalRaw);
  return { ok: true, etag: computeEtag(finalRaw), lines: countLines(nextClean) };
}

/**
 * 归档活跃台账旧条目（只追加、不删除；内置 D287 归档真实性守卫）
 */
export function archiveActiveEntries(projectRoot, options) {
  return withProjectWriter(projectRoot, () => archiveActiveLocked(projectRoot, options));
}

function archiveActiveLocked(projectRoot, {
  entriesText,
  remainingActiveText = null,
  reason = "常规归档",
  conversationId = "unknown",
  verifySource = false,
  ifMatch = null,
} = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  assertRoleSafe(paths.memoryRoot, manifest, "active", paths.activePath, { writing: false });
  const settings = resolveEffectiveSettings(manifest);

  const priorRaw = readTextSafe(paths.activePath) || "";
  if (ifMatch && computeEtag(priorRaw) !== ifMatch) return { ok: false, conflict: true, error: '台账内容已变更，请重新预览。' };
  const priorActiveClean = stripFingerprints(priorRaw);
  if (!String(entriesText ?? "").trim()) {
    return { ok: false, error: "拒绝归档空内容（entriesText 不能为空白）。" };
  }
  const segCheck = archiveSegmentOf(priorActiveClean, entriesText);
  if (verifySource && !segCheck.ok) {
    return { ok: false, error: segCheck.why };
  }

  const subdir = getArchiveSubdir(new Date(), manifest.archiveWeekMode || "month");
  const targetDir = path.join(paths.archiveDir, subdir);
  if (!isUnderReal(paths.archiveDir, targetDir)) throw Error('归档子目录越界');
  ensureDir(targetDir);
  const now = formatLocalTime(new Date(), true);
  const fileName = `${now.slice(0, 10)}-archive.md`;
  const archiveFile = path.join(targetDir, fileName);
  if (!isUnderReal(paths.archiveDir, archiveFile)) throw Error('归档文件越界');
  assertRoleSafe(paths.memoryRoot, manifest, 'archive', archiveFile, { writing: true });

  const prevArchive = stripFingerprints(readTextSafe(archiveFile) || `# 台账归档 · ${subdir}\n`).trimEnd();
  const block = `\n\n## 归档批次 ${now}（${reason}）\n\n${String(entriesText || "").trim()}\n`;
  const nextArchiveClean = prevArchive + block;
  const archiveKey = `${subdir}/${fileName}`;
  const finalArchive = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(nextArchiveClean, { kind: "archive", project: manifest.projectId, key: archiveKey, brand: fingerprintBrandOf(manifest) })
    : nextArchiveClean;

  writeFileAtomic(archiveFile, finalArchive);

  let activeResult = null;
  let rewrittenLines = [];
  if (typeof remainingActiveText === "string" && remainingActiveText.trim() !== "") {
    rewrittenLines = lostLines(priorActiveClean, remainingActiveText + "\n" + entriesText);
    activeResult = writeActiveLedger(projectRoot, {
      mode: "replace",
      content: remainingActiveText,
      summary: `归档至 ${archiveKey}：${reason}`,
      conversationId,
      ifMatch: computeEtag(priorRaw),
    });
    if (!activeResult.ok) return { ...activeResult, archiveWritten: true, archiveKey };
  }

  appendActivityLog(projectRoot, "L0", {
    conversationId,
    action: "ledger_archive",
    archiveFile: archiveKey,
    reason,
    verifiedSegment: segCheck.ok,
  });

  return {
    ok: true,
    archivePath: path.relative(projectRoot, archiveFile).replace(/\\/g, "/"),
    verifiedSegment: segCheck.ok,
    segmentRange: segCheck.ok ? { startLine: segCheck.startLine, endLine: segCheck.endLine } : null,
    rewrittenLineCount: rewrittenLines.length,
    rewrittenSample: rewrittenLines.slice(0, 5),
    activeResult,
  };
}

/**
 * 一次性问题记录（ledger_note，无需初始化台账即可使用）
 */
export function writeProblemNote(projectRoot, { title, symptom, rootCause, conclusion, processSteps = "" }) {
  const now = formatLocalTime(new Date(), true);
  const safeTitle = String(title || "问题记录").replace(/[\\/:*?"<>|]/g, "-").slice(0, 40);
  const manifest = readManifest(projectRoot);
  const baseDir = manifest
    ? path.join(resolveProjectPaths(projectRoot, manifest).memoryRoot, "_notes")
    : path.join(projectRoot, "_ledger-notes");
  ensureDir(baseDir);

  const fileName = `${now.slice(0, 10)}-${now.slice(11, 16).replace(":", "")}-${safeTitle}.md`;
  const filePath = path.join(baseDir, fileName);
  const md = [
    `# 问题记录 · ${title || "未命名问题"}`,
    `- **时间**：${now}`,
    "",
    `## 现象`,
    symptom || "（待补充）",
    "",
    `## 根因`,
    rootCause || "（待补充）",
    "",
    `## 结论`,
    conclusion || "（待补充）",
    "",
    `## 处理过程`,
    processSteps || "（待补充）",
    "",
  ].join("\n");

  writeFileAtomic(filePath, md);
  return { ok: true, filePath: path.relative(projectRoot, filePath).replace(/\\/g, "/"), absPath: filePath };
}

/**
 * 写交接单（_handoff/，只追加，并将指针推入新会话首轮注入）
 */
export function writeHandoff(projectRoot, { title = "会话交接单", summary, completed = [], pending = [], risks = [], nextSteps = [], conversationId = "unknown" }) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  const settings = resolveEffectiveSettings(manifest);
  ensureDir(paths.handoffDir);

  const now = formatLocalTime(new Date(), true);
  const safeTitle = String(title).replace(/[\\/:*?"<>|]/g, "-").slice(0, 40);
  const fileName = `${now.slice(0, 10)}-${now.slice(11, 16).replace(":", "")}-${safeTitle}.md`;
  const filePath = path.join(paths.handoffDir, fileName);

  const fmtList = (arr) => (Array.isArray(arr) && arr.length > 0 ? arr.map((x) => `- ${x}`).join("\n") : "- （无）");
  const md = [
    `# ${title}`,
    `- **时间**：${now}`,
    `- **来源会话**：${conversationId}`,
    `- **台账修订号**：rev ${manifest.revision || 1}`,
    "",
    `## 交接摘要`,
    summary || "（无）",
    "",
    `## 已完成`,
    fmtList(completed),
    "",
    `## 未完成 / 阻塞`,
    fmtList(pending),
    "",
    `## 风险与约束`,
    fmtList(risks),
    "",
    `## 建议下一步`,
    fmtList(nextSteps),
    "",
  ].join("\n");

  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(md, { kind: "handoff", project: manifest.projectId, key: fileName, brand: fingerprintBrandOf(manifest) })
    : md;

  writeFileAtomic(filePath, finalRaw);
  appendActivityLog(projectRoot, "L0", { conversationId, action: "ledger_handoff", fileName, title });
  return {
    ok: true,
    fileName,
    relPath: path.relative(projectRoot, filePath).replace(/\\/g, "/"),
    absPath: filePath,
  };
}

/** 获取最新一份交接单指针 */
export function getLatestHandoff(projectRoot) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return null;
  const paths = resolveProjectPaths(projectRoot, manifest);
  if (!fs.existsSync(paths.handoffDir)) return null;
  const files = fs.readdirSync(paths.handoffDir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .reverse();
  if (files.length === 0) return null;
  const fileName = files[0];
  const absPath = path.join(paths.handoffDir, fileName);
  return {
    fileName,
    relPath: path.relative(projectRoot, absPath).replace(/\\/g, "/"),
    absPath,
    preview: stripFingerprints(readTextSafe(absPath) || "").slice(0, 400),
  };
}

const LONG_KEEP_RE = /^\[(?:长期|约束|底线|铁律|长期约束|长期底线|invariant|long)\]/i;
const SHORT_KEEP_MAX_CYCLES = 2;
const SHORT_KEEP_MAX_AGE_MS = 6 * 3600 * 1000;

function normalizeKeepEntry(raw, { defaultTier = "short", nowMs = Date.now(), cycleBorn = 0 } = {}) {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    const detectedTier = LONG_KEEP_RE.test(text) ? "long" : defaultTier;
    return {
      text,
      tier: detectedTier,
      createdAt: nowMs,
      lastRefreshedAt: nowMs,
      cycleBorn,
      status: "active",
    };
  }
  if (raw && typeof raw === "object" && String(raw.text || "").trim()) {
    const text = String(raw.text).trim();
    const tier = raw.tier === "long" || LONG_KEEP_RE.test(text) ? "long" : "short";
    return {
      text,
      tier,
      createdAt: Number(raw.createdAt) || nowMs,
      lastRefreshedAt: Number(raw.lastRefreshedAt) || Number(raw.createdAt) || nowMs,
      cycleBorn: Number.isFinite(Number(raw.cycleBorn)) ? Number(raw.cycleBorn) : cycleBorn,
      status: raw.status === "done" ? "done" : "active",
    };
  }
  return null;
}

/** 严格可逆底线：把退场/淘汰/标为完成的 keep 条目落盘到 _stash/ 并记 L0-ledger-changes.md */
function archiveRemovedKeepsToStash(projectRoot, manifest, paths, settings, conversationId, removedItems, reasonLabel) {
  if (!projectRoot || !manifest || !Array.isArray(removedItems) || removedItems.length === 0) {
    return null;
  }
  try {
    const subdir = getArchiveSubdir(new Date(), manifest.archiveWeekMode || "month");
    const targetDir = path.join(paths.stashDir, subdir);
    ensureDir(targetDir);
    const now = formatLocalTime(new Date(), true);
    const fileName = `${now.slice(0, 10)}-expired-keep-stash.md`;
    const filePath = path.join(targetDir, fileName);
    const prev = stripFingerprints(readTextSafe(filePath) || `# 退场/衰减分流留存（可随时恢复）\n`).trimEnd();
    const block = [
      "",
      `## 批次 ${now}（${reasonLabel} · 会话 ${String(conversationId).slice(0, 8)}）`,
      ...removedItems.map(
        (it) =>
          `- [${it.tier === "long" ? "长期" : "短期"}] ${it.text}（创建：${formatLocalTime(it.createdAt || Date.now(), true)}）`
      ),
      "",
    ].join("\n");
    const nextClean = prev + block;
    const finalRaw =
      settings.autoStampFingerprint && manifest.projectId
        ? stampFingerprint(nextClean, { kind: "stash", project: manifest.projectId, key: `${subdir}/${fileName}`, brand: fingerprintBrandOf(manifest) })
        : nextClean;
    writeFileAtomic(filePath, finalRaw);
    appendActivityLog(projectRoot, "L0", {
      conversationId,
      audit: true,
      action: "triage_keep_archived",
      summary: `${reasonLabel}：将 ${removedItems.length} 条 keep 归档至 _stash/${subdir}/${fileName}（可完整恢复）`,
    });
    return path.relative(projectRoot, filePath).replace(/\\/g, "/");
  } catch {
    return null;
  }
}

/**
 * 双层 keep 池周期衰减清理（严格可逆：超过 2 个压缩周期或 6 小时未续期的短期 keep 自动落 _stash/ + L0 审计）
 */
export function decayExpiredTriageKeep(
  projectRoot,
  conversationId,
  { currentCycleCount = 0, nowMs = Date.now(), maxCycles = SHORT_KEEP_MAX_CYCLES, maxAgeMs = SHORT_KEEP_MAX_AGE_MS } = {}
) {
  if (!conversationId) return { archivedCount: 0, activeCount: 0 };
  const state = readJsonSafe(triageStatePath(), {});
  const sess = state[conversationId];
  if (!sess || !Array.isArray(sess.keep) || sess.keep.length === 0) {
    return { archivedCount: 0, activeCount: 0 };
  }

  const normalized = sess.keep
    .map((item) => normalizeKeepEntry(item, { defaultTier: "short", nowMs: Number(sess.lastTriageAt) || nowMs, cycleBorn: 0 }))
    .filter(Boolean);

  const active = [];
  const expired = [];
  for (const item of normalized) {
    if (item.tier === "long") {
      active.push(item);
      continue;
    }
    const ageExceeded = nowMs - (item.lastRefreshedAt || item.createdAt || nowMs) > maxAgeMs;
    const cycleExceeded = currentCycleCount - (item.cycleBorn || 0) >= maxCycles;
    if (ageExceeded || cycleExceeded) {
      expired.push(item);
    } else {
      active.push(item);
    }
  }

  if (expired.length === 0) {
    return { archivedCount: 0, activeCount: active.length };
  }

  let stashRel = null;
  if (projectRoot) {
    const manifest = readManifest(projectRoot);
    if (manifest) {
      const paths = resolveProjectPaths(projectRoot, manifest);
      const settings = resolveEffectiveSettings(manifest);
      stashRel = archiveRemovedKeepsToStash(
        projectRoot,
        manifest,
        paths,
        settings,
        conversationId,
        expired,
        `周期衰减淘汰（>${maxCycles}周期或>${Math.round(maxAgeMs / 3600000)}h）`
      );
    }
  }

  state[conversationId] = {
    ...sess,
    keep: active,
  };
  writeJsonAtomic(triageStatePath(), state);
  return { archivedCount: expired.length, activeCount: active.length, stashRel };
}

/**
 * ledger_triage：将阶段性产出划为 留(keep/longKeep) / 落(stash) / 丢(drop) / 标完成退场(done)
 * - 支持双层拆池：短期焦点（2 周期或 6h 衰减进 _stash）vs 长期约束（不自动衰减）
 * - 支持 done 标记已完成条目：移除前严格归档至 _stash/ + L0 审计（绝不静默丢失）
 */
export function executeTriage(
  projectRoot,
  { keep = [], longKeep = [], done = [], stash = [], drop = [], conversationId = "unknown", cycleCount = 0 } = {}
) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  const settings = resolveEffectiveSettings(manifest);
  const nowMs = Date.now();

  const keepArr = Array.isArray(keep) ? keep.map((x) => String(x).trim()).filter(Boolean) : [];
  const longArr = Array.isArray(longKeep) ? longKeep.map((x) => String(x).trim()).filter(Boolean) : [];
  const doneArr = Array.isArray(done) ? done.map((x) => String(x).trim()).filter(Boolean) : [];
  const stashArr = Array.isArray(stash) ? stash : [];
  const dropArr = Array.isArray(drop) ? drop.map(String) : [];

  const truncatedCount = Math.max(0, keepArr.length - settings.triageKeepMax);
  const keptShort = keepArr.slice(0, settings.triageKeepMax);

  // 落(stash) 写入 _stash/YYYY-MM/weekN/（永不注入，按需检索）
  const stashedFiles = [];
  if (stashArr.length > 0) {
    const subdir = getArchiveSubdir(new Date(), manifest.archiveWeekMode || "month");
    const targetDir = path.join(paths.stashDir, subdir);
    ensureDir(targetDir);
    const now = formatLocalTime(new Date(), true);
    const fileName = `${now.slice(0, 10)}-${now.slice(11, 19).replace(/:/g, "")}-stash.md`;
    const filePath = path.join(targetDir, fileName);
    const lines = [
      `# 分流沉淀（stash） · ${now}`,
      `- **会话**：${conversationId}`,
      "",
      ...stashArr.map((item, idx) =>
        typeof item === "string"
          ? `## 片段 ${idx + 1}\n${item}\n`
          : `## ${item.title || `片段 ${idx + 1}`}\n${item.content || JSON.stringify(item)}\n`
      ),
    ];
    const md = lines.join("\n");
    const finalRaw = settings.autoStampFingerprint && manifest.projectId
      ? stampFingerprint(md, { kind: "stash", project: manifest.projectId, key: `${subdir}/${fileName}`, brand: fingerprintBrandOf(manifest) })
      : md;
    writeFileAtomic(filePath, finalRaw);
    stashedFiles.push(path.relative(projectRoot, filePath).replace(/\\/g, "/"));
  }

  // 更新会话级双层 keep 池
  const state = readJsonSafe(triageStatePath(), {});
  const prevRaw = Array.isArray(state[conversationId]?.keep) ? state[conversationId].keep : [];
  const prevEntries = prevRaw
    .map((x) => normalizeKeepEntry(x, { defaultTier: "short", nowMs: Number(state[conversationId]?.lastTriageAt) || nowMs, cycleBorn: 0 }))
    .filter(Boolean);

  // 处理显式标为 done 的退出条目（模糊匹配子串或精确匹配）
  const doneMoved = [];
  const remainingPrev = [];
  for (const item of prevEntries) {
    const hitDone = doneArr.some((d) => d && (item.text === d || item.text.includes(d) || d.includes(item.text)));
    if (hitDone) {
      doneMoved.push({ ...item, status: "done" });
    } else {
      remainingPrev.push(item);
    }
  }
  if (doneMoved.length > 0) {
    const doneStash = archiveRemovedKeepsToStash(
      projectRoot,
      manifest,
      paths,
      settings,
      conversationId,
      doneMoved,
      "显式标记已完成退场(done)"
    );
    if (doneStash) stashedFiles.push(doneStash);
  }

  const freshEntries = [
    ...keptShort.map((t) => normalizeKeepEntry(t, { defaultTier: "short", nowMs, cycleBorn: cycleCount })),
    ...longArr.map((t) => normalizeKeepEntry(t, { defaultTier: "long", nowMs, cycleBorn: cycleCount })),
  ].filter(Boolean);

  // 按文本去重：新传入的覆盖刷新时间与 cycleBorn
  const dedupMap = new Map();
  for (const e of freshEntries) {
    dedupMap.set(e.text, e);
  }
  for (const old of remainingPrev) {
    if (!dedupMap.has(old.text)) {
      dedupMap.set(old.text, old);
    }
  }

  const allActive = Array.from(dedupMap.values());
  const totalMax = settings.triageKeepTotalMax || 24;
  const keptFinal = allActive.slice(0, totalMax);
  const evictedByCap = allActive.slice(totalMax);
  if (evictedByCap.length > 0) {
    const evStash = archiveRemovedKeepsToStash(
      projectRoot,
      manifest,
      paths,
      settings,
      conversationId,
      evictedByCap,
      `超出累积上限(${totalMax})溢出落盘`
    );
    if (evStash) stashedFiles.push(evStash);
  }

  state[conversationId] = {
    keep: keptFinal,
    lastTriageAt: nowMs,
    projectRoot,
  };
  writeJsonAtomic(triageStatePath(), state);

  appendActivityLog(projectRoot, "L0", {
    conversationId,
    action: "ledger_triage",
    keepCount: keptShort.length + longArr.length,
    truncatedCount,
    doneCount: doneMoved.length,
    stashCount: stashArr.length,
    dropCount: dropArr.length,
  });

  return {
    ok: true,
    keptCount: keptShort.length + longArr.length,
    longKeptCount: longArr.length,
    doneArchivedCount: doneMoved.length,
    truncatedCount,
    cumulativeKeepCount: keptFinal.length,
    stashedFiles,
    droppedCount: dropArr.length,
  };
}

/** 读取某会话当前保留的 keep 纯文本清单（向后兼容旧接口） */
export function getTriageKeep(conversationId) {
  if (!conversationId) return [];
  const state = readJsonSafe(triageStatePath(), {});
  const arr = state[conversationId]?.keep || [];
  return arr
    .map((x) => (typeof x === "string" ? x : String(x?.text || "")))
    .filter(Boolean);
}

/** 读取某会话双层 keep 结构详情（带 tier/时间/年龄，供压后 48% 黄金重注区使用） */
export function getTriageKeepDetailed(conversationId, { nowMs = Date.now() } = {}) {
  if (!conversationId) return { shortItems: [], longItems: [], all: [] };
  const state = readJsonSafe(triageStatePath(), {});
  const sess = state[conversationId];
  const arr = Array.isArray(sess?.keep) ? sess.keep : [];
  const fallbackTs = Number(sess?.lastTriageAt) || nowMs;
  const entries = arr
    .map((x) => normalizeKeepEntry(x, { defaultTier: "short", nowMs: fallbackTs, cycleBorn: 0 }))
    .filter(Boolean)
    .map((e) => ({
      ...e,
      time: formatLocalTime(e.lastRefreshedAt || e.createdAt, true),
      age: formatTimeAgo(e.lastRefreshedAt || e.createdAt, nowMs),
    }));

  return {
    shortItems: entries.filter((e) => e.tier !== "long"),
    longItems: entries.filter((e) => e.tier === "long"),
    all: entries,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 根本原则（PRINCIPLES.md）提案与双重物理防线授权管理
// ═══════════════════════════════════════════════════════════════════════════

function loadPrincipleState() {
  return readJsonSafe(principleStatePath(), { proposals: [], authWindows: {} });
}

function savePrincipleState(state) {
  writeJsonAtomic(principleStatePath(), state);
}

/** 模型提议一条根本原则（绝不直接改 PRINCIPLES.md） */
export function proposePrinciple(projectRoot, { title, content, rationale = "", conversationId = "unknown" } = {}) {
  projectRoot = resolveRealSafe(projectRoot);
  const cleanContent = String(content || "").trim();
  const cleanTitle = String(title || "").trim();
  const cleanRationale = String(rationale || "").trim();
  if (!cleanContent) {
    return {
      ok: false,
      error: "参数校验失败：原则提议正文（content）不能为空，请提供具体的原则条款内容（title + content）。",
    };
  }
  return withFileLock("principles-state", () => {
    const state = loadPrincipleState();
    const id = `P-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const proposal = {
      id,
      projectRoot,
      title: cleanTitle || "未命名原则",
      content: cleanContent,
      rationale: cleanRationale,
      conversationId,
      status: "pending",
      createdAt: formatLocalTime(new Date(), true),
    };
    state.proposals.unshift(proposal);
    savePrincipleState(state);
    return {
      ok: true,
      proposal,
      notice:
        "原则提案已进入待审批队列。请使用者在工作台「原则审批」中点击批准，或先通过 ledger_principles_access 申请限时直写授权后再写入。",
    };
  });
}

/** 列出原则提案 */
export function listPrincipleProposals(projectRoot = null) {
  const state = loadPrincipleState();
  if (!projectRoot) return state.proposals;
  const canonical = resolveRealSafe(projectRoot);
  return state.proposals.filter((p) => p.projectRoot === canonical);
}

/**
 * 仅限 app-only 入口调用：使用者亲自批准或拒绝提案
 */
export function decidePrincipleProposal(proposalId, approve = true) {
  const state = loadPrincipleState();
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) return { ok: false, error: `未找到提案 ${proposalId}` };
  const proposal = state.proposals[idx];
  if (proposal.status !== "pending") {
    return { ok: false, error: `提案 ${proposalId} 已处理（状态：${proposal.status}）` };
  }

  proposal.status = approve ? "approved" : "rejected";
  proposal.decidedAt = formatLocalTime(new Date(), true);

  if (approve) {
    const manifest = readManifest(proposal.projectRoot);
    if (!manifest) return { ok: false, error: "提案所属项目尚未初始化台账。" };
    const paths = resolveProjectPaths(proposal.projectRoot, manifest);
    const settings = resolveEffectiveSettings(manifest);
    const prevRaw = readTextSafe(paths.principlesPath) || "# 根本原则（PRINCIPLES）\n";
    const prevClean = stripFingerprints(prevRaw).trimEnd();
    const nextClean = `${prevClean}\n\n## ${proposal.title}（${proposal.decidedAt} 批准 · ${proposal.id}）\n${proposal.content}\n`;
    const finalRaw = settings.autoStampFingerprint && manifest.projectId
      ? stampFingerprint(nextClean, { kind: "principles", project: manifest.projectId, key: "PRINCIPLES.md", brand: fingerprintBrandOf(manifest) })
      : nextClean;
    writeFileAtomic(paths.principlesPath, finalRaw);
    appendActivityLog(proposal.projectRoot, "L0", {
      action: "principles_approved_by_user",
      proposalId: proposal.id,
      title: proposal.title,
    });
  }

  savePrincipleState(state);
  return { ok: true, proposal };
}

/**
 * 仅限 app-only 入口调用：使用者开启限时授权窗口（默认 10 分钟，单次消耗）
 */
export function grantPrincipleAuthWindow(projectRoot, minutes = 10) {
  // Hook paths are canonical. macOS may expose the same workspace as /var and /private/var.
  projectRoot = resolveRealSafe(projectRoot);
  const state = loadPrincipleState();
  const expiresAt = Date.now() + Math.max(1, Math.min(60, Number(minutes) || 10)) * 60 * 1000;
  state.authWindows[projectRoot] = {
    grantedAt: formatLocalTime(new Date(), true),
    expiresAt,
    remainingUses: 1,
  };
  savePrincipleState(state);
  return {
    ok: true,
    projectRoot,
    expiresAt: formatLocalTime(expiresAt, true),
    remainingUses: 1,
  };
}

/** 查询当前项目是否有有效的原则修改授权窗口 */
export function getPrincipleAuthStatus(projectRoot) {
  projectRoot = resolveRealSafe(projectRoot);
  const state = loadPrincipleState();
  const win = state.authWindows[projectRoot];
  if (!win || win.remainingUses <= 0 || Date.now() > win.expiresAt) {
    return { active: false };
  }
  return {
    active: true,
    grantedAt: win.grantedAt,
    expiresAt: formatLocalTime(win.expiresAt, true),
    remainingSeconds: Math.max(0, Math.floor((win.expiresAt - Date.now()) / 1000)),
    remainingUses: win.remainingUses,
  };
}

/**
 * 带授权窗口校验的 PRINCIPLES.md 写入（每次修改消耗一次授权）
 */
export function writePrinciplesWithAuth(projectRoot, { content, conversationId = "unknown", bypassByUserApp = false }) {
  projectRoot = resolveRealSafe(projectRoot);
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");

  if (!bypassByUserApp) {
    const state = loadPrincipleState();
    const win = state.authWindows[projectRoot];
    if (!win || win.remainingUses <= 0 || Date.now() > win.expiresAt) {
      return {
        ok: false,
        unauthorized: true,
        error: "拒绝写入 PRINCIPLES.md：当前无有效授权窗口。请调用 ledger_propose_principle 提议，或请使用者在「台账工作台 → 原则审批」开启限时授权窗口。",
      };
    }
    win.remainingUses -= 1;
    savePrincipleState(state);
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  assertRoleSafe(paths.memoryRoot, manifest, "principles", paths.principlesPath, { writing: false });
  const settings = resolveEffectiveSettings(manifest);
  backupBeforeWrite(paths.memoryRoot, paths.principlesPath, "principles");
  const clean = stripFingerprints(String(content || "")).trim() + "\n";
  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(clean, { kind: "principles", project: manifest.projectId, key: "PRINCIPLES.md", brand: fingerprintBrandOf(manifest) })
    : clean;
  writeFileAtomic(paths.principlesPath, finalRaw);

  appendActivityLog(projectRoot, "L0", {
    conversationId,
    action: bypassByUserApp ? "principles_user_edit" : "principles_authorized_write",
  });

  return { ok: true, etag: computeEtag(finalRaw) };
}
