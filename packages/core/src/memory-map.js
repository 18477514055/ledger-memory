/**
 * memory-map.js —— 记忆枢纽（Ledger Core）单项目大记忆地图与共用意见暂存（M52–M70 / M104）
 *
 * 与 DSH 插件（dsh-ledger-memory）读写**完全同一份**磁盘存储：
 *   `<memoryRoot>/_memory-map/store.json`     主线、已证实关系、负面关联、整理进度
 *   `<memoryRoot>/_memory-map/opinions.json`  项目级共用意见暂存（插件页 & 桌面控制台双向互通，M66）
 *   `<memoryRoot>/_memory-map/audit.jsonl`    运行与投递审计（只读回查不递归，M104）
 *   `<memoryRoot>/_memory-map/MAP.md`         离线只读总图（严禁直接批注，M56）
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ensureDir, formatLocalTime, isUnderReal, readTextSafe, writeFileAtomic } from "./utils.js";
import { readManifest, resolveProjectPaths } from "./project.js";
import { parseV5Header } from "./v5-protocol.js";

const MAP_DIR = "_memory-map";
const STORE_REL = `${MAP_DIR}/store.json`;
const OPINIONS_REL = `${MAP_DIR}/opinions.json`;
const AUDIT_REL = `${MAP_DIR}/audit.jsonl`;
const MAP_DOC_REL = `${MAP_DIR}/MAP.md`;

const REVISE_RE = /改为|不再默认|仅在.{0,12}才|改按|已变|修订|推翻|废止|替代|取代|改口|不再采用|撤销|改为按需/i;
const ERROR_FIX_RE = /误记|写反|读反|就地更正|纠错|其实当时已有|不是没有|当时已有/i;

function normRel(p) {
  return String(p || "").replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s || ""), "utf8").digest("hex");
}

function safeResolve(projectRoot) {
  if (!projectRoot || typeof projectRoot !== "string") {
    throw new Error("请先选择项目（缺少 projectRoot）。");
  }
  const manifest = readManifest(projectRoot);
  if (!manifest) {
    throw new Error("该项目尚未初始化台账清单。");
  }
  const paths = resolveProjectPaths(projectRoot, manifest);
  return { manifest, paths, memBase: paths.memoryRoot };
}

function safeMapFile(memBase, rel) {
  const clean = normRel(rel);
  if (!clean || clean.includes("..") || path.isAbsolute(clean)) {
    throw new Error(`非法路径：${rel}`);
  }
  const abs = path.resolve(memBase, clean);
  if (!isUnderReal(memBase, abs)) {
    throw new Error(`路径越出项目记忆目录：${rel}`);
  }
  return { abs, rel: clean };
}

function readJsonOrDefault(abs, fallback) {
  const raw = readTextSafe(abs);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function cardKeyOf(name) {
  const m = /^([A-Za-z]\d+)\.md$/i.exec(path.basename(name));
  return m ? m[1].toUpperCase() : "";
}

function scanDirectoryFiles(memBase, relDir, scope) {
  const out = [];
  if (!relDir) return out;
  const startAbs = path.resolve(memBase, relDir);
  if (!isUnderReal(memBase, startAbs) || !fs.existsSync(startAbs)) return out;
  const walk = (dirAbs, relPrefix, depth = 0) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.name.startsWith(".") || /^(?:INDEX|README|SECURITY)\.md$/i.test(ent.name)) continue;
      const abs = path.join(dirAbs, ent.name);
      const rel = normRel(`${relPrefix}/${ent.name}`);
      if (ent.isDirectory()) {
        walk(abs, rel, depth + 1);
      } else if (ent.isFile() && /\.(?:md|txt|jsonl?|log)$/i.test(ent.name)) {
        try {
          const st = fs.statSync(abs);
          if (st.size > 4 * 1024 * 1024) continue;
          const text = fs.readFileSync(abs, "utf8");
          out.push({
            scope,
            ref: rel,
            abs,
            size: st.size,
            mtimeMs: st.mtimeMs,
            version: sha256Hex(text).slice(0, 16),
            text,
          });
        } catch {
          // 跳过不可读文件
        }
      }
    }
  };
  walk(startAbs, normRel(relDir), 0);
  return out;
}

/**
 * 构建单项目大记忆地图视图（与 DSH 插件看板同构 —— M70）。
 */
export function getProjectMemoryMapOverview(projectRoot) {
  const { manifest, paths, memBase } = safeResolve(projectRoot);
  const storeFile = safeMapFile(memBase, STORE_REL);
  const store = readJsonOrDefault(storeFile.abs, {
    schemaVersion: 1,
    projectId: manifest.projectId || "",
    threads: [],
    relations: [],
    registeredNotes: [],
    curation: { status: "not_started", processedKeys: [], totalManageable: 0 },
  });

  const opinions = listProjectOpinions(projectRoot, { status: "all" });
  const audit = queryProjectMapAudit(projectRoot, { limit: 20 });

  const decisions = manifest.decisionsDir ? scanDirectoryFiles(memBase, manifest.decisionsDir, "decisions") : [];
  const goals = manifest.goalsDir ? scanDirectoryFiles(memBase, manifest.goalsDir, "goals") : [];
  const lessons = manifest.lessonsDir ? scanDirectoryFiles(memBase, manifest.lessonsDir, "lessons") : [];
  const logs = manifest.logDir ? scanDirectoryFiles(memBase, manifest.logDir, "logs") : [];
  const archives = manifest.archiveDir ? scanDirectoryFiles(memBase, manifest.archiveDir, "archive") : [];

  const cards = [...decisions, ...goals, ...lessons].map((f) => {
    const key = cardKeyOf(f.ref);
    const header = parseV5Header(f.text);
    const title = header?.title || f.text.match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim() || key || f.ref;
    const status = header?.legacy ? "legacy_active" : header?.status || "active";
    return {
      key,
      scope: f.scope,
      ref: f.ref,
      title,
      status,
      updated: header?.updated || formatLocalTime(f.mtimeMs, false),
      mtimeMs: f.mtimeMs,
      version: f.version,
      address: `ev:${f.scope}:${f.ref}@${f.version.slice(0, 12)}#L1`,
      text: f.text,
    };
  });

  const cardsByKey = new Map(cards.filter((c) => c.key).map((c) => [c.key, c]));

  // 汇总持久化关系 + 显式卡号文本修订关系
  const relations = [...(Array.isArray(store.relations) ? store.relations.filter((r) => r.active !== false) : [])];
  const seen = new Set(relations.map((r) => `${r.kind}|${r.fromCard || r.fromRef}|${r.toCard || r.toRef}`));
  for (const c of cards) {
    if (c.scope !== "decisions") continue;
    const lines = c.text.split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const cited = [...new Set((line.match(/\bD\d+\b/gi) || []).map((x) => x.toUpperCase()))].filter((x) => x !== c.key && cardsByKey.has(x));
      if (!cited.length) continue;
      const isErr = ERROR_FIX_RE.test(line);
      const isRev = REVISE_RE.test(line);
      if (!isErr && !isRev) continue;
      const kind = isErr ? "corrects_error" : "revises";
      for (const tKey of cited) {
        const k = `${kind}|${c.key}|${tKey}`;
        if (seen.has(k)) continue;
        seen.add(k);
        relations.push({
          id: `core_${kind}_${c.key}_${tKey}_L${i + 1}`,
          fromCard: c.key,
          fromRef: c.ref,
          toCard: tKey,
          toRef: cardsByKey.get(tKey).ref,
          kind,
          source: "explicit_text_evidence",
          scopeNote: line.trim().slice(0, 180),
          evidenceRef: c.ref,
          evidenceLine: i + 1,
        });
      }
    }
  }

  // 正在做什么：活跃台账事项 + in_progress/blocked 卡片（M53）
  const activeWork = [];
  const activeText = paths.activePath ? readTextSafe(paths.activePath) || "" : "";
  for (const m of activeText.matchAll(/^##\s+事项\s+\[([^\]]+)\]\s*·\s*(.+)$/gm)) {
    activeWork.push({ workId: m[1], title: m[2].trim(), ref: normRel(manifest.active || "LEDGER.md"), status: "ledger_work_item" });
  }
  for (const c of cards) {
    if (["in_progress", "blocked"].includes(c.status)) {
      activeWork.push({ cardKey: c.key, ref: c.ref, title: c.title, status: c.status, updated: c.updated, address: c.address });
    }
  }

  const recentChanges = [...cards]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 12)
    .map(({ text, ...rest }) => ({
      ...rest,
      hasRevision: relations.some((r) => String(r.toCard || "").toUpperCase() === rest.key && ["revises", "corrects_error", "supersedes", "revokes"].includes(r.kind)),
    }));

  // 合并登记主线与关系派生主线
  const threads = [...(Array.isArray(store.threads) ? store.threads : [])];
  if (!threads.length && relations.length) {
    const byTarget = new Map();
    for (const r of relations) {
      const k = r.toCard || r.fromCard || "misc";
      if (!byTarget.has(k)) byTarget.set(k, []);
      byTarget.get(k).push(r);
    }
    for (const [k, rels] of byTarget.entries()) {
      const base = cardsByKey.get(k);
      threads.push({
        id: `auto-${String(k).toLowerCase()}`,
        title: base?.title || k,
        source: "derived_relations",
        status: "active",
        items: [
          ...(base ? [{ cardKey: base.key, ref: base.ref, scope: base.scope, title: base.title, address: base.address }] : []),
          ...rels
            .map((r) => cardsByKey.get(r.fromCard))
            .filter(Boolean)
            .map((c) => ({ cardKey: c.key, ref: c.ref, scope: c.scope, title: c.title, address: c.address })),
        ],
        relations: rels,
      });
    }
  }

  const offlineMapAbs = safeMapFile(memBase, MAP_DOC_REL).abs;
  const offlineMapExists = fs.existsSync(offlineMapAbs);

  return {
    ok: true,
    projectId: store.projectId || manifest.projectId || "",
    projectRoot: paths.projectRoot,
    memoryRoot: manifest.memoryRoot || "",
    activeWork: activeWork.slice(0, 15),
    recentChanges,
    typeDistribution: [
      { scope: "decisions", files: decisions.length },
      { scope: "goals", files: goals.length },
      { scope: "lessons", files: lessons.length },
      { scope: "logs", files: logs.length },
      { scope: "archive", files: archives.length },
      { scope: "registered_notes", files: (store.registeredNotes || []).length },
    ],
    counts: {
      cards: cards.length,
      threads: threads.length,
      relations: relations.length,
      openOpinions: opinions.openCount,
      totalOpinions: opinions.total,
      auditRecords: audit.total,
    },
    curation: {
      status: store.curation?.status || "not_started",
      processed: (store.curation?.processedKeys || []).length,
      totalManageable: store.curation?.totalManageable || 0,
    },
    offlineMapExists,
    offlineMapRel: MAP_DOC_REL,
    threads: threads.slice(0, 40),
    relations: relations.slice(0, 120),
    auditRecent: audit.records.slice(0, 10),
  };
}

/**
 * M76：单项目原文连续前后翻页（记忆枢纽控制台用）。
 */
export function expandProjectMapFile(projectRoot, { ref = "", startLine = 1, endLine = 60 } = {}) {
  const { memBase } = safeResolve(projectRoot);
  const loc = safeMapFile(memBase, ref);
  const raw = readTextSafe(loc.abs);
  if (raw === undefined) return { ok: false, reason: `原件不可读：${ref}` };
  const lines = raw.split(/\r\n?|\n/);
  const totalLines = lines.length;
  const s = Math.max(1, Math.min(totalLines, Number(startLine) || 1));
  const e = Math.min(totalLines, Math.max(s, Number(endLine) || s + 59));
  const span = Math.max(20, e - s + 1);
  return {
    ok: true,
    ref: loc.rel,
    startLine: s,
    endLine: e,
    totalLines,
    text: lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join("\n"),
    prevPage: s > 1 ? { ref: loc.rel, startLine: Math.max(1, s - span), endLine: s - 1 } : null,
    nextPage: e < totalLines ? { ref: loc.rel, startLine: e + 1, endLine: Math.min(totalLines, e + span) } : null,
  };
}

/**
 * M104：只读查运行审计，绝不触发新审计。
 */
export function queryProjectMapAudit(projectRoot, { limit = 40 } = {}) {
  const { memBase } = safeResolve(projectRoot);
  const loc = safeMapFile(memBase, AUDIT_REL);
  const raw = readTextSafe(loc.abs);
  if (!raw) return { ok: true, total: 0, records: [], auditTriggered: false };
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.kind !== "outcome_update") rows.push(obj);
    } catch {
      // 忽略坏行
    }
  }
  const lim = Math.max(1, Math.min(200, Number(limit) || 40));
  return { ok: true, total: rows.length, records: rows.slice(-lim).reverse(), auditTriggered: false };
}

// ═══════════════════════════════════════════════════════════════════════════
// 项目级共用意见暂存（M57 / M62 / M66 / M69 —— 与 DSH 插件看板字节级兼容）
// ═══════════════════════════════════════════════════════════════════════════

export function listProjectOpinions(projectRoot, { status = "all" } = {}) {
  const { memBase } = safeResolve(projectRoot);
  const loc = safeMapFile(memBase, OPINIONS_REL);
  const parsed = readJsonOrDefault(loc.abs, { schemaVersion: 1, opinions: [] });
  const all = Array.isArray(parsed?.opinions) ? parsed.opinions : [];
  const filtered = status === "all" ? all : all.filter((o) => o.status === status);
  return {
    ok: true,
    total: all.length,
    openCount: all.filter((o) => o.status === "open").length,
    opinions: filtered,
    rel: loc.rel,
    policyNote: "M63/M67：暂存意见由插件页与记忆枢纽控制台共用；用户不问前模型不主动发问或擅改记忆。",
  };
}

export function addProjectOpinion(projectRoot, input = {}) {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) return { ok: false, reason: "意见内容不能为空。" };
  if (text.length > 8000) return { ok: false, reason: "单条意见超过 8000 字上限。" };
  const { manifest, memBase } = safeResolve(projectRoot);
  const loc = safeMapFile(memBase, OPINIONS_REL);
  const cur = readJsonOrDefault(loc.abs, { schemaVersion: 1, projectId: manifest.projectId || "", opinions: [] });
  const list = Array.isArray(cur.opinions) ? cur.opinions : [];
  const item = {
    id: `op_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    projectId: manifest.projectId || "",
    text,
    createdAt: formatLocalTime(Date.now(), true),
    sourceSurface: typeof input.sourceSurface === "string" && input.sourceSurface.trim() ? input.sourceSurface.trim() : "ledger-core-console",
    targetRef: typeof input.targetRef === "string" && input.targetRef.trim() ? normRel(input.targetRef) : null,
    targetCard: typeof input.targetCard === "string" && input.targetCard.trim() ? input.targetCard.trim() : null,
    selectedText: typeof input.selectedText === "string" && input.selectedText.trim() ? input.selectedText.trim().slice(0, 1200) : null,
    page: typeof input.page === "string" && input.page.trim() ? input.page.trim().slice(0, 200) : "console:map",
    sessionId: typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : null,
    returnLocation: typeof input.returnLocation === "string" && input.returnLocation.trim() ? input.returnLocation.trim() : null,
    targetVersion: null,
    contextSnippet: null,
    status: "open",
    resolution: null,
  };
  const next = [...list, item];
  ensureDir(path.dirname(loc.abs));
  writeFileAtomic(
    loc.abs,
    JSON.stringify({ schemaVersion: 1, projectId: manifest.projectId || "", updatedAt: formatLocalTime(Date.now(), true), opinions: next }, null, 2) + "\n"
  );
  return { ok: true, opinion: item, total: next.length };
}

export function updateProjectOpinion(projectRoot, { id, op = "dismiss", userReply = "" } = {}) {
  const { manifest, memBase } = safeResolve(projectRoot);
  const loc = safeMapFile(memBase, OPINIONS_REL);
  const cur = readJsonOrDefault(loc.abs, { schemaVersion: 1, opinions: [] });
  const list = Array.isArray(cur.opinions) ? cur.opinions : [];
  if (op === "delete") {
    const next = list.filter((o) => o.id !== id);
    if (next.length === list.length) return { ok: false, reason: `未找到意见：${id}` };
    writeFileAtomic(
      loc.abs,
      JSON.stringify({ schemaVersion: 1, projectId: manifest.projectId || "", updatedAt: formatLocalTime(Date.now(), true), opinions: next }, null, 2) + "\n"
    );
    return { ok: true, deleted: id, remaining: next.length };
  }
  const idx = list.findIndex((o) => o.id === id);
  if (idx < 0) return { ok: false, reason: `未找到意见：${id}` };
  const next = list.slice();
  next[idx] = {
    ...next[idx],
    status: op === "resolve" ? "resolved" : "dismissed",
    resolution: {
      answeredAt: formatLocalTime(Date.now(), true),
      userReply: String(userReply || "").trim().slice(0, 4000),
      actionTaken: op,
      appliedTargets: [],
      sessionId: null,
    },
  };
  writeFileAtomic(
    loc.abs,
    JSON.stringify({ schemaVersion: 1, projectId: manifest.projectId || "", updatedAt: formatLocalTime(Date.now(), true), opinions: next }, null, 2) + "\n"
  );
  return { ok: true, opinion: next[idx] };
}
