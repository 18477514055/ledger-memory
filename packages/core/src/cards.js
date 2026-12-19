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
  withProjectWriter,
  readTextSafe,
  writeFileAtomic,
} from "./utils.js";
import { extractFingerprint, stampFingerprint, stripFingerprints } from "./fingerprint.js";
import { readFingerprint3, readLocalCard, verifySeal } from "./v5-io.js";
import {
  applyV5HeaderToText, markV5CardSuperseded, parseV5Header,
  v5NormalizeList, v5NormalizeStatus, v5StatusSpecOf, V5_CONFIDENCE_LIST,
} from "./v5-protocol.js";
import { fingerprintBrandOf } from "./protocol.js";
import { locateRelocatedMemoryFile, resolveProjectPaths, readManifest } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { backupBeforeWrite } from "./backup.js";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";

const SAFE_CARD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const REPEATED_FIELDS = new Set(["相关文件", "关键结果", "教训"]);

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
    const val = REPEATED_FIELDS.has(key) ? String(v).trim() : String(v).replace(/[\r\n]+/g, " ").trim();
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

// 仅分离文首 YAML 和标题紧邻的协议块。正文中的分隔线、普通引用及示例不属于抬头。
function splitCardHeader(clean) {
  const front = clean.match(/^---\n[\s\S]*?\n---(?:\n|$)/)?.[0] || "";
  const text = clean.slice(front.length).trimStart();
  const heading = text.match(/^#{1,3}[ \t]+[^\n]*(?:\n|$)/)?.[0] || "";
  const tail = text.slice(heading.length);
  const callout = tail.match(/^(?:[ \t]*\n)*(?=>[ \t]*\*\*V5抬头\*\*)(?:>[ \t]*\*\*(?:V5抬头|范围与触发|替代关系|结论与边界|进度与去向|为何如此[^*\n]*)\*\*[ \t]*[:：][^\n]*(?:\n|$))+(?:[ \t]*---[ \t]*(?:\n|$))?/)?.[0] || "";
  return { front, heading, callout, rest: tail.slice(callout.length) };
}

/** 解析卡片 Markdown 文本为结构化字段（兼容 DSH 原生协议与旧格式） */
export function parseCardContent(rawText, fallbackKey = "") {
  const clean = stripFingerprints(rawText || "").trim();
  const v5 = parseV5Header(rawText);
  const { heading, rest } = splitCardHeader(clean);
  const lines = (heading + rest).split("\n");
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
      fields[k] = REPEATED_FIELDS.has(k) && fields[k] ? `${fields[k]}\n${v}` : v;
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
  const isRetired = v5.status === "superseded" || v5.status === "deprecated";
  const isDeprecated = v5.isV5 ? isRetired : /作废|deprecated|已废弃|已放弃|已取消/i.test(statusText);
  const starFromField = typeof fields["星级"] === "string"
    ? ((fields["星级"].match(/★/g) || []).length || Number(fields["星级"]) || 0)
    : Number(fields["星级"] || fields["stars"] || 0);
  const starCount = (title.match(/★/g) || []).length || starFromField;

  return {
    key: fallbackKey,
    title,
    fields,
    body,
    v5,
    v5Status: v5.status,
    replacedBy: v5.replacedBy,
    isRetired,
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
  const repeated = (label) => String(f[label] ?? "").split(/[\r\n]+/).map(oneLine).filter(Boolean).map((v) => `- ${label}: ${v}`);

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
    lines.push(...repeated("关键结果"), ...repeated("教训"));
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
    lines.push(...repeated("相关文件"));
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

// 无指纹老卡可读写；已存在的三载体必须同时通过身份和正文校验，不能靠编辑认领外来卡。
function checkCardFingerprint(raw, kind, key, projectId) {
  const fp = readFingerprint3(raw);
  if (!fp.ok) return fp.all || fp.corrupt ? fp : { ok: true };
  if ((projectId && fp.id.project !== projectId) || (fp.id.kind && fp.id.kind !== kind) || fp.id.key !== key) {
    return { ok: false, reason: `原指纹与项目、卡类或键不符：${kind}/${key}` };
  }
  if (fp.seal) {
    const seal = verifySeal(raw, fp);
    if (!seal.ok) return seal;
  }
  return fp;
}

/** 列出某类别下所有卡片（跳过 _INDEX.md 与 DSH 原生 INDEX.md 缓存索引） */
export function listCards(projectRoot, kind, { includeRetired = false } = {}) {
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
    const raw = readLocalCard(absPath, { manifest }, kind);
    if (raw === undefined) continue;
    const stat = fs.statSync(absPath);
    const parsed = parseCardContent(raw, key);
    if (!includeRetired && parsed.isRetired) continue;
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

  const raw = fs.readFileSync(filePath, "utf8");
  const fp = checkCardFingerprint(raw, kind, key, manifest.projectId);
  if (!fp.ok) throw new Error(fp.reason);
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
export function nextCardKey(projectRoot, kind, type) {
  const prefix = kind === "decisions" ? "D" : kind === "goals" ? "g" : type === "经验" ? "E" : "L";
  // 文件名独立占号：隐藏、退役、损坏或异项目的卡片同样不得复用。
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const dir = getCardDir(projectRoot, manifest, kind);
  let maxNum = 0;
  const re = new RegExp(`^${prefix}(\\d+)\\.md$`, "i");
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = name.match(re);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  if (!Number.isSafeInteger(maxNum + 1)) throw new Error("无法安全分配下一张卡片编号。");
  return `${prefix}${maxNum + 1}`;
}

// 结构化编辑不把 V5 抬头当正文。没有显式更新抬头时保留其原文和用户 YAML。
function preserveCardHeader(markdown, previous) {
  if (!previous) return markdown;
  const old = splitCardHeader(previous.rawClean);
  const next = splitCardHeader(markdown);
  const front = next.front || old.front;
  const callout = next.callout || old.callout;
  const heading = next.heading || (callout ? old.heading : "");
  return [front, heading, callout, next.rest].filter(Boolean).map((s) => s.endsWith("\n") ? s : `${s}\n`).join("");
}

/**
 * 写入/更新单张卡片。payload.v5 是增量抬头，单独传入时只改抬头；
 * 显式 supersedes 在主卡成功保存后回写，结果逐项列在 supersedeResults 中。
 */
export function writeCard(projectRoot, kind, key, payload = {}) {
  return withProjectWriter(projectRoot, () => writeCardLocked(projectRoot, kind, key, payload));
}

function writeCardLocked(projectRoot, kind, key, payload) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const finalKey = key || nextCardKey(projectRoot, kind, payload.fields?.["类型"]);
  if (!isSafeCardKey(finalKey)) throw new Error(`非法卡片编号: ${finalKey}`);
  if (payload.expectedKey && payload.expectedKey !== finalKey) {
    return {
      ok: false,
      error: `保护边界拒绝：不允许篡改卡片条目身份（期望 ${payload.expectedKey}，请求 ${finalKey}）。`,
    };
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  const dir = getCardDir(projectRoot, manifest, kind);
  const filePath = path.join(dir, `${finalKey}.md`);
  if (!isUnderReal(dir, filePath)) throw new Error("安全拒绝：卡片路径越界。");
  const guard = refuseMemoryRoleCollision(paths.memoryRoot, manifest, kind, filePath, { writing: true });
  if (!guard.ok) return { ok: false, error: guard.reason };

  const exists = fs.existsSync(filePath);
  const prevRaw = exists ? fs.readFileSync(filePath, "utf8") : "";
  const prevEtag = exists ? computeEtag(prevRaw) : null;

  // CAS 冲突保护
  if (payload.ifMatch && payload.ifMatch !== prevEtag) {
    return {
      ok: false,
      conflict: true,
      error: `写入冲突：卡片 ${finalKey} 已被其他会话或外部编辑器修改（期望 ${payload.ifMatch}，当前 ${prevEtag}）。请先读取最新内容合并后再保存。`,
      currentEtag: prevEtag,
    };
  }

  const fp = checkCardFingerprint(prevRaw, kind, finalKey, manifest.projectId);
  if (!fp.ok) return { ok: false, error: fp.reason };
  const previous = exists ? parseCardContent(prevRaw, finalKey) : null;
  const reason = String(payload.reason ?? "").replace(/[\r\n]+/g, " ").trim();
  let patch = payload.v5;
  if (patch !== undefined && (!patch || typeof patch !== "object" || Array.isArray(patch))) {
    return { ok: false, error: "v5 必须为抬头字段对象。" };
  }
  // 老卡详情中的 legacy 是只读诊断，不是 11 态之一；原样回传不能隐式升级。
  if (previous?.v5.legacy && patch?.legacy && patch.status === "legacy") patch = undefined;
  let markdown;
  if (typeof payload.content === "string" && payload.content.trim() !== "" && !payload.fields) {
    markdown = stripFingerprints(payload.content).trim() + "\n";
  } else if (previous && !payload.fields && (!payload.title || payload.title === previous.title) && payload.body === undefined && !payload.status) {
    markdown = previous.rawClean + "\n";
  } else {
    const validated = validateCardFields(payload.fields);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const existingFields = previous && payload.preserveUnknownFields !== false ? previous.fields : {};
    const fields = { ...existingFields, ...validated.fields };
    // 省略字段表示保留，显式空串用于清除旧的可选字段。
    for (const name of ["现象", "正解", "适用范围", "相关文件", "关键结果", "教训"]) {
      if (payload.fields?.[name] === "") delete fields[name];
    }
    if (!fields["日期"] && !exists) fields["日期"] = formatLocalTime(new Date(), false).slice(0, 10);
    if (kind === "goals") {
      fields["状态"] = payload.status || validated.fields["状态"] || validated.fields.status || fields["状态"] || "进行中";
      if (validated.fields.parent && !validated.fields["父目标"]) fields["父目标"] = validated.fields.parent;
    }
    markdown = renderCardMarkdown(kind, finalKey, {
      title: payload.title || validated.fields["标题"] || validated.fields.title || previous?.title || finalKey,
      fields,
      body: payload.body ?? (payload.content === previous?.rawClean ? previous?.body : payload.content) ?? previous?.body ?? "",
    });
    // V2 单文件切出的首卡常有 # 说明及注释，不能随结构化编辑一起丢失。
    if (previous) {
      const prior = splitCardHeader(previous.rawClean);
      const text = prior.heading + prior.rest;
      const at = text.search(/^##\s+(?:目标\s+|经验\s+|教训\s+|D\d+\b)/m);
      if (at > 0) markdown = text.slice(0, at) + markdown;
    }
  }

  markdown = preserveCardHeader(markdown, previous);
  const header = parseV5Header(markdown);
  if (!exists && manifest.protocolVersion >= 5 && !header.isV5) patch ??= {};
  if (reason && exists && !patch?.progress) {
    const action = patch?.status === "deprecated" ? "已退役" : "已纠偏";
    patch = { ...patch, progress: `${action}：${reason}` };
  }
  // 修正原文时同步由正文派生的旧摘要；独立撰写的摘要不随普通看板编辑改变。
  if (kind === "lessons" && previous && (patch || header.isV5)) {
    const next = parseCardContent(markdown, finalKey);
    const oldFix = previous.fields["正解"] || previous.title;
    const newFix = next.fields["正解"] || next.title;
    if (!patch?.summary && newFix !== oldFix && (reason || header.summary === oldFix)) {
      patch = { ...patch, summary: newFix };
    }
    const oldCause = previous.fields["根因"] || previous.fields["出处"];
    const newCause = next.fields["根因"] || next.fields["出处"];
    if (!patch?.rationale && newCause && newCause !== oldCause && (reason || header.rationale === oldCause)) {
      patch = { ...patch, rationale: newCause };
    }
    if (patch?.scope === undefined && previous.fields["适用范围"] !== next.fields["适用范围"]) {
      patch = { ...patch, scope: next.fields["适用范围"] ? [next.fields["适用范围"]] : [] };
    }
    if (patch?.files === undefined && previous.fields["相关文件"] !== next.fields["相关文件"]) {
      patch = { ...patch, files: next.fields["相关文件"]?.split("\n") || [] };
    }
  }
  if (patch?.status !== undefined && !v5NormalizeStatus(patch.status)) return { ok: false, error: "非法 V5 status。" };
  if (patch?.confidence !== undefined && !V5_CONFIDENCE_LIST.includes(patch.confidence)) return { ok: false, error: "非法 V5 confidence。" };
  const status = v5NormalizeStatus(patch?.status) || (header.isV5 ? header.status : "active");
  const label = patch?.customLabel ?? header.customLabel;
  if (patch && status === "custom" && (typeof label !== "string" || !label.trim() || /[\r\n`）]/.test(label))) {
    return { ok: false, error: "自定义状态需要 customLabel。" };
  }
  // 看板可能随普通编辑回传完整抬头。不能反复改写已处理的旧卡、覆盖其原始备份。
  const supersedes = v5NormalizeList(patch?.supersedes, 8)
    .filter((oldKey) => !previous?.v5.supersedes.includes(oldKey));
  for (const oldKey of supersedes) {
    if (!isSafeCardKey(oldKey) || oldKey.toLowerCase() === finalKey.toLowerCase()) {
      return { ok: false, error: `非法替代目标：${oldKey}` };
    }
    const oldGuard = refuseMemoryRoleCollision(paths.memoryRoot, manifest, kind, path.join(dir, `${oldKey}.md`), { writing: true });
    if (!oldGuard.ok) return { ok: false, error: oldGuard.reason };
  }

  const settings = resolveEffectiveSettings(manifest);
  const identity = (fp.id || (settings.autoStampFingerprint && manifest.projectId))
    ? { kind, project: manifest.projectId || fp.id.project, key: finalKey }
    : undefined;
  const brand = fp.id ? extractFingerprint(prevRaw)?.brand : fingerprintBrandOf(manifest);
  let finalRaw = identity
    ? stampFingerprint(markdown, { ...identity, brand })
    : markdown;
  if (patch) {
    finalRaw = applyV5HeaderToText(finalRaw, { ...patch, status }, identity);
    markdown = stripFingerprints(finalRaw).trimEnd() + "\n";
  }
  const v5 = parseV5Header(finalRaw);
  const verified = checkCardFingerprint(finalRaw, kind, finalKey, manifest.projectId);
  if (!verified.ok || (identity && !verified.seal) || (patch && v5.status !== status)) {
    return { ok: false, error: verified.reason || "新抬头或指纹校验失败。" };
  }

  if (payload.preview) {
    return {
      ok: true,
      preview: true,
      kind,
      key: finalKey,
      formatted: markdown,
      v5,
      v5Status: v5.status,
      etag: computeEtag(finalRaw),
    };
  }

  let backupPath = null;
  if (exists && (payload.createBackup !== false || patch || previous.v5.isV5)) {
    const bak = backupBeforeWrite(paths.memoryRoot, filePath, kind);
    if (!bak.ok || bak.skipped) return { ok: false, error: `备份失败：${bak.error || "原卡已变更"}` };
    backupPath = bak.backupPath;
  }
  if (readTextSafe(filePath) !== (exists ? prevRaw : null)) {
    return { ok: false, conflict: true, error: "原卡已变更，请重新读取。" };
  }
  writeFileAtomic(filePath, finalRaw);
  const supersedeResults = supersedes.map((oldKey) => ({
    key: oldKey,
    ...markV5CardSuperseded({
      memBase: paths.memoryRoot, dirRel: path.relative(paths.memoryRoot, dir), kind,
      oldKey, newKey: finalKey, projectId: manifest.projectId, reason,
    }),
  }));

  return {
    ok: true,
    kind,
    key: finalKey,
    v5,
    v5Status: v5.status,
    supersedeResults,
    superseded: supersedeResults.filter((s) => s.ok).map((s) => s.key),
    ...(supersedeResults.some((s) => !s.ok) ? { partial: true, warning: "主卡已保存，部分旧卡回写失败，请检查 supersedeResults。" } : {}),
    absPath: filePath,
    etag: computeEtag(finalRaw),
    created: !exists,
    backupPath,
  };
}

/** 渲染目标树摘要（按父节点 parent 串联成树） */
export function renderGoalTree(projectRoot, { includeRetired = false } = {}) {
  const goals = listCards(projectRoot, "goals", { includeRetired })
    .filter((g) => includeRetired || v5StatusSpecOf(g.v5.status).inRegularMap);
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
    const status = node.v5.isV5 && node.v5.status !== "active"
      ? node.v5.statusLabel : node.fields["状态"] || node.fields["status"] || "进行中";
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
export function buildCardIndex(projectRoot, kind = "decisions", { modelScores = {}, writeCache = true, includeRetired = false } = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const cards = listCards(projectRoot, kind, { includeRetired })
    .filter((c) => includeRetired || v5StatusSpecOf(c.v5.status).weightMultiplier > 0);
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
    if (card.v5.isV5) total *= v5StatusSpecOf(card.v5.status).weightMultiplier;
    else if (card.isDeprecated) total *= 0.15;

    return {
      key: card.key,
      title: card.title,
      score: Number(total.toFixed(3)),
      stars: card.stars,
      v5Status: card.v5.status,
      statusLabel: card.v5.isV5 ? card.v5.statusLabel : card.isDeprecated ? "已作废" : "生效",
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
    ...ranked.map((r) => `| ${r.key} | ${r.score} | ${"★".repeat(r.stars) || "-"} | ${r.statusLabel.replace(/\|/g, "\\|")} | ${r.title.replace(/\|/g, "\\|")} | ${r.updatedAt} |`),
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
