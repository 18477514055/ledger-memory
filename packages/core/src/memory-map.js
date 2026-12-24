/**
 * memory-map.js —— 记忆枢纽（Ledger Core）单项目大记忆地图与共用意见暂存（M52–M70 / M104）
 *
 * 与 DSH 插件（dsh-ledger-memory）读写**完全同一份**磁盘存储，且规则同源：
 *   `<memoryRoot>/_memory-map/store.json`     主线、已证实关系、负面关联、整理进度
 *   `<memoryRoot>/_memory-map/opinions.json`  项目级共用意见暂存（插件页 & 桌面控制台双向互通，M66）
 *   `<memoryRoot>/_memory-map/audit.jsonl`    运行与投递审计（只读回查不递归，M104）
 *   `<memoryRoot>/_memory-map/MAP.md`         离线只读总图（严禁直接批注，M56）
 *
 * ★ 同源模块（由 scripts/import-dsh-map.mjs 从主仓 lib 刷新，本文件不复制规则）：
 *   ./map-store.js      存储读写、损坏判定、意见 CRUD、审计
 *   ./map-origin.js     跨进程写锁 withMapLock（_memory-map/.write.lock）
 *   ./map-relations.js  关系抽取、双时点汇总、主线聚合、时间对比、当前事项
 *
 * ★ 硬规矩：
 *   1. 读不到 ≠ 不存在 ≠ 损坏 —— 三者必须分开；损坏或读失败时**绝不**当空库，也**绝不**写。
 *   2. 任何"读 → 改 → 写"必须在 withMapLock 里完成（与 DSH 同一把锁）。
 *   3. explicit_text_evidence 永远 confirmed:false，只进 candidates，不判生效。
 *   4. 行号一律按**原文件**位置（不剥离文件头再报行号）。
 */
import fs from "node:fs";
import path from "node:path";
import { readManifest, resolveProjectPaths } from "./project.js";
import { parseV5Header } from "./v5-protocol.js";
import { readVerified } from "./continuity-cache.js";
import { isUnderReal } from "./v5-io.js";
import {
  MAP_STORE_REL,
  MAP_OPINIONS_REL,
  MAP_AUDIT_REL,
  MAP_DOC_REL,
  readMapStore,
  readOpinions,
  addOpinion,
  resolveOpinion,
  deleteOpinion,
  queryMapAudit,
  appendMapAudit,
  recordAuditOutcome,
  resolveOriginConflict,
  findOpenOpinionsFor,
  normRel,
  isProtectedOriginal,
} from "./map-store.js";
import {
  assessCurationPlan,
  buildMapOverview,
  buildMemoryMapGraph,
  collectEvidenceOccurrences,
  curateMemoryBatch,
  diffMapBetweenDates,
  expandEventContext,
  mergeManagedEntries,
  queryMemoryMap,
  registerFreeNote,
  registerRelationOrThread,
  renderOfflineMemoryMap,
  revisionsForTarget,
  undoCurationBatch,
  undoMerge,
} from "./map-engine.js";
import {
  auditMapOrientation,
  buildMapDeliveryPacket,
  finalizeMapDelivery,
  inspectReadDecorations,
  renderOpeningMapOverview,
  renderPostCompactMapNote,
} from "./map-delivery.js";
import { withMapLock, readMapLockOwner } from "./map-origin.js";
import {
  extractCardRelations,
  extractUserRelations,
  summarizeAsOf,
  deriveThreads,
  diffRelationsBetweenDates,
  activeLedgerItems,
  cardKeyInfo,
  resolveTitle,
  EFFECT_CHANGING_KINDS,
} from "./map-relations.js";

const CARD_SCOPES = ["decisions", "lessons", "goals"];
const META_FILE_RE = /^(?:INDEX|README|SECURITY)\.md$/i;

// ───────────────────────────── 上下文与原件读取 ─────────────────────────────

function resolveContext(projectRoot) {
  if (!projectRoot || typeof projectRoot !== "string") {
    throw new Error("请先选择项目（缺少 projectRoot）。");
  }
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("该项目尚未初始化台账清单。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  const memBase = paths.memoryRoot;
  if (!isUnderReal(paths.projectRoot, memBase)) {
    throw new Error("安全拒绝：记忆目录不在项目内。");
  }
  return {
    manifest,
    paths,
    memBase,
    info: {
      manifest,
      projectRoot: paths.projectRoot,
      memoryBase: memBase,
      decisionsDir: manifest.decisionsDir,
      goalsDir: manifest.goalsDir,
      lessonsDir: manifest.lessonsDir,
      logDir: manifest.logDir,
      archiveDir: manifest.archiveDir,
    },
  };
}

function makeAddress(scope, ref, version = "", startLine = 1, endLine = startLine) {
  const cleanRef = normRel(ref);
  const ver = version ? `@${String(version).slice(0, 12)}` : "";
  const linePart = endLine && endLine !== startLine ? `#L${startLine}-L${endLine}` : `#L${startLine || 1}`;
  return `ev:${scope}:${cleanRef}${ver}${linePart}`;
}

export function parseMapAddress(address) {
  const m = /^ev:([a-z0-9_-]+):([^@#]+?)(?:@([a-f0-9]+))?(?:#L(\d+)(?:-L(\d+))?)?$/i.exec(String(address || "").trim());
  if (!m) return null;
  const startLine = Number(m[4] || 1);
  const endLine = Number(m[5] || startLine);
  return {
    scope: m[1].toLowerCase(),
    ref: normRel(m[2]),
    versionPrefix: m[3] || "",
    startLine,
    endLine: Math.max(startLine, endLine),
  };
}

/** 逐字校验读取原件：拒绝符号链接 / 硬链接 / 二进制，返回字节级版本号。 */
function readOriginal(ctx, rel) {
  const clean = normRel(rel);
  if (!clean || clean.includes("..") || path.isAbsolute(clean)) {
    return { ok: false, reason: `非法路径：${rel}` };
  }
  const abs = path.resolve(ctx.memBase, clean);
  if (!isUnderReal(ctx.memBase, abs)) return { ok: false, reason: `路径越出记忆目录：${rel}` };
  let st;
  try {
    st = fs.lstatSync(abs, { bigint: true });
  } catch (e) {
    return { ok: false, missing: e?.code === "ENOENT", reason: String(e?.code || e?.message || e) };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "not-regular-file" };
  try {
    const real = fs.realpathSync.native(ctx.paths.projectRoot);
    const realFile = path.resolve(real, path.relative(ctx.paths.projectRoot, abs));
    const { raw, version } = readVerified(abs, realFile, st);
    return { ok: true, abs, rel: clean, raw, version, size: Number(st.size), mtimeMs: Number(st.mtimeNs) / 1e6 };
  } catch (e) {
    return { ok: false, reason: String(e?.code || e?.message || e) };
  }
}

/**
 * ★ 区分「首次不存在 / 读失败 / 文件损坏」。
 * 底层读取器把"读不出来"和"文件不存在"都当成 undefined，这里用 existsSync 补上判据：
 * 文件在却读不出 ⇒ 读失败，绝不返回空库。
 */
function readJsonState(ctx, rel, reader) {
  const abs = path.resolve(ctx.memBase, normRel(rel));
  const exists = fs.existsSync(abs);
  const res = reader();
  if (!res.ok) {
    return { ok: false, exists, corrupt: res.corrupt === true || exists, reason: res.reason || "读取失败", abs };
  }
  if (exists && res.exists === false) {
    return { ok: false, exists, corrupt: false, readFailure: true, reason: `文件存在但读不出：${rel}`, abs };
  }
  return { ok: true, exists, abs, ...res };
}

function readStoreStrict(ctx) {
  return readJsonState(ctx, MAP_STORE_REL, () => readMapStore(ctx.memBase, ctx.info));
}

function readOpinionsStrict(ctx) {
  return readJsonState(ctx, MAP_OPINIONS_REL, () => readOpinions(ctx.memBase));
}

// ───────────────────────────── 卡片与原话 ─────────────────────────────

function listCards(ctx) {
  const cards = [];
  const gaps = [];
  for (const scope of CARD_SCOPES) {
    const dirRel = ctx.manifest[`${scope}Dir`];
    if (!dirRel) continue;
    const cleanDir = normRel(dirRel);
    const dirAbs = path.resolve(ctx.memBase, cleanDir);
    if (!isUnderReal(ctx.memBase, dirAbs)) {
      gaps.push(`${scope}: unsafe-dir`);
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (e) {
      gaps.push(`${scope}: ${e?.code || "read-failed"}`);
      continue;
    }
    for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (!ent.isFile() || !/\.md$/i.test(ent.name) || META_FILE_RE.test(ent.name)) continue;
      const rel = `${cleanDir}/${ent.name}`;
      const read = readOriginal(ctx, rel);
      if (!read.ok) {
        gaps.push(`${scope}: ${rel}: ${read.reason}`);
        continue;
      }
      const keyInfo = cardKeyInfo(rel) || {
        key: ent.name.replace(/\.md$/i, ""),
        lookup: ent.name.replace(/\.md$/i, "").toUpperCase(),
      };
      const header = parseV5Header(read.raw);
      const heading = read.raw.match(/^#{1,3}\s+(.+)$/m)?.[1] || "";
      const titleInfo = resolveTitle({ cardTitle: header?.title || "", docTitle: heading, ref: rel, docText: read.raw });
      cards.push({
        key: keyInfo.key,
        lookupKey: keyInfo.lookup,
        ref: rel,
        scope,
        text: read.raw,
        version: read.version,
        title: titleInfo.title,
        titleSource: titleInfo.titleSource,
        header,
        startLine: 1,
        mtimeMs: read.mtimeMs,
        status: header?.legacy ? "legacy_active" : header?.status || "active",
        address: makeAddress(scope, rel, read.version, 1, 1),
      });
    }
  }
  return { cards, gaps };
}

function collectUserMessages(ctx) {
  const messages = [];
  const gaps = [];
  const dirRel = ctx.manifest.logDir;
  if (!dirRel) return { messages, gaps };
  const cleanDir = normRel(dirRel);
  const startAbs = path.resolve(ctx.memBase, cleanDir);
  if (!isUnderReal(ctx.memBase, startAbs) || !fs.existsSync(startAbs)) return { messages, gaps };
  const queue = [cleanDir];
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i];
    let entries = [];
    try {
      entries = fs.readdirSync(path.resolve(ctx.memBase, dir), { withFileTypes: true });
    } catch (e) {
      gaps.push(`logs: ${dir}: ${e?.code || "read-failed"}`);
      continue;
    }
    for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = `${dir}/${ent.name}`;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        queue.push(rel);
        continue;
      }
      if (!ent.isFile() || !/L4-user-messages/i.test(ent.name) || !/\.md$/i.test(ent.name)) continue;
      const read = readOriginal(ctx, rel);
      if (!read.ok) {
        gaps.push(`logs: ${rel}: ${read.reason}`);
        continue;
      }
      messages.push({ ref: rel, text: read.raw, version: read.version, startLine: 1 });
    }
  }
  return { messages, gaps };
}

// ───────────────────────────── 图谱（只读、零副作用） ─────────────────────────────

function pairKey(a, b) {
  return [String(a || "").toUpperCase(), String(b || "").toUpperCase()].sort().join("<->");
}

function buildGraph(ctx) {
  const storeState = readStoreStrict(ctx);
  const opinionsState = readOpinionsStrict(ctx);
  const { cards, gaps: cardGaps } = listCards(ctx);
  const { messages, gaps: logGaps } = collectUserMessages(ctx);

  const store = storeState.ok ? storeState.store : null;
  const persisted = store ? (store.relations || []).filter((r) => r.active !== false) : [];
  const unrelatedPairs = new Set(
    persisted.filter((r) => r.kind === "unrelated").map((r) => pairKey(r.fromCard || r.fromRef, r.toCard || r.toRef))
  );

  const relations = [];
  const seen = new Set();
  const push = (r) => {
    const pk = pairKey(r.fromCard || r.fromRef, r.toCard || r.toRef);
    if (r.kind !== "unrelated" && unrelatedPairs.has(pk)) return;
    const dedup = `${r.kind}|${(r.fromCard || r.fromRef || "").toUpperCase()}|${(r.toCard || r.toRef || "").toUpperCase()}|${r.fromClaim || ""}|${r.toClaim || ""}|${r.source}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    relations.push(r);
  };

  for (const rel of persisted) push({ ...rel, confirmed: true });
  for (const r of extractCardRelations(cards)) push(r);
  const userRes = extractUserRelations(messages, cards);
  for (const r of userRes.relations) push(r);

  const threads = deriveThreads(cards, relations, store ? store.threads || [] : [], { maxItems: 25 });

  const activeText = ctx.paths.activePath ? readOriginal(ctx, normRel(ctx.manifest.active || "LEDGER.md")) : null;
  const work = activeText?.ok
    ? activeLedgerItems(activeText.raw, normRel(ctx.manifest.active || "LEDGER.md"), 1)
    : { open: [], ended: [], issues: [] };

  return {
    storeState,
    opinionsState,
    store,
    cards,
    relations,
    threads,
    oralCorrections: userRes.oralCorrections,
    rejectedOral: userRes.rejected,
    gaps: [...cardGaps, ...logGaps],
    activeWork: work,
    activeLedgerRef: normRel(ctx.manifest.active || "LEDGER.md"),
    activeLedgerVersion: activeText?.ok ? activeText.version : "",
  };
}

/**
 * 口径与主仓 lib/memory-map-engine.js#revisionsForTarget 逐条一致：
 *   已确证 ∧ 效力变更 → effectChanging；未确认 ∧ 效力变更 → candidates；
 *   已确证 ∧ 非效力 ∧ ≠unrelated → nonEffect；未确认 ∧ 非效力 ∧ ≠unrelated → candidateNonEffect。
 * ★ 未证实的 extends（如「只沿用理由」）必须留在 candidateNonEffect，否则按卡查看时整条消失。
 */
function revisionsFor(relations, lookupKey) {
  const incoming = [];
  const seenIds = new Set();
  for (const r of relations) {
    if (String(r.toCard || r.toRef || "").toUpperCase() !== lookupKey) continue;
    const id = r.id || `${r.kind}|${r.fromCard || r.fromRef}|${r.evidenceRef}|${r.evidenceLine}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    incoming.push(r);
  }
  const confirmed = incoming.filter((r) => r.confirmed === true);
  const unconfirmed = incoming.filter((r) => r.confirmed !== true);
  const effectChanging = confirmed.filter((r) => EFFECT_CHANGING_KINDS.has(r.kind));
  const candidates = unconfirmed.filter((r) => EFFECT_CHANGING_KINDS.has(r.kind));
  const nonEffect = confirmed.filter((r) => !EFFECT_CHANGING_KINDS.has(r.kind) && r.kind !== "unrelated");
  const candidateNonEffect = unconfirmed.filter((r) => !EFFECT_CHANGING_KINDS.has(r.kind) && r.kind !== "unrelated");
  return {
    hasRevision: effectChanging.length > 0,
    hasCandidate: candidates.length > 0,
    hasCandidateRevision: candidates.length > 0,
    hasConflict: effectChanging.some((r) => r.kind === "contradicts"),
    revisions: [...effectChanging, ...candidates].slice(0, 50),
    confirmedRevisions: effectChanging.slice(0, 50),
    revisionCandidates: candidates.slice(0, 50),
    effectChanging,
    candidates,
    conflicts: effectChanging.filter((r) => r.kind === "contradicts"),
    nonEffect,
    candidateNonEffect,
    relatedNonEffect: nonEffect.slice(0, 6),
    candidateNote:
      "candidates 为未核实的文本证据候选；未确认前不得判为已生效，也不得据此判旧卡失效（M23 / M24）。candidateNonEffect 为未证实且不改变原效力的沿用/补充，仅作关联沿革展示。",
  };
}

function coverageOf(ctx, graph) {
  const counts = { decisions: 0, lessons: 0, goals: 0 };
  for (const c of graph.cards) counts[c.scope] = (counts[c.scope] || 0) + 1;
  return {
    complete: graph.gaps.length === 0,
    gaps: graph.gaps,
    gapCount: graph.gaps.length,
    scopes: counts,
  };
}

// ───────────────────────────── 总览 ─────────────────────────────

export function getProjectMemoryMapOverview(projectRoot) {
  const ctx = resolveContext(projectRoot);
  const graph = buildGraph(ctx);

  // ★ 存储损坏 / 读失败：绝不返回"看起来正常"的空地图，也绝不写。
  if (!graph.storeState.ok) {
    return {
      ok: false,
      corrupt: graph.storeState.corrupt === true,
      readFailure: graph.storeState.readFailure === true,
      reason: graph.storeState.reason,
      storeFile: graph.storeState.abs,
      projectRoot: ctx.paths.projectRoot,
      note: "地图存储不可用：已停止一切写入，原件保持原样（M99a）。请先修复或恢复 store.json。",
    };
  }

  const store = graph.store;
  const opinions = graph.opinionsState.ok
    ? { ok: true, total: graph.opinionsState.opinions.length, openCount: graph.opinionsState.opinions.filter((o) => o.status === "open").length, opinions: graph.opinionsState.opinions }
    : { ok: false, corrupt: graph.opinionsState.corrupt === true, readFailure: graph.opinionsState.readFailure === true, reason: graph.opinionsState.reason, total: 0, openCount: 0, opinions: [] };
  const audit = queryMapAudit(ctx.memBase, { limit: 15 });

  const activeWork = [
    ...graph.activeWork.open.map((w) => ({ workId: w.workId, title: w.title, ref: w.ref, line: w.line, status: w.status, progress: w.progress, gap: w.gap, next: w.next })),
    ...graph.cards
      .filter((c) => ["in_progress", "blocked"].includes(c.status))
      .map((c) => ({ cardKey: c.key, ref: c.ref, title: c.title, status: c.status, updated: c.header?.updated || "", address: c.address })),
  ];

  const recentChanges = [...graph.cards]
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
    .slice(0, 12)
    .map((c) => {
      const rev = revisionsFor(graph.relations, c.lookupKey);
      return {
        cardKey: c.key,
        ref: c.ref,
        scope: c.scope,
        title: c.title,
        status: c.status,
        updated: c.header?.updated || new Date(c.mtimeMs || 0).toISOString().slice(0, 10),
        version: c.version,
        address: c.address,
        hasRevision: rev.hasRevision,
        hasCandidateRevision: rev.hasCandidateRevision,
      };
    });

  const offlineMapAbs = path.resolve(ctx.memBase, normRel(MAP_DOC_REL));

  return {
    ok: true,
    projectId: store.projectId || ctx.manifest.projectId || "",
    projectRoot: ctx.paths.projectRoot,
    memoryRoot: ctx.manifest.memoryRoot || "",
    storeStatus: { exists: graph.storeState.exists, corrupt: false },
    opinionsStatus: opinions.ok ? { ok: true } : { ok: false, corrupt: opinions.corrupt, readFailure: opinions.readFailure, reason: opinions.reason },
    activeWork: activeWork.slice(0, 15),
    activeWorkEnded: graph.activeWork.ended,
    activeWorkIssues: graph.activeWork.issues,
    recentChanges,
    typeDistribution: [
      { scope: "decisions", files: graph.cards.filter((c) => c.scope === "decisions").length },
      { scope: "goals", files: graph.cards.filter((c) => c.scope === "goals").length },
      { scope: "lessons", files: graph.cards.filter((c) => c.scope === "lessons").length },
      { scope: "registered_notes", files: (store.registeredNotes || []).length },
    ],
    counts: {
      cards: graph.cards.length,
      threads: graph.threads.length,
      relations: graph.relations.length,
      confirmedRelations: graph.relations.filter((r) => r.confirmed === true).length,
      oralCorrections: graph.oralCorrections.length,
      rejectedOral: graph.rejectedOral.length,
      registeredNotes: (store.registeredNotes || []).length,
      openOpinions: opinions.openCount,
      totalOpinions: opinions.total,
      auditRecords: audit.total,
    },
    curation: {
      status: store.curation?.status || "not_started",
      processed: (store.curation?.processedKeys || []).length,
      totalManageable: store.curation?.totalManageable || 0,
      flaggedQuestions: (store.curation?.flaggedQuestions || []).length,
      staleAfterExternalEdit: (store.curation?.staleAfterExternalEdit || []).length,
    },
    coverage: coverageOf(ctx, graph),
    gaps: graph.gaps,
    offlineMapExists: fs.existsSync(offlineMapAbs),
    offlineMapRel: MAP_DOC_REL,
    // ★ 不切片：界面要能翻到第 121 条主线与它的目标页
    threads: graph.threads,
    threadDetails: graph.threads,
    relations: graph.relations,
    oralCorrections: graph.oralCorrections,
    rejectedOral: graph.rejectedOral,
    openOpinionsSummary: opinions.opinions.filter((o) => o.status === "open").slice(0, 10),
    auditRecent: audit.records.slice(0, 10),
    auditPartition: { total: audit.total, recent: audit.records.slice(0, 5), note: "运行与审计独立分区，可查但不再次触发审计（M11 / M104）。" },
  };
}

// ───────────────────────────── 查询 / 对比 / 出现统计 ─────────────────────────────

function queryTermsOf(query) {
  return String(query || "")
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function queryProjectMemoryMap(projectRoot, { query = "", asOf = "", purpose = "", threadId = "", scopes = null, limit = 20 } = {}) {
  const ctx = resolveContext(projectRoot);
  const graph = buildGraph(ctx);
  if (!graph.storeState.ok) {
    return { ok: false, corrupt: graph.storeState.corrupt === true, reason: graph.storeState.reason, items: [], threads: [], relations: [] };
  }
  const terms = queryTermsOf(query);
  const q = String(query || "").trim();
  const wanted = Array.isArray(scopes) && scopes.length ? new Set(scopes) : null;
  const byLookup = new Map(graph.cards.map((c) => [c.lookupKey, c]));

  const items = [];
  for (const card of graph.cards) {
    if (wanted && !wanted.has(card.scope)) continue;
    const rev = revisionsFor(graph.relations, card.lookupKey);
    const exactKey = q && (card.lookupKey === q.toUpperCase() || card.ref.toLowerCase() === q.toLowerCase());
    const hits = terms.filter((t) => `${card.title} ${card.ref} ${card.text}`.toLowerCase().includes(t));
    if (q && !exactKey && !hits.length) continue;
    const asOfSummary = asOf ? summarizeAsOf(graph.relations.filter((r) => String(r.toCard || "").toUpperCase() === card.lookupKey), asOf) : null;
    const open = graph.opinionsState.ok ? findOpenOpinionsFor(ctx.memBase, { ref: card.ref, cardKey: card.lookupKey, query: q }) : [];
    items.push({
      scope: card.scope,
      ref: card.ref,
      cardKey: card.key,
      title: card.title,
      titleSource: card.titleSource,
      status: card.status,
      version: card.version,
      address: card.address,
      confidence: exactKey ? "exact" : hits.length >= 3 ? "related" : "weak",
      why: exactKey ? "精确编号/路径命中" : hits.length ? `命中词：${hits.slice(0, 4).join("、")}` : "范围收录",
      indexed: true,
      curated: (graph.store.curation?.processedKeys || []).includes(card.lookupKey),
      isProtected: isProtectedOriginal(card.ref, card.scope, graph.store),
      hasRevision: rev.hasRevision,
      hasCandidate: rev.hasCandidate,
      hasCandidateRevision: rev.hasCandidateRevision,
      hasConflict: rev.hasConflict,
      revisions: rev.revisions,
      confirmedRevisions: rev.confirmedRevisions,
      revisionCandidates: rev.revisionCandidates,
      nonEffect: rev.nonEffect,
      candidateNonEffect: rev.candidateNonEffect,
      candidateNote: rev.candidateNote,
      relatedNonEffect: rev.relatedNonEffect,
      asOfSummary,
      openOpinionsCount: open.length,
      openOpinions: open.map((o) => ({ id: o.id, text: o.text, createdAt: o.createdAt, sourceSurface: o.sourceSurface })),
      // M93：弱候选只给标题、理由与入口，不灌整段原文
      excerpt: exactKey || hits.length >= 3 ? card.text.slice(0, 220) : null,
    });
  }

  const matchedThreads = threadId
    ? graph.threads.filter((t) => t.id === threadId)
    : graph.threads.filter((t) => {
        if (!q) return true;
        const hay = `${t.title} ${(t.items || []).map((i) => `${i.cardKey || ""} ${i.title || ""}`).join(" ")}`.toLowerCase();
        return terms.some((t) => hay.includes(t));
      });

  const oral = q
    ? graph.oralCorrections.filter((o) => terms.some((t) => o.text.toLowerCase().includes(t)) || o.citedCards.some((c) => q.toUpperCase().includes(c)))
    : graph.oralCorrections.slice(-5);

  return {
    ok: true,
    query: q,
    asOf: asOf || null,
    purpose: purpose || "",
    threadId: threadId || null,
    asOfSummary: asOf ? summarizeAsOf(graph.relations, asOf) : null,
    coverage: coverageOf(ctx, graph),
    curationProgress: {
      status: graph.store.curation?.status || "not_started",
      processed: (graph.store.curation?.processedKeys || []).length,
      totalManageable: graph.store.curation?.totalManageable || 0,
      note: "已收录可查原件与主模型已核语义是两种不同进度（M48）。",
    },
    items: items.sort((a, b) => (a.confidence === b.confidence ? a.ref.localeCompare(b.ref) : a.confidence === "exact" ? -1 : b.confidence === "exact" ? 1 : 0)).slice(0, Math.max(1, Number(limit) || 20)),
    oralCorrections: oral.slice(0, 8),
    rejectedOral: graph.rejectedOral.slice(0, 8),
    threads: matchedThreads,
    relations: threadId
      ? graph.relations.filter((r) => matchedThreads.some((t) => (t.relations || []).some((x) => x.id === r.id)))
      : graph.relations,
    cardsByKey: Object.fromEntries([...byLookup.entries()].map(([k, c]) => [k, { ref: c.ref, version: c.version, address: c.address }])),
  };
}

export function diffProjectMemoryMap(projectRoot, { fromDate = "", toDate = "", threadId = "" } = {}) {
  const ctx = resolveContext(projectRoot);
  const graph = buildGraph(ctx);
  if (!graph.storeState.ok) return { ok: false, corrupt: graph.storeState.corrupt === true, reason: graph.storeState.reason };
  const out = diffRelationsBetweenDates(graph.cards, graph.relations, fromDate, toDate, { threadId, threads: graph.threads });
  if (!out.ok) return out;
  // ★ 与 DSH 引擎对齐：生效日不明一律单列（unknownEffectiveAt），绝不按补记日落进已发生变更
  return { ...out, unknownEffectiveAt: out.unknownEffectiveAt ?? out.unknownDate };
}

/** M50 / M72：同一句话出现多少次、哪些是转存副本、哪些是独立证据。 */
export function collectProjectMapOccurrences(projectRoot, { query = "", expandAll = false } = {}) {
  const ctx = resolveContext(projectRoot);
  const needle = String(query || "").trim();
  if (!needle) return { ok: false, reason: "请提供要查找的原话片段（query）。" };
  const graph = buildGraph(ctx);
  if (!graph.storeState.ok) return { ok: false, corrupt: graph.storeState.corrupt === true, reason: graph.storeState.reason };

  const dirs = [ctx.manifest.decisionsDir, ctx.manifest.goalsDir, ctx.manifest.lessonsDir, ctx.manifest.logDir, ctx.manifest.archiveDir]
    .filter(Boolean)
    .map(normRel);
  const occurrences = [];
  const gaps = [];
  const seenText = new Map();

  for (const dirRel of dirs) {
    const queue = [dirRel];
    for (let i = 0; i < queue.length; i++) {
      const dir = queue[i];
      let entries = [];
      try {
        entries = fs.readdirSync(path.resolve(ctx.memBase, dir), { withFileTypes: true });
      } catch (e) {
        gaps.push(`${dir}: ${e?.code || "read-failed"}`);
        continue;
      }
      for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const rel = `${dir}/${ent.name}`;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          queue.push(rel);
          continue;
        }
        if (!ent.isFile() || !/\.(?:md|txt|log|jsonl?)$/i.test(ent.name)) continue;
        const read = readOriginal(ctx, rel);
        if (!read.ok) {
          gaps.push(`${rel}: ${read.reason}`);
          continue;
        }
        const lines = read.raw.split(/\r\n?|\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (!lines[idx].includes(needle)) continue;
          const text = lines[idx].trim();
          const norm = text.replace(/\s+/g, " ");
          const first = seenText.get(norm);
          const role = first === undefined ? "original" : "copy";
          if (first === undefined) seenText.set(norm, rel);
          const at = (/\b(20\d{2}-\d{2}-\d{2})\b/.exec(lines[idx]) || /\b(20\d{2}-\d{2}-\d{2})\b/.exec(rel) || [])[1] || "";
          occurrences.push({
            scope: dirRel.split("/")[0],
            ref: rel,
            line: idx + 1,
            at,
            role,
            version: read.version,
            address: makeAddress(dirRel.split("/")[0], rel, read.version, idx + 1, idx + 1),
            text: text.slice(0, 320),
          });
        }
      }
    }
  }

  occurrences.sort((a, b) => (a.at || "9999").localeCompare(b.at || "9999") || a.ref.localeCompare(b.ref) || a.line - b.line);
  const dates = occurrences.map((o) => o.at).filter(Boolean).sort();
  const independent = occurrences.filter((o) => o.role === "original");
  return {
    ok: true,
    query: needle,
    totalOccurrences: occurrences.length,
    independentCount: independent.length,
    copyCount: occurrences.length - independent.length,
    timeRange: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    representative: occurrences[0] || null,
    occurrences: expandAll ? occurrences : occurrences.slice(0, 20),
    collapsed: !expandAll && occurrences.length > 20,
    gaps,
    note: "role=copy 表示与首次出现的原文逐字相同（转存副本）；独立证据按时间全列（M50 / M72）。",
  };
}

// ───────────────────────────── 原文连续翻页（M76） ─────────────────────────────

export function expandProjectMapFile(projectRoot, opts = {}) {
  const ctx = resolveContext(projectRoot);
  const parsed = opts.address ? parseMapAddress(opts.address) : null;
  if (opts.address && !parsed) return { ok: false, reason: `无法解析事件地址：${opts.address}` };
  const ref = parsed ? parsed.ref : normRel(opts.ref || "");
  if (!ref) return { ok: false, reason: "缺少 ref 或 address。" };
  const read = readOriginal(ctx, ref);
  if (!read.ok) {
    return { ok: false, reason: read.missing ? `原件不存在：${ref}` : `原件不可读：${ref}（${read.reason}）` };
  }
  const lines = read.raw.split(/\r\n?|\n/);
  const totalLines = lines.length;
  const wanted = parsed ? parsed.startLine : Number(opts.line || opts.startLine || 1) || 1;
  const before = Math.max(0, Number(opts.beforeLines || 0));
  const after = Math.max(0, Number(opts.afterLines || 0));
  const span = Number(opts.endLine) > 0 ? Number(opts.endLine) - wanted + 1 : 60;
  const s = Math.max(1, Math.min(totalLines, wanted - before));
  const e = Math.min(totalLines, Math.max(s, wanted + Math.max(after, span - 1)));
  const askedVersion = parsed?.versionPrefix || String(opts.version || "");
  const versionChanged = Boolean(askedVersion && !read.version.startsWith(askedVersion));
  return {
    ok: true,
    ref: read.rel,
    scope: parsed?.scope || opts.scope || "",
    version: read.version,
    startLine: s,
    endLine: e,
    totalLines,
    text: lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join("\n"),
    prevPage: s > 1 ? { ref: read.rel, startLine: Math.max(1, s - (e - s + 1)), endLine: s - 1 } : null,
    nextPage: e < totalLines ? { ref: read.rel, startLine: e + 1, endLine: Math.min(totalLines, e + (e - s + 1)) } : null,
    versionChanged,
    versionWarning: versionChanged
      ? `地址指向版本 ${askedVersion}，当前原件版本 ${read.version.slice(0, 12)}：内容已变，请按当前版本核对。`
      : "",
  };
}

// ───────────────────────────── 审计（只读，M104） ─────────────────────────────

export function queryProjectMapAudit(projectRoot, { limit = 40 } = {}) {
  const ctx = resolveContext(projectRoot);
  const res = queryMapAudit(ctx.memBase, { limit });
  return { ...res, auditTriggered: false };
}

// ───────────────────────────── 意见暂存（M57 / M62 / M66 / M69） ─────────────────────────────

const POLICY_NOTE = "M63/M67：暂存意见由插件页与记忆枢纽控制台共用；用户不问前模型不主动发问或擅改记忆。";

export function listProjectOpinions(projectRoot, { status = "all" } = {}) {
  const ctx = resolveContext(projectRoot);
  const state = readOpinionsStrict(ctx);
  if (!state.ok) {
    return {
      ok: false,
      corrupt: state.corrupt === true,
      readFailure: state.readFailure === true,
      reason: state.reason,
      total: 0,
      openCount: 0,
      opinions: [],
      rel: MAP_OPINIONS_REL,
      policyNote: POLICY_NOTE,
    };
  }
  const all = state.opinions;
  const filtered = status === "all" ? all : all.filter((o) => o.status === status);
  return {
    ok: true,
    total: all.length,
    openCount: all.filter((o) => o.status === "open").length,
    opinions: filtered,
    rel: MAP_OPINIONS_REL,
    policyNote: POLICY_NOTE,
  };
}

/** ★ 读 → 改 → 写 必须在同一把跨进程锁里；损坏或读失败一律拒绝写入。 */
function withOpinionLock(ctx, fn) {
  const state = readOpinionsStrict(ctx);
  if (!state.ok) {
    return {
      ok: false,
      corrupt: state.corrupt === true,
      readFailure: state.readFailure === true,
      reason: `意见暂存不可用，已拒绝写入：${state.reason}`,
    };
  }
  return withMapLock(ctx.memBase, fn, { waitMs: 3000, retryMs: 25 });
}

export function addProjectOpinion(projectRoot, input = {}) {
  const ctx = resolveContext(projectRoot);
  return withOpinionLock(ctx, () => addOpinion(ctx.memBase, ctx.info, { ...input, sourceSurface: input.sourceSurface || "ledger-core-console" }));
}

export function updateProjectOpinion(projectRoot, { id, op = "dismiss", userReply = "", actionTaken = "", appliedTargets = [], sessionId = null } = {}) {
  const ctx = resolveContext(projectRoot);
  if (!id) return { ok: false, reason: "缺少意见 id。" };
  return withOpinionLock(ctx, () => {
    if (op === "delete") return deleteOpinion(ctx.memBase, ctx.info, id);
    const status = op === "resolve" ? "resolved" : "dismissed";
    return resolveOpinion(ctx.memBase, ctx.info, id, {
      status,
      userReply,
      actionTaken: actionTaken || op,
      appliedTargets,
      sessionId,
    });
  });
}

export function buildCoreProjectInfo(projectRoot) {
  const ctx = resolveContext(projectRoot);
  const m = ctx.manifest;
  return {
    manifest: m,
    projectRoot: ctx.paths.projectRoot,
    memoryBase: ctx.memBase,
    activeRel: m.active || "LEDGER.md",
    journalRel: m.journal || "JOURNAL.md",
    principlesRel: m.principles || "PRINCIPLES.md",
    decisionsDir: m.decisionsDir || "",
    decisionsRel: m.decisions || "",
    goalsDir: m.goalsDir || "",
    goalsRel: m.goals || "",
    lessonsDir: m.lessonsDir || "",
    lessonsRel: m.lessons || "",
    logRel: m.logDir || "_ledger-log",
    archiveRel: m.archiveDir || "_ledger-archive",
    maxActiveLines: Number(m.maxActiveLines) || 350,
    extensions: m.extensions || {},
    ctx,
  };
}

const READ_AUDIT_OPS = new Set(["overview", "query", "expand", "occurrences", "diff"]);

function auditMapToolRead(memBase, args, result, sessionId = null) {
  const op = String(args?.op || "");
  if (!READ_AUDIT_OPS.has(op)) return result;
  try {
    const okRes = Boolean(result) && result.ok !== false;
    const items = Array.isArray(result?.items) ? result.items.slice(0, 10) : [];
    appendMapAudit(memBase, {
      sessionId,
      kind: "tool_query",
      query: typeof args?.query === "string" && args.query ? args.query : String(args?.address || args?.ref || op),
      scopes: Array.isArray(args?.scopes) ? args.scopes : args?.scope ? [args.scope] : [],
      coverageComplete: result?.coverage?.complete !== false,
      gapCount: Number.isFinite(result?.coverage?.gapCount) ? result.coverage.gapCount : 0,
      hits: items.map((it) => ({
        ref: it?.ref,
        cardKey: it?.cardKey || null,
        version: it?.version,
        address: it?.address,
        mode: "tool_query",
      })),
      stage: op === "expand" ? "fetched_original" : "delivered_visibility_unknown",
      deliveryOk: okRes,
      continuationOk: null,
      adoption: op === "expand" && okRes ? "fetched" : "unknown",
      constructed: true,
      selected: true,
      visibility: "unknown",
      note: `工具直查 ${op}${okRes ? "" : ` 失败：${String(result?.reason || "").slice(0, 120)}`}`,
    });
  } catch {
    /* 审计失败绝不影响工具回执 */
  }
  return result;
}

/** 统一执行 ledger_map 工具（对齐 DSH memory-map-tools.js 全部 10 个 op 与非递归审计留痕） */
export function runLedgerMapTool(projectRoot, args = {}, { sessionId = null } = {}) {
  let info;
  try {
    info = buildCoreProjectInfo(projectRoot);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  const memBase = info.memoryBase;
  const root = info.projectRoot;
  const op = String(args?.op || "");
  let result;
  try {
    switch (op) {
      case "overview":
        result = buildMapOverview(info, { scopes: args.scopes });
        break;
      case "query":
        result = queryMemoryMap(info, {
          query: args.query,
          scopes: args.scopes,
          status: args.status,
          asOf: args.asOf,
          purpose: args.purpose,
          excludeRefs: args.excludeRefs,
          limit: args.limit,
        });
        break;
      case "expand":
        result = expandEventContext(info, {
          address: args.address,
          scope: args.scope,
          ref: args.ref,
          version: args.version,
          line: args.line,
          startLine: args.startLine,
          endLine: args.endLine,
          beforeLines: args.beforeLines,
          afterLines: args.afterLines,
        });
        break;
      case "occurrences": {
        const graph = buildMemoryMapGraph(info, { scopes: args.scopes });
        result = collectEvidenceOccurrences(graph, args.query || "", { expand: args.expandAll === true });
        break;
      }
      case "diff": {
        const graph = buildMemoryMapGraph(info, { scopes: args.scopes });
        result = diffMapBetweenDates(graph, args.fromDate, args.toDate, { threadId: args.threadId });
        break;
      }
      case "relate":
        result = registerRelationOrThread(info, { relation: args.relation, thread: args.thread });
        break;
      case "register_note":
        result = registerFreeNote(info, {
          relPath: args.relPath,
          title: args.title,
          management: args.management,
          outsideMemory: args.outsideMemory === true,
          note: args.note,
        });
        break;
      case "curate": {
        const action = args.curateAction || "plan";
        if (action === "plan") result = assessCurationPlan(info, { batchSize: args.batchSize });
        else if (action === "batch") {
          result = curateMemoryBatch(root, info, {
            batchSize: args.batchSize,
            dryRun: args.dryRun === true,
            keys: args.keys,
            allowHighImpact: args.allowHighImpact === true,
            reviews: Array.isArray(args.reviews) ? args.reviews : undefined,
          });
        } else if (action === "undo_batch") {
          result = undoCurationBatch(root, info, args.batchId);
        } else if (action === "merge") {
          result = mergeManagedEntries(root, info, {
            canonicalKey: args.canonicalKey,
            mergeKeys: args.mergeKeys,
            sources: args.sources,
            reason: args.reason,
            by: sessionId || "model",
          });
        } else if (action === "undo_merge") {
          result = undoMerge(root, info, args.mergeId, { reason: args.reason, by: sessionId || "model" });
        } else if (action === "render_offline") {
          result = renderOfflineMemoryMap(info, {});
        } else {
          result = { ok: false, reason: `未知 curateAction：${action}` };
        }
        break;
      }
      case "origin":
        result = resolveOriginConflict(root, memBase, info, args.originMode);
        break;
      case "audit": {
        const act = args.auditAction || "query";
        if (act === "record_outcome") {
          result = recordAuditOutcome(memBase, args.auditId, {
            continuationOk: args.continuationOk,
            adoption: args.adoption,
            stage: args.stage,
            note: args.note,
            sessionId,
          });
        } else {
          result = queryMapAudit(memBase, {
            limit: args.limit,
            ref: args.ref,
            stage: args.stage,
            onlyDeliveryMismatch: args.onlyDeliveryMismatch === true,
          });
        }
        break;
      }
      default:
        result = { ok: false, reason: `未知 ledger_map op：${op}` };
    }
  } catch (e) {
    result = { ok: false, reason: e?.message || String(e) };
  }
  return auditMapToolRead(memBase, args, result, sessionId);
}

/** 统一执行 ledger_opinions 工具（对齐 DSH memory-map-tools.js 全部 5 个 op + 同源写锁） */
export function runLedgerOpinionsTool(projectRoot, args = {}, { sessionId = null } = {}) {
  const op = String(args?.op || "list");
  try {
    if (op === "list") {
      const statusFilter = args.status || "open";
      const res = listProjectOpinions(projectRoot, { status: statusFilter });
      return { ...res, statusFilter };
    }
    if (op === "add") {
      return addProjectOpinion(projectRoot, {
        text: args.text,
        targetRef: args.targetRef,
        targetCard: args.targetCard,
        selectedText: args.selectedText,
        page: args.page,
        sessionId,
        returnLocation: args.returnLocation,
        sourceSurface: args.sourceSurface || "tool",
      });
    }
    if (op === "resolve" || op === "dismiss" || op === "delete") {
      return updateProjectOpinion(projectRoot, {
        id: args.id,
        op,
        userReply: args.userReply || (op === "dismiss" ? "用户确认忽略" : ""),
        actionTaken: args.actionTaken || op,
        appliedTargets: args.appliedTargets || [],
        sessionId,
      });
    }
    return { ok: false, reason: `未知 ledger_opinions op：${op}` };
  } catch (e) {
    return { ok: false, reason: e?.message || String(e) };
  }
}

/** 读卡时附带大记忆地图修订/候选沿革与开放意见注记（不改变原卡正文） */
export function annotateCardReadWithMap(projectRoot, kind, key, cardResult) {
  if (!cardResult || cardResult.ok === false || !key) return cardResult;
  if (!["decisions", "lessons", "goals"].includes(kind)) return cardResult;
  try {
    const info = buildCoreProjectInfo(projectRoot);
    const deco = inspectReadDecorations(info, { cardKey: key, ref: cardResult.relPath || `${kind}/${key}.md` });
    if (!deco || (!deco.note && !deco.hasRevision && !deco.hasCandidate && !(deco.openOpinions?.length))) {
      return cardResult;
    }
    return {
      ...cardResult,
      mapDecorations: deco,
      ...(deco.note ? { mapNote: deco.note } : {}),
    };
  } catch {
    return cardResult;
  }
}

export function relateProjectMap(projectRoot, { relation, thread } = {}) {
  const info = buildCoreProjectInfo(projectRoot);
  return registerRelationOrThread(info, { relation, thread });
}

export function registerProjectFreeNote(projectRoot, opts = {}) {
  const info = buildCoreProjectInfo(projectRoot);
  return registerFreeNote(info, opts);
}

export function curateProjectMemoryMap(projectRoot, opts = {}, { sessionId = null } = {}) {
  return runLedgerMapTool(projectRoot, { ...opts, op: "curate" }, { sessionId });
}

export function resolveProjectMapOrigin(projectRoot, originMode) {
  const info = buildCoreProjectInfo(projectRoot);
  return resolveOriginConflict(info.projectRoot, info.memoryBase, info, originMode);
}

export function renderOpeningMapNoteForProject(projectRoot) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    return renderOpeningMapOverview(info);
  } catch {
    return null;
  }
}

export function renderPostCompactMapNoteForProject(projectRoot, opts = {}) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    return renderPostCompactMapNote(info, opts);
  } catch {
    return null;
  }
}

export function buildMapDeliveryForTurn(projectRoot, opts = {}) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    return buildMapDeliveryPacket(info, opts);
  } catch {
    return null;
  }
}

export function finalizeMapDeliveryForTurn(projectRoot, packet, opts = {}) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    return finalizeMapDelivery(info, packet, opts);
  } catch {
    return null;
  }
}

export function auditMapOrientationForProject(projectRoot, opts = {}) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    return auditMapOrientation(info, opts);
  } catch {
    return null;
  }
}

/** 诊断：当前是谁持有地图写锁（不抢锁、不写）。 */
export function getProjectMapLockOwner(projectRoot) {
  const ctx = resolveContext(projectRoot);
  return { ok: true, lockFile: path.resolve(ctx.memBase, "_memory-map/.write.lock"), owner: readMapLockOwner(ctx.memBase) || null };
}
