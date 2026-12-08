/**
 * 多维文件锚定与记忆面材料地图引擎（完全对齐原 DSH lib/part6.js 六维相对秩融合）
 *
 * 六维相对秩融合（缺值维度不惩罚，按可得维度归一化）：
 * 1. firsthand  (权重 3.0)：证据一手度 —— 仅认显式标注 [本地一手] / [官方一手] / [未证实]，绝不以引用密度代理
 * 2. recency    (权重 2.0)：新近度 —— 优先采用文件内声明日期，缺则退回 mtime
 * 3. cited      (权重 1.5)：被引用次数 —— 全记忆面被引用频次（缺为 0）
 * 4. generation (权重 2.5)：代次 —— 文件内最大决策编号 D<n> 与全库最大 D 对比
 * 5. size       (权重 0.5)：体量预算 —— D79 125KB 轻量化偏好（适中体积不溢预算）
 * 6. star       (权重 1.0)：星级权重 —— 文本内 ★ 数量
 *
 * 扫描范围：docs/ · extensions/ · _stash/ · _handoff/ · _ledger-archive/ · decisions/ · goals/ · lessons/
 */
import fs from "node:fs";
import path from "node:path";
import { readTextSafe } from "./utils.js";
import { readManifest, resolveProjectPaths } from "./project.js";

export const FILE_ANCHOR_WEIGHTS = {
  firsthand: 3.0,
  recency: 2.0,
  cited: 1.5,
  generation: 2.5,
  size: 0.5,
  star: 1.0,
};

const SIZE_BUDGET_BYTES = 125 * 1024; // D79: 125KB 预算上限
const MAX_SCAN_FILES = 300;

/** 维度 1：一手度（仅认显式标注，未标注返回 null 不惩罚） */
export function evidenceLevelOf(text) {
  const src = String(text || "");
  if (/\[(?:本地一手|官方一手|实测一手)\]/.test(src)) return 1.0;
  if (/\[(?:二手|转述|待核实|未证实)\]/.test(src)) return 0.2;
  return null;
}

/** 维度 2：文件内声明日期优先于 mtime */
export function declaredDateMs(text, fallbackMtimeMs = 0) {
  const src = String(text || "").slice(0, 4000);
  const matches = [...src.matchAll(/\b(20\d{2}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?\b/g)];
  let best = 0;
  for (const m of matches) {
    const iso = m[2] ? `${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}` : `${m[1]}T00:00:00`;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts > best) best = ts;
  }
  return best > 0 ? best : fallbackMtimeMs || 0;
}

/** 维度 4：提取文件内最大决策代次编号 D<n> */
export function maxDecisionRefOf(text) {
  const src = String(text || "");
  let maxD = 0;
  for (const m of src.matchAll(/(?:^|[^A-Za-z0-9])D(\d+)(?![A-Za-z0-9])/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > maxD) maxD = n;
  }
  return maxD > 0 ? maxD : null;
}

/** 维度 6：星级计数（★） */
export function starCountOf(text) {
  const matches = String(text || "").match(/★/g);
  return matches ? Math.min(5, matches.length) : 0;
}

/** 相对秩归一化（0..1，忽略 null 值，缺值不惩罚） */
export function ranksOf(values) {
  const indexed = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
      indexed.push({ i, v: Number(v) });
    }
  }
  const out = new Array(values.length).fill(null);
  if (indexed.length === 0) return out;
  if (indexed.length === 1) {
    out[indexed[0].i] = 1.0;
    return out;
  }
  indexed.sort((a, b) => a.v - b.v);
  const denom = indexed.length - 1;
  let k = 0;
  while (k < indexed.length) {
    let end = k;
    while (end + 1 < indexed.length && indexed[end + 1].v === indexed[k].v) end++;
    const avgRank = (k + end) / 2 / denom;
    for (let j = k; j <= end; j++) {
      out[indexed[j].i] = Number(avgRank.toFixed(4));
    }
    k = end + 1;
  }
  return out;
}

/** 扫描记忆面全部候选材料（受 MAX_SCAN_FILES 上限保护） */
export function scanMemorySurface(projectRoot) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return [];
  const paths = resolveProjectPaths(projectRoot, manifest);

  const roots = [
    { area: "decisions", dir: paths.decisionsDir },
    { area: "goals", dir: paths.goalsDir },
    { area: "lessons", dir: paths.lessonsDir },
    { area: "handoff", dir: paths.handoffDir },
    { area: "extensions", dir: paths.extensionsDir },
    { area: "stash", dir: paths.stashDir },
    { area: "archive", dir: paths.archiveDir },
    { area: "docs", dir: path.join(paths.projectRoot, "docs") },
  ].filter((r) => r.dir && fs.existsSync(r.dir));

  const files = [];
  function walk(dir, area, depth = 0) {
    if (files.length >= MAX_SCAN_FILES || depth > 5) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, area, depth + 1);
      } else if (ent.isFile() && /\.(md|txt)$/i.test(ent.name) && !ent.name.startsWith("_INDEX") && ent.name.toUpperCase() !== "INDEX.MD") {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 2 * 1024 * 1024) continue; // 跳过超大文件防阻塞
          const text = readTextSafe(full) || "";
          const relPath = path.relative(paths.projectRoot, full).replace(/\\/g, "/");
          files.push({
            area,
            name: ent.name,
            relPath,
            absPath: full,
            bytes: stat.size,
            mtimeMs: stat.mtimeMs,
            text,
          });
        } catch {
          // 跳过不可读文件
        }
      }
    }
  }

  for (const r of roots) walk(r.dir, r.area, 0);
  return files;
}

/** 计算单个文件六维原始特征 */
export function fileAnchorDims(file, allTextsJoined = "") {
  const baseNoExt = file.name.replace(/\.[^.]+$/, "");
  let cited = 0;
  if (allTextsJoined && baseNoExt.length >= 2) {
    const escaped = baseNoExt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = allTextsJoined.match(new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g"));
    cited = Math.max(0, (m ? m.length : 0) - 1);
  }
  const sizeScore = file.bytes <= SIZE_BUDGET_BYTES ? 1 - file.bytes / (SIZE_BUDGET_BYTES * 2) : 0.1;
  return {
    firsthand: evidenceLevelOf(file.text),
    recency: declaredDateMs(file.text, file.mtimeMs),
    cited,
    generation: maxDecisionRefOf(file.text),
    size: Number(sizeScore.toFixed(4)),
    star: starCountOf(file.text),
  };
}

/**
 * 执行六维相对秩文件锚定排序（缺值不惩罚，同时支持当前聚焦文件加权）
 */
export function anchorFiles(projectRoot, { focusFiles = [], limit = 12 } = {}) {
  const items = scanMemorySurface(projectRoot);
  if (items.length === 0) return [];

  // 合并文本用于计算相互引用频次（限制总长度保证毫秒级）
  const corpus = items.map((f) => f.text.slice(0, 6000)).join("\n");
  const rawDims = items.map((f) => fileAnchorDims(f, corpus));

  const dimKeys = Object.keys(FILE_ANCHOR_WEIGHTS);
  const rankMap = {};
  for (const dk of dimKeys) {
    rankMap[dk] = ranksOf(rawDims.map((d) => d[dk]));
  }

  const focusNames = (focusFiles || []).map((f) => path.basename(String(f || "")).toLowerCase()).filter(Boolean);

  const ranked = items.map((f, idx) => {
    let weightedSum = 0;
    let weightTotal = 0;
    const dimRanks = {};
    for (const dk of dimKeys) {
      const r = rankMap[dk][idx];
      dimRanks[dk] = r;
      if (r !== null) {
        weightedSum += r * FILE_ANCHOR_WEIGHTS[dk];
        weightTotal += FILE_ANCHOR_WEIGHTS[dk];
      }
    }
    let score = weightTotal > 0 ? weightedSum / weightTotal : 0;

    // 当前聚焦文件关联加成
    const lowPath = f.relPath.toLowerCase();
    const lowText = f.text.slice(0, 4000).toLowerCase();
    const focusHit = focusNames.some((n) => lowPath.includes(n) || lowText.includes(n));
    if (focusHit) score = Math.min(1, score + 0.15);

    const firstHeading = (f.text.match(/^#{1,2}\s+(.+)$/m)?.[1] || f.name).trim().slice(0, 60);
    return {
      area: f.area,
      relPath: f.relPath,
      name: f.name,
      title: firstHeading,
      bytes: f.bytes,
      score: Number((score * 100).toFixed(1)),
      focusHit,
      dims: rawDims[idx],
      dimRanks,
    };
  });

  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, Math.max(1, limit));
}

/**
 * 渲染六维记忆面材料地图与建议阅读顺序（注入给模型）
 */
export function renderSurfaceMap(projectRoot, { focusFiles = [], limit = 8 } = {}) {
  const anchored = anchorFiles(projectRoot, { focusFiles, limit });
  if (anchored.length === 0) return "";

  const lines = [
    "### 文件锚定 · 记忆面材料地图与建议阅读顺序（六维相对秩）",
    "> 按一手度(3.0) · 代次(2.5) · 新近度(2.0) · 被引用(1.5) · 星级(1.0) · 体量(0.5) 融合排序（缺值不惩罚）：",
  ];
  for (let i = 0; i < anchored.length; i++) {
    const a = anchored[i];
    const tags = [];
    if (a.dims.firsthand === 1) tags.push("一手");
    if (a.dims.generation) tags.push(`D${a.dims.generation}`);
    if (a.dims.star > 0) tags.push("★".repeat(a.dims.star));
    if (a.focusHit) tags.push("当前聚焦");
    const tagPart = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
    lines.push(`${i + 1}. \`${a.relPath}\`（${a.score} 分 · ${a.area}${tagPart}）— ${a.title}`);
  }
  return lines.join("\n");
}
