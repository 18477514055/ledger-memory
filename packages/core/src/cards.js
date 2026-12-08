/**
 * 卡片化核心记忆模块（decisions / goals / lessons）
 *
 * - 一卡一文件：D1.md / g1.md / L1.md
 * - 字段解析与协议格式预览（模型与看板共享同一套逻辑）
 * - 多维索引表生成（ledger_index：模型判断 3.0 / 新近度 1.5 / 稳定性 0.8 / 星级 1.0，作废卡降权）
 * - CAS 冲突保护（ifMatch ETag）与备份
 */
import fs from "node:fs";
import path from "node:path";
import {
  computeEtag,
  ensureDir,
  formatLocalTime,
  isUnderReal,
  readTextSafe,
  writeFileAtomic,
} from "./utils.js";
import { stampFingerprint, stripFingerprints } from "./fingerprint.js";
import { fingerprintBrandOf } from "./protocol.js";
import { locateRelocatedMemoryFile, resolveProjectPaths, readManifest } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { backupBeforeWrite } from "./backup.js";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";

const SAFE_CARD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function isSafeCardKey(key) {
  return typeof key === "string" && SAFE_CARD_KEY_RE.test(key) && !key.includes("..");
}

/**
 * 解析 Markdown ATX 章节（严格跳过围栏代码块 ``` / ~~~，保留精确字节偏移，不损耗未改章节）
 */
export function parseMarkdownSections(text) {
  const src = String(text ?? "");
  const lines = [...src.matchAll(/[^\n]*(?:\n|$)/g)].filter((m) => m[0] !== "");
  const heads = [];
  let fence = null;

  for (const m of lines) {
    const line = m[0].replace(/\r?\n$/, "");
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      if (!fence) fence = { char: f[1][0], length: f[1].length };
      else if (f[1][0] === fence.char && f[1].length >= fence.length && f[2].trim() === "") fence = null;
      continue;
    }
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (!fence && h) {
      heads.push({ start: m.index, level: h[1].length, title: h[2].trim(), line });
    }
  }

  return heads.map((h, i) => {
    const nextSameOrHigher = heads.slice(i + 1).find((n) => n.level <= h.level);
    const end = nextSameOrHigher ? nextSameOrHigher.start : src.length;
    return {
      ...h,
      key: `section:${i + 1}`,
      end,
      text: src.slice(h.start, end),
    };
  });
}

/** 校验并规范化卡片结构化元字段（拒绝非法字段类型，防止破坏卡片格式） */
export function validateCardFields(fields) {
  if (fields === undefined || fields === null) return { ok: true, fields: {} };
  if (typeof fields !== "object" || Array.isArray(fields)) {
    return { ok: false, error: "非法字段格式：fields 必须为键值对象。" };
  }
  const clean = {};
  for (const [k, v] of Object.entries(fields)) {
    const key = String(k || "").trim();
    if (!key || /[\r\n*:]/.test(key)) {
      return { ok: false, error: `非法字段名: ${key}` };
    }
    if (v === undefined || v === null) continue;
    if (typeof v === "object") {
      return { ok: false, error: `字段「${key}」的值不支持嵌套对象或数组，请使用纯文本。` };
    }
    const val = String(v).replace(/\r?\n/g, " ").trim();
    if (val !== "") clean[key] = val;
  }
  return { ok: true, fields: clean };
}

/** 获取指定类别的目录路径 */
export function getCardDir(projectRoot, manifest, kind) {
  const paths = resolveProjectPaths(projectRoot, manifest);
  if (kind === "decisions") return paths.decisionsDir || path.join(paths.memoryRoot, "decisions");
  if (kind === "goals") return paths.goalsDir || path.join(paths.memoryRoot, "goals");
  if (kind === "lessons") return paths.lessonsDir || path.join(paths.memoryRoot, "lessons");
  throw new Error(`不支持的卡片类型: ${kind}`);
}

export const GOAL_STATUS_LABEL = {
  root: "根本目标",
  active: "进行中",
  paused: "搁置",
  done: "已完成",
  dropped: "已放弃",
};

export const LESSON_KINDS = ["尺子错", "夹具错", "守卫错", "假设错", "记录错", "其他"];
export const EXPERIENCE_KINDS = ["机制", "入口", "约定", "速查", "其他"];

function normalizeGoalStatusLabel(rawStatus) {
  const s = String(rawStatus || "").trim();
  if (!s) return GOAL_STATUS_LABEL.active;
  if (GOAL_STATUS_LABEL[s]) return GOAL_STATUS_LABEL[s];
  if (/根本|root/i.test(s)) return GOAL_STATUS_LABEL.root;
  if (/完成|done/i.test(s)) return GOAL_STATUS_LABEL.done;
  if (/搁置|阻塞|暂停|paused|blocked/i.test(s)) return GOAL_STATUS_LABEL.paused;
  if (/放弃|作废|废弃|取消|dropped|deprecated/i.test(s)) return GOAL_STATUS_LABEL.dropped;
  return GOAL_STATUS_LABEL.active;
}

/** 解析卡片 Markdown 文本为结构化字段（100% 兼容 DSH 原生协议与旧格式） */
export function parseCardContent(rawText, fallbackKey = "") {
  const clean = stripFingerprints(rawText || "").trim();
  const lines = clean.split(/\r?\n/);
  let title = fallbackKey;
  let startIdx = 0;
  const fields = {};

  // 第一轮：优先精确定位 DSH 协议级标题（兼容从 V2 单文件拆出的顶部带 # 说明头的首卡如 E1.md）
  let matchedHeading = false;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const gm = ln.match(/^##\s*目标\s+([A-Za-z0-9._-]+)\s*(?:[·|]\s*(.*))?$/);
    if (gm) {
      title = gm[1];
      if (gm[2] && gm[2].trim()) fields["状态"] = gm[2].trim();
      startIdx = i + 1;
      matchedHeading = true;
      break;
    }
    const lm = ln.match(/^##\s*(经验|教训)\s+(\S+)\s*(?:[·|]\s*(.*))?$/);
    if (lm) {
      fields["类型"] = lm[1];
      if (lm[3] && lm[3].trim()) fields["分类"] = lm[3].trim();
      title = lm[3]?.trim() || lm[2];
      startIdx = i + 1;
      matchedHeading = true;
      break;
    }
    if (fallbackKey && new RegExp(`^##\\s+${fallbackKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9A-Za-z])`).test(ln)) {
      title = ln.replace(/^##\s+/, "").trim();
      startIdx = i + 1;
      matchedHeading = true;
      break;
    }
  }
  // 第二轮：未命中特定协议标题时，回退匹配首个 # 或 ## 标题
  if (!matchedHeading) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^#{1,2}\s+(.+)$/);
      if (m) {
        title = m[1].trim();
        startIdx = i + 1;
        break;
      }
    }
  }

  let bodyStart = startIdx;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") {
      bodyStart = i + 1;
      continue;
    }
    // 兼容 "- **字段**：值" 与 DSH 原生 "- 字段: 值"
    const fmBold = line.match(/^-\s*\*\*([^*]+)\*\*[：:]\s*(.*)$/);
    const fmPlain = !fmBold ? line.match(/^-\s*([^:：\n]{1,24})\s*[:：]\s*(.*)$/) : null;
    const fm = fmBold || fmPlain;
    if (fm) {
      const k = fm[1].trim();
      const v = fm[2].trim();
      fields[k] = v;
      if (k === "title" && v) title = v;
      if (k === "标题" && v) title = v;
      if (k === "parent") fields["父目标"] = v === "-" || v === "无" ? "" : v;
      bodyStart = i + 1;
    } else {
      break;
    }
  }

  const body = lines.slice(bodyStart).join("\n").trim();
  const statusText = `${title} ${fields["状态"] || ""} ${fields["status"] || ""}`;
  const isDeprecated = /作废|deprecated|已废弃|已放弃|已取消/i.test(statusText);
  const starFromField = typeof fields["星级"] === "string"
    ? ((fields["星级"].match(/★/g) || []).length || Number(fields["星级"]) || 0)
    : Number(fields["星级"] || fields["stars"] || 0);
  const starCount = (title.match(/★/g) || []).length || starFromField;

  return {
    key: fallbackKey,
    title,
    fields,
    body,
    isDeprecated,
    stars: Math.min(5, Math.max(0, starCount)),
    rawClean: clean,
  };
}

/** 按 DSH V3 原生协议渲染卡片文本（与原 DSH parseGoalCards/parseLessonEntries/boardRead 100% 互逆） */
export function renderCardMarkdown(kind, key, { title, fields = {}, body = "" }) {
  const oneLine = (v) => String(v ?? "").replace(/\s*\r?\n\s*/g, " ").trim();
  const safeTitle = oneLine(title || key);
  const f = fields && typeof fields === "object" ? { ...fields } : {};

  if (kind === "goals") {
    const statusLabel = normalizeGoalStatusLabel(f["状态"] || f["status"]);
    const parentVal = oneLine(f["父目标"] || f["parent"] || "");
    const updatedAt = oneLine(f["更新于"] || f["updated"] || formatLocalTime(new Date(), false));
    const lines = [
      `## 目标 ${oneLine(key)} · ${statusLabel}`,
      `- parent: ${parentVal && parentVal !== "无" ? parentVal : "-"}`,
      `- title: ${safeTitle.replace(new RegExp(`^${key}\\s*[·\\-:]\\s*`), "") || safeTitle}`,
      `- 更新于: ${updatedAt}`,
    ];
    if (oneLine(f["关键结果"])) lines.push(`- 关键结果: ${oneLine(f["关键结果"])}`);
    if (oneLine(f["教训"])) lines.push(`- 教训: ${oneLine(f["教训"])}`);
    const skip = new Set(["状态", "status", "父目标", "parent", "title", "更新于", "updated", "关键结果", "教训", "日期"]);
    for (const [k, v] of Object.entries(f)) {
      if (!skip.has(k) && oneLine(v) !== "") lines.push(`- ${k}: ${oneLine(v)}`);
    }
    if (body && String(body).trim() !== "") lines.push("", String(body).trim());
    return lines.join("\n") + "\n";
  }

  if (kind === "lessons") {
    const isExp = f["类型"] === "经验" || /^E\d+/i.test(key);
    const typeLabel = isExp ? "经验" : "教训";
    const allowedKinds = isExp ? EXPERIENCE_KINDS : LESSON_KINDS;
    const rawSubKind = oneLine(f["分类"] || f["kind"] || "");
    const subKind = allowedKinds.includes(rawSubKind) ? rawSubKind : (isExp ? "机制" : "其他");
    const cleanTitle = safeTitle.replace(new RegExp(`^${key}\\s*[·\\-:]\\s*`), "") || safeTitle;
    const lines = [
      `## ${typeLabel} ${oneLine(key)} · ${subKind}`,
      `- 标题: ${cleanTitle}`,
    ];
    if (oneLine(f["现象"])) lines.push(`- 现象: ${oneLine(f["现象"])}`);
    if (oneLine(f["根因"])) lines.push(`- 根因: ${oneLine(f["根因"])}`);
    if (oneLine(f["出处"])) lines.push(`- 出处: ${oneLine(f["出处"])}`);
    if (oneLine(f["正解"])) lines.push(`- 正解: ${oneLine(f["正解"])}`);
    if (oneLine(f["适用范围"])) lines.push(`- 适用范围: ${oneLine(f["适用范围"])}`);
    if (oneLine(f["相关文件"])) lines.push(`- 相关文件: ${oneLine(f["相关文件"])}`);
    const atVal = oneLine(f["时间"] || f["日期"] || formatLocalTime(new Date(), false).slice(0, 10));
    lines.push(`- 时间: ${atVal}`);
    const skip = new Set(["类型", "分类", "kind", "标题", "现象", "根因", "出处", "正解", "适用范围", "相关文件", "时间", "日期"]);
    for (const [k, v] of Object.entries(f)) {
      if (!skip.has(k) && oneLine(v) !== "") lines.push(`- ${k}: ${oneLine(v)}`);
    }
    if (body && String(body).trim() !== "") lines.push("", String(body).trim());
    return lines.join("\n") + "\n";
  }

  // decisions：严格使用二级标题 ## D<n> · <标题>（对齐原 DSH board-model.js:178）
  const heading = safeTitle.startsWith(key) ? `## ${safeTitle}` : `## ${key} · ${safeTitle}`;
  const metaLines = [];
  for (const [k, v] of Object.entries(f)) {
    if (v !== undefined && v !== null && oneLine(v) !== "") {
      metaLines.push(`- ${k}: ${oneLine(v)}`);
    }
  }
  const parts = [heading];
  if (metaLines.length > 0) parts.push("", ...metaLines);
  if (body && String(body).trim() !== "") parts.push("", String(body).trim());
  return parts.join("\n") + "\n";
}

/** 列出某类别下所有卡片（跳过 _INDEX.md 与 DSH 原生 INDEX.md 缓存索引） */
export function listCards(projectRoot, kind) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return [];
  const dir = getCardDir(projectRoot, manifest, kind);
  if (!fs.existsSync(dir)) return [];

  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("_") && e.name.toUpperCase() !== "INDEX.MD")
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));

  const cards = [];
  for (const ent of entries) {
    const key = ent.name.replace(/\.md$/i, "");
    const absPath = path.join(dir, ent.name);
    const raw = readTextSafe(absPath) || "";
    const stat = fs.statSync(absPath);
    const parsed = parseCardContent(raw, key);
    cards.push({
      kind,
      key,
      fileName: ent.name,
      absPath,
      etag: computeEtag(raw),
      mtimeMs: stat.mtimeMs,
      updatedAt: formatLocalTime(stat.mtimeMs, true),
      ...parsed,
    });
  }
  return cards;
}

/** 读取单张卡片（带 ETag、结构化字段；若被改名/搬家则通过指纹机械寻回并明报告警） */
export function readCard(projectRoot, kind, key) {
  if (!isSafeCardKey(key)) throw new Error(`非法卡片编号: ${key}`);
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const paths = resolveProjectPaths(projectRoot, manifest);
  const dir = getCardDir(projectRoot, manifest, kind);
  let filePath = path.join(dir, `${key}.md`);
  if (!isUnderReal(dir, filePath)) throw new Error("安全拒绝：卡片路径越界。");

  let relocated = false;
  let actualRelPath = null;
  let warning = null;

  if (!fs.existsSync(filePath)) {
    const hit = locateRelocatedMemoryFile(paths.memoryRoot, manifest.projectId, kind, key);
    if (!hit) return null;
    filePath = hit.absPath;
    relocated = true;
    actualRelPath = hit.relPath;
    warning = hit.warning;
  }

  const guard = refuseMemoryRoleCollision(paths.memoryRoot, manifest, kind, filePath, { writing: false });
  if (!guard.ok) throw new Error(guard.reason);

  const raw = readTextSafe(filePath) || "";
  const stat = fs.statSync(filePath);
  const parsed = parseCardContent(raw, key);
  return {
    kind,
    key,
    absPath: filePath,
    etag: computeEtag(raw),
    mtimeMs: stat.mtimeMs,
    updatedAt: formatLocalTime(stat.mtimeMs, true),
    raw,
    relocated,
    actualRelPath,
    warning,
    ...parsed,
  };
}

/** 计算下一个默认卡片编号（D<n> / g<n> / L<n>） */
export function nextCardKey(projectRoot, kind) {
  const prefix = kind === "decisions" ? "D" : kind === "goals" ? "g" : "L";
  const cards = listCards(projectRoot, kind);
  let maxNum = 0;
  const re = new RegExp(`^${prefix}(\\d+)$`, "i");
  for (const c of cards) {
    const m = c.key.match(re);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `${prefix}${maxNum + 1}`;
}

/**
 * 写入/更新单张卡片（支持 preview 模式、CAS ifMatch 校验、跨角色守卫、热覆盖备份与自动三处指纹）
 */
export function writeCard(projectRoot, kind, key, payload = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const finalKey = key || nextCardKey(projectRoot, kind);
  if (!isSafeCardKey(finalKey)) throw new Error(`非法卡片编号: ${finalKey}`);
  if (payload.expectedKey && payload.expectedKey !== finalKey) {
    return {
      ok: false,
      error: `保护边界拒绝：不允许篡改卡片条目身份（期望 ${payload.expectedKey}，请求 ${finalKey}）。`,
    };
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  const dir = getCardDir(projectRoot, manifest, kind);
  ensureDir(dir);
  const filePath = path.join(dir, `${finalKey}.md`);
  if (!isUnderReal(dir, filePath)) throw new Error("安全拒绝：卡片路径越界。");
  const guard = refuseMemoryRoleCollision(paths.memoryRoot, manifest, kind, filePath, { writing: true });
  if (!guard.ok) return { ok: false, error: guard.reason };

  const exists = fs.existsSync(filePath);
  const prevRaw = exists ? fs.readFileSync(filePath, "utf8") : "";
  const prevEtag = exists ? computeEtag(prevRaw) : null;

  // CAS 冲突保护
  if (payload.ifMatch && exists && payload.ifMatch !== prevEtag) {
    return {
      ok: false,
      conflict: true,
      error: `写入冲突：卡片 ${finalKey} 已被其他会话或外部编辑器修改（期望 ${payload.ifMatch}，当前 ${prevEtag}）。请先读取最新内容合并后再保存。`,
      currentEtag: prevEtag,
    };
  }

  let markdown;
  if (typeof payload.content === "string" && payload.content.trim() !== "" && !payload.fields) {
    markdown = payload.content.trim() + "\n";
  } else {
    const validated = validateCardFields(payload.fields);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const existingFields = exists && payload.preserveUnknownFields !== false
      ? parseCardContent(prevRaw, finalKey).fields
      : {};
    const fields = { ...existingFields, ...validated.fields };
    if (!fields["日期"] && !exists) fields["日期"] = formatLocalTime(new Date(), false).slice(0, 10);
    if (kind === "goals" && !fields["状态"]) fields["状态"] = payload.status || "进行中";
    markdown = renderCardMarkdown(kind, finalKey, {
      title: payload.title || finalKey,
      fields,
      body: payload.body ?? payload.content ?? "",
    });
  }

  const settings = resolveEffectiveSettings(manifest);
  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(markdown, { kind, project: manifest.projectId, key: finalKey, brand: fingerprintBrandOf(manifest) })
    : markdown;

  if (payload.preview) {
    return {
      ok: true,
      preview: true,
      kind,
      key: finalKey,
      formatted: markdown,
      etag: computeEtag(finalRaw),
    };
  }

  let backupPath = null;
  if (exists && payload.createBackup !== false) {
    const bak = backupBeforeWrite(paths.memoryRoot, filePath, kind);
    backupPath = bak?.backupPath || null;
  }
  writeFileAtomic(filePath, finalRaw);

  return {
    ok: true,
    kind,
    key: finalKey,
    absPath: filePath,
    etag: computeEtag(finalRaw),
    created: !exists,
    backupPath,
  };
}

/** 渲染目标树摘要（按父节点 parent 串联成树） */
export function renderGoalTree(projectRoot) {
  const goals = listCards(projectRoot, "goals");
  if (goals.length === 0) return { goals: [], markdown: "（当前无目标树卡片）" };

  const byKey = new Map(goals.map((g) => [g.key, { ...g, children: [] }]));
  const roots = [];

  for (const node of byKey.values()) {
    const parentKey = node.fields["父目标"] || node.fields["parent"] || "";
    if (parentKey && byKey.has(parentKey)) {
      byKey.get(parentKey).children.push(node);
    } else {
      roots.push(node);
    }
  }

  const lines = [];
  function walk(node, depth) {
    const indent = "  ".repeat(depth);
    const status = node.fields["状态"] || node.fields["status"] || "进行中";
    const icon = /完成|done/i.test(status) ? "✅" : /作废|取消/i.test(status) ? "🚫" : /阻塞|blocked/i.test(status) ? "⛔" : "🎯";
    lines.push(`${indent}- ${icon} **${node.key}** · ${node.title.replace(new RegExp(`^${node.key}\\s*[·\\-:]\\s*`), "")}（${status}）`);
    for (const child of node.children) walk(child, depth + 1);
  }
  for (const r of roots) walk(r, 0);

  return { goals, markdown: lines.join("\n") };
}

/**
 * ledger_index：为卡片目录生成多维索引表
 * 权重融合公式（对齐 DSH）：模型判断 3.0 / 新近度 1.5 / 稳定性 0.8 / 星级 1.0，作废卡大幅降权（×0.15）
 */
export function buildCardIndex(projectRoot, kind = "decisions", { modelScores = {}, writeCache = true } = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const cards = listCards(projectRoot, kind);
  const now = Date.now();

  const ranked = cards.map((card) => {
    const ageDays = Math.max(0, (now - card.mtimeMs) / 86400000);
    const recencyScore = Math.exp(-ageDays / 30); // 30天半衰期
    const stabilityScore = Math.min(1, (card.rawClean.length / 800));
    const starScore = card.stars / 5;
    const modelScore = Number.isFinite(Number(modelScores[card.key]))
      ? Math.max(0, Math.min(1, Number(modelScores[card.key])))
      : 0.5;

    let total = modelScore * 3.0 + recencyScore * 1.5 + stabilityScore * 0.8 + starScore * 1.0;
    if (card.isDeprecated) total *= 0.15;

    return {
      key: card.key,
      title: card.title,
      score: Number(total.toFixed(3)),
      stars: card.stars,
      isDeprecated: card.isDeprecated,
      updatedAt: card.updatedAt,
    };
  }).sort((a, b) => b.score - a.score);

  const lines = [
    `# ${kind} 多维索引表（缓存视图 · 权威数据以卡片文件为准）`,
    `> 生成时间：${formatLocalTime(new Date(), true)} · 共 ${ranked.length} 张卡片`,
    "",
    "| 编号 | 综合分 | 星级 | 状态 | 标题 | 更新时间 |",
    "|---|---:|---:|---|---|---|",
    ...ranked.map((r) => `| ${r.key} | ${r.score} | ${"★".repeat(r.stars) || "-"} | ${r.isDeprecated ? "已作废" : "生效"} | ${r.title.replace(/\|/g, "\\|")} | ${r.updatedAt} |`),
    "",
  ];
  const markdown = lines.join("\n");

  if (writeCache) {
    const dir = getCardDir(projectRoot, manifest, kind);
    ensureDir(dir);
    writeFileAtomic(path.join(dir, "_INDEX.md"), markdown);
  }

  return { ok: true, kind, count: ranked.length, items: ranked, markdown };
}
