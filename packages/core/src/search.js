/**
 * 零 AI、只读、确定性全记忆面搜索模块（ledger_search & 看板分页搜索）
 *
 * 覆盖：活跃台账 / 回合流水 / 决策卡 / 目标树 / 经验教训 / 原则 / 归档 / 分流碎片 / 扩展记忆
 * 返回：ref + 分数 + 命中词 + 一行片段（不下结论，提示先 ledger_read 读原文）
 * 作废卡自动降权。
 */
import fs from "node:fs";
import path from "node:path";
import { readTextSafe } from "./utils.js";
import { stripFingerprints } from "./fingerprint.js";
import { readManifest, resolveProjectPaths } from "./project.js";
import { listCards } from "./cards.js";
import { v5StatusSpecOf } from "./v5-protocol.js";
import { listExtensions } from "./extensions.js";
import { buildCoreProjectInfo } from "./memory-map.js";
import { evidenceFor, evidenceInventory, searchEvidence } from "./continuity-evidence.js";

/** 将查询词拆分为中英文词元 */
function tokenizeQuery(query) {
  const raw = String(query || "").trim().toLowerCase();
  if (!raw) return [];
  const parts = raw.split(/[\s,，。、;；|/]+/).filter(Boolean);
  return Array.from(new Set([raw, ...parts])).filter((t) => t.length >= 1);
}

/** 计算文本与词元的字面命中分数与最佳片段 */
function scoreDocument(title, body, tokens, isDeprecated = false) {
  const titleLow = String(title || "").toLowerCase();
  const bodyLow = String(body || "").toLowerCase();
  const matchedTerms = [];
  let score = 0;

  for (const term of tokens) {
    const inTitle = titleLow.includes(term);
    const inBody = bodyLow.includes(term);
    if (inTitle || inBody) {
      matchedTerms.push(term);
      if (inTitle) score += term.length >= 2 ? 4 : 2;
      if (inBody) {
        // 统计出现次数（上限 5 次封顶防长文刷分）
        let count = 0;
        let pos = 0;
        while ((pos = bodyLow.indexOf(term, pos)) !== -1 && count < 5) {
          count++;
          pos += term.length;
        }
        score += count * (term.length >= 2 ? 1.5 : 0.6);
      }
    }
  }

  if (score === 0) return null;
  if (isDeprecated) score *= 0.25;

  // 提取命中行的单行片段
  const lines = String(body || "").split(/\r?\n/);
  let snippet = "";
  for (const line of lines) {
    const low = line.toLowerCase();
    if (matchedTerms.some((t) => low.includes(t))) {
      snippet = line.trim().slice(0, 140);
      break;
    }
  }
  if (!snippet) snippet = String(body || "").replace(/\r?\n/g, " ").trim().slice(0, 140);

  return {
    score: Number(score.toFixed(2)),
    matchedTerms: Array.from(new Set(matchedTerms)),
    snippet,
  };
}

// 旧触发词仍可定位新结论；断链、循环和已废弃终点都不能把旧内容带回常规搜索。
function currentCard(source, byKey) {
  let card = source;
  for (let i = 0; i < 5 && card?.v5.status === "superseded"; i++) {
    card = byKey.get(card.v5.replacedBy);
  }
  return card?.isRetired ? undefined : card;
}

function searchCards(projectRoot, kind, tokens, includeRetired) {
  const cards = listCards(projectRoot, kind, { includeRetired: true });
  const byKey = new Map(cards.map((c) => [c.key, c]));
  const results = new Map();
  for (const source of cards) {
    const card = includeRetired ? source : currentCard(source, byKey);
    if (!card) continue;
    const scored = scoreDocument(`${source.key} ${source.title}`, source.rawClean, tokens, source.isDeprecated);
    if (!scored) continue;
    const header = card.v5;
    const spec = v5StatusSpecOf(header.status);
    const redirected = source !== card;
    if (redirected) scored.snippet = (header.summary || card.title).slice(0, 140);
    if (header.isV5 && spec.weightMultiplier > 0) {
      scored.score = Number((scored.score * spec.weightMultiplier).toFixed(2));
    }
    const warning = spec.inWarningPool || header.status === "unverified";
    if (warning) scored.snippet = `⚠️${header.statusLabel}：${scored.snippet}`;
    const previous = results.get(card.key);
    const hit = {
      ref: `${kind}:${card.key}`, kind, key: card.key, title: card.title,
      isDeprecated: card.isDeprecated, v5Status: header.status, statusLabel: header.statusLabel,
      ...(header.replacedBy ? { replacedBy: header.replacedBy } : {}),
      ...(warning ? { warning: header.statusLabel } : {}),
      ...scored,
    };
    // 同一现行卡只占一条；优先展示直接命中的原文，保留旧编号供追溯。
    const result = !previous || !redirected ? hit : previous;
    if (previous) {
      result.score = Math.max(previous.score, scored.score);
      result.matchedTerms = [...new Set([...previous.matchedTerms, ...scored.matchedTerms])];
    }
    if (redirected || previous?.redirectedFrom) result.redirectedFrom = previous?.redirectedFrom || source.key;
    results.set(card.key, result);
  }
  return [...results.values()];
}

/** 递归收集目录下的 .md 文件 */
function collectMarkdownFiles(dir, maxFiles = 200) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  function walk(d) {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".md")) out.push(full);
    }
  }
  walk(dir);
  return out;
}

/**
 * Phase 2 统一 13 面检索与跨面证据组合（同源 DSH continuity-evidence）
 */
export function searchUnifiedContinuity(projectRoot, {
  query = "",
  scopes,
  limit = 12,
  external = false,
  includeEvidence = false,
} = {}) {
  try {
    const info = buildCoreProjectInfo(projectRoot);
    const reqScopes = Array.isArray(scopes) && scopes.length ? scopes : undefined;
    const res = searchEvidence(info, null, {
      query: String(query || ""),
      scopes: reqScopes,
      limit,
      external: external === true,
    });
    let packet = null;
    if (includeEvidence) {
      const inv = evidenceInventory(info, null, String(query || ""), reqScopes);
      packet = evidenceFor(inv, String(query || ""), { limit: Math.min(8, Number(limit) || 6) });
    }
    return {
      ok: true,
      query,
      ...res,
      ...(packet ? { evidencePacket: packet } : {}),
    };
  } catch (e) {
    return { ok: false, error: e?.message || String(e), items: [], total: 0 };
  }
}

/**
 * 全记忆面搜索
 * @param {string} projectRoot
 * @param {{ query: string, scopes?: string[], page?: number, pageSize?: number, limit?: number, includeRetired?: boolean, unified?: boolean, evidence?: boolean, external?: boolean }} opts
 */
export function searchMemory(projectRoot, {
  query = "",
  scopes = ["active", "journal", "decisions", "goals", "lessons", "principles", "archive", "stash", "extensions"],
  page = 1,
  limit,
  pageSize = limit ?? 20,
  includeRetired = false,
  unified = false,
  evidence = false,
  external = false,
} = {}) {
  if (unified || evidence || external || (Array.isArray(scopes) && scopes.some((s) => ["logs", "capsules", "handoff", "state", "code", "docs"].includes(s)))) {
    const u = searchUnifiedContinuity(projectRoot, {
      query,
      scopes: Array.isArray(scopes) ? scopes.map((s) => (s === "active" ? "ledger" : s)) : undefined,
      limit: Math.max(1, Math.min(100, Number(pageSize) || 20)),
      external: external === true,
      includeEvidence: evidence === true,
    });
    if (u.ok) {
      const items = (u.items || []).map((it) => ({
        ref: `${it.scope}:${it.ref}`,
        kind: it.scope === "ledger" ? "active" : it.scope,
        key: it.ref,
        title: it.title || it.ref,
        score: it.score,
        matchedTerms: it.hits || [],
        snippet: it.excerpt || "",
        version: it.version,
        startLine: it.startLine,
        endLine: it.endLine,
      }));
      return {
        ok: true,
        query,
        unified: true,
        total: items.length,
        page: 1,
        pageSize: items.length || Number(pageSize) || 20,
        totalPages: 1,
        coverage: u.coverage,
        ...(u.evidencePacket ? { evidence: u.evidencePacket } : {}),
        note: "分数仅表示字面重合，下结论前请用 ledger_read 或 ledger_map(op:'expand') 读原文。",
        items,
      };
    }
  }
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, error: "项目尚未初始化台账。", items: [], total: 0 };

  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) {
    return { ok: true, query, total: 0, page: 1, pageSize, items: [] };
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  const scopeSet = new Set(scopes);
  const hits = [];

  // 1. 单文件核心记忆（active / journal / principles）
  const singleDocs = [
    ["active", "LEDGER.md", paths.activePath, "活跃台账"],
    ["journal", "JOURNAL.md", paths.journalPath, "回合流水"],
    ["principles", "PRINCIPLES.md", paths.principlesPath, "根本原则"],
  ];
  for (const [kind, key, filePath, title] of singleDocs) {
    if (!scopeSet.has(kind) || !filePath || !fs.existsSync(filePath)) continue;
    const clean = stripFingerprints(readTextSafe(filePath) || "");
    const scored = scoreDocument(title, clean, tokens, false);
    if (scored) {
      hits.push({
        ref: `${kind}:${key}`,
        kind,
        key,
        title,
        isDeprecated: false,
        ...scored,
      });
    }
  }

  // 2. 卡片型核心记忆（decisions / goals / lessons）
  for (const kind of ["decisions", "goals", "lessons"]) {
    if (!scopeSet.has(kind)) continue;
    hits.push(...searchCards(projectRoot, kind, tokens, includeRetired));
  }

  // 3. 归档与分流碎片（archive / stash）
  const extraDirs = [
    ["archive", paths.archiveDir],
    ["stash", paths.stashDir],
  ];
  for (const [kind, dir] of extraDirs) {
    if (!scopeSet.has(kind)) continue;
    for (const file of collectMarkdownFiles(dir)) {
      const rel = path.relative(dir, file).replace(/\\/g, "/");
      const clean = stripFingerprints(readTextSafe(file) || "");
      const scored = scoreDocument(rel, clean, tokens, false);
      if (scored) {
        hits.push({
          ref: `${kind}:${rel}`,
          kind,
          key: rel,
          title: rel,
          isDeprecated: false,
          ...scored,
        });
      }
    }
  }

  // 4. 扩展记忆（extensions）
  if (scopeSet.has("extensions")) {
    for (const ext of listExtensions(projectRoot)) {
      const extDir = path.join(paths.extensionsDir, ext.id);
      for (const file of collectMarkdownFiles(extDir)) {
        const rel = path.relative(extDir, file).replace(/\\/g, "/");
        const clean = stripFingerprints(readTextSafe(file) || "");
        const scored = scoreDocument(`${ext.id} ${ext.name} ${rel}`, clean, tokens, false);
        if (scored) {
          hits.push({
            ref: `extensions:${ext.id}/${rel}`,
            kind: "extensions",
            key: `${ext.id}/${rel}`,
            title: `${ext.name} · ${rel}`,
            isDeprecated: false,
            ...scored,
          });
        }
      }
    }
  }

  hits.sort((a, b) => b.score - a.score);
  const pSize = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const pNum = Math.max(1, Number(page) || 1);
  const start = (pNum - 1) * pSize;

  return {
    ok: true,
    query,
    total: hits.length,
    page: pNum,
    pageSize: pSize,
    totalPages: Math.max(1, Math.ceil(hits.length / pSize)),
    note: "分数仅表示字面重合，下结论前请用 ledger_read 读原文。",
    items: hits.slice(start, start + pSize),
  };
}
