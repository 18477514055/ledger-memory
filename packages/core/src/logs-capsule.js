/**
 * 五档活动日志（L0–L4，含 L0 审计/里程碑拆分与语义视图分页）、逐字胶囊精细限流持久化、
 * transcript.jsonl 真实 Token 水位探测与两段式 ledger_recall
 *
 * 活动日志五档（只追加、永不改写、永不直接注入上下文）：
 * - L0：拆分 L0-ledger-changes.md（台账/卡片/原则写入审计）与 L0-milestones.md（里程碑/胶囊事件）
 * - L1：回合小结（带秒级时间戳与会话编号；压缩/新会话时抽取最近 6 条构成「最近的工作」）
 * - L2：文件流向（读写/编辑文件路径，受 logBriefChars 截断）
 * - L3：工具调用流水（默认关闭，可开启，受 logBriefChars 截断）
 * - L4：逐字存档使用者的每一句话（受 userMsgMaxChars 限流）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureDir,
  formatLocalTime,
  formatTimeAgo,
  getArchiveSubdir,
  getPluginDataDir,
  readJsonSafe,
  writeJsonAtomic,
} from "./utils.js";
import { readManifest, resolveProjectPaths } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";

export const LOG_LEVELS = ["L0", "L1", "L2", "L3", "L4"];

/** 与原 DSH lib/defs.js 逐字一致的日志文件名与 128KB 拆片上限 */
export const LOG_LEVEL_FILES = {
  L0: "L0-milestones.md",
  L0_AUDIT: "L0-ledger-changes.md",
  L1: "L1-turns.md",
  L2: "L2-files.md",
  L3: "L3-tools.md",
  L4: "L4-user-messages.md",
};

/** ledger_log 五种语义视图映射（对齐原 DSH） */
export const LOG_VIEWS = {
  audit: { level: "L0", filePrefix: "L0-ledger-changes" },
  milestones: { level: "L0", filePrefix: "L0-milestones" },
  turns: { level: "L1", filePrefix: "L1-turns" },
  files: { level: "L2", filePrefix: "L2-files" },
  tools: { level: "L3", filePrefix: "L3-tools" },
  users: { level: "L4", filePrefix: "L4-user-messages" },
};

const LOG_HEADERS = {
  L0: "# L0 里程碑与胶囊事件 · _ledger-log\n",
  L0_AUDIT: "# L0 台账变更审计 · _ledger-log\n",
  L1: "# L1 回合摘要 · _ledger-log\n",
  L2: "# L2 文件流向 · _ledger-log\n",
  L3: "# L3 工具调用流水 · _ledger-log\n",
  L4: "# L4 使用者原话 · _ledger-log\n",
};

const LOG_SHARD_MAX_BYTES = 128 * 1024;
const LOG_SHARD_MAX_COUNT = 99;
const LOG_ENTRY_RE = /^-\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(?:\(([^)]*)\)\s*)?(.*)$/;

function shardFileName(base, n) {
  if (n <= 1) return base;
  const idx = base.lastIndexOf(".");
  const pad = String(n).padStart(3, "0");
  return idx === -1 ? `${base}-${pad}` : `${base.slice(0, idx)}-${pad}${base.slice(idx)}`;
}

function flattenOneLine(text, maxChars = 0) {
  const flat = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\\n").trim();
  if (maxChars > 0 && flat.length > maxChars) {
    return flat.slice(0, maxChars - 1) + "…";
  }
  return flat;
}

function resolveLogTargetFile(logDir, fileKey, now, weekMode = "month") {
  const period = getArchiveSubdir(now, weekMode);
  const periodDir = path.join(logDir, period);
  ensureDir(periodDir);
  const base = LOG_LEVEL_FILES[fileKey] || LOG_LEVEL_FILES.L0;
  for (let n = 1; n <= LOG_SHARD_MAX_COUNT; n++) {
    const abs = path.join(periodDir, shardFileName(base, n));
    let size = 0;
    try {
      size = fs.statSync(abs).size;
    } catch {
      size = 0;
    }
    if (size < LOG_SHARD_MAX_BYTES) return abs;
  }
  return path.join(periodDir, shardFileName(base, LOG_SHARD_MAX_COUNT));
}

function formatDshLogLine(level, timeStr, record = {}, settings = {}) {
  const shortSid = String(record.conversationId || "").replace(/^(antigravity|codex|pi|opencode|dsh):/, "").slice(0, 8);
  const platform = String(record.platform || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  const eventTag = (kind) => [kind, platform, shortSid].filter(Boolean).join(":");
  const briefMax = Number(settings?.logBriefChars) || 160;
  const userMax = Number(settings?.userMsgMaxChars) || 2000;

  if (level === "L1") {
    const parts = [flattenOneLine(record.summary || "")];
    if (Array.isArray(record.files) && record.files.length > 0) {
      parts.push(`改了：${record.files.map((f) => flattenOneLine(f)).join(" · ")}`);
    }
    if (record.nextStep) parts.push(`下一步：${flattenOneLine(record.nextStep)}`);
    const kindTag = shortSid ? `L1:${shortSid}` : "L1";
    return `- ${timeStr} (${kindTag}) ${parts.filter(Boolean).join(" ｜ ")}`;
  }
  if (level === "L4") {
    const tag = eventTag("user");
    return `- ${timeStr} (${tag}) ${flattenOneLine(record.userInput || record.text || "", userMax)}`;
  }
  if (level === "L2") {
    const op = record.op || "access";
    const tag = eventTag(op);
    return `- ${timeStr} (${tag}) ${flattenOneLine(`${record.file || ""} [${record.tool || ""}]`, briefMax)}`;
  }
  if (level === "L3") {
    const tag = eventTag("tool");
    const errPart = record.error ? ` [ERR: ${record.error}]` : "";
    return `- ${timeStr} (${tag}) ${flattenOneLine(`${record.tool || ""}${errPart}`, briefMax)}`;
  }
  // L0（里程碑或审计）
  const act = record.action || "L0";
  const tag = shortSid ? `${act}:${shortSid}` : act;
  const body = record.summary
    ? `${flattenOneLine(record.summary)}${record.revision ? ` (rev ${record.revision})` : ""}`
    : flattenOneLine(JSON.stringify(record));
  return `- ${timeStr} (${tag}) ${body}`;
}

function parseDshLogLine(level, rawLine, sourceFile = "") {
  const m = LOG_ENTRY_RE.exec(rawLine);
  if (!m) return null;
  const time = m[1];
  const kind = (m[2] || "").trim();
  const text = (m[3] || "").trim();
  const ts = Date.parse(time.replace(" ", "T")) || 0;
  const sidMatch = kind.match(/:([A-Za-z0-9_-]+)$/);
  const conversationId = sidMatch ? sidMatch[1] : undefined;
  const platform = kind.match(/:(antigravity|codex|pi|opencode|dsh):[^:]+$/)?.[1];

  let summary = text;
  let nextStep = "";
  if (level === "L1") {
    const nextMatch = text.match(/[｜|]\s*下一步[：:]\s*([^｜|]+)$/);
    if (nextMatch) {
      nextStep = nextMatch[1].trim();
      summary = text.slice(0, nextMatch.index).trim();
    }
  }
  const subKind = sourceFile.toLowerCase().includes("ledger-changes") ? "audit" : level === "L0" ? "milestone" : undefined;
  return { ts, time, level, subKind, kind, conversationId, platform, text, summary, nextStep, raw: rawLine };
}

/** 判定 L0 动作应归入 L0-ledger-changes.md（台账/卡片/原则写入审计）还是 L0-milestones.md */
function isAuditL0Action(record = {}) {
  if (record.audit === true) return true;
  const act = String(record.action || "").toLowerCase();
  return (
    act.startsWith("ledger_write") ||
    act.startsWith("ledger_archive") ||
    act.startsWith("ledger_handoff") ||
    act.startsWith("ledger_triage") ||
    act.startsWith("principles_") ||
    act.startsWith("card_")
  );
}

/**
 * 追加一条活动日志（严格对齐原 DSH _ledger-log/YYYY-MM/weekN/L*-*.md + 128KB 拆片）
 * L0 自动路由：台账/卡片/原则写入审计落 L0-ledger-changes.md，里程碑/胶囊落 L0-milestones.md
 */
export function appendActivityLog(projectRoot, level, record = {}) {
  try {
    if (!LOG_LEVELS.includes(level)) return { ok: false, skipped: "invalid_level" };
    const manifest = readManifest(projectRoot);
    if (!manifest) return { ok: false, skipped: "no_manifest" };
    const settings = resolveEffectiveSettings(manifest, null, record.platform);
    if (!settings.logLevels?.[level]) return { ok: true, skipped: "level_disabled" };

    const paths = resolveProjectPaths(projectRoot, manifest);
    ensureDir(paths.logDir);
    const now = new Date();
    const timeStr = formatLocalTime(now, true);
    const fileKey = level === "L0" && isAuditL0Action(record) ? "L0_AUDIT" : level;
    const filePath = resolveLogTargetFile(paths.logDir, fileKey, now, manifest.archiveWeekMode || "month");
    const line = formatDshLogLine(level, timeStr, record, settings);

    const needsHeader = !fs.existsSync(filePath) || fs.statSync(filePath).size === 0;
    const prefix = needsHeader ? (LOG_HEADERS[fileKey] || "") : "";
    fs.appendFileSync(filePath, `${prefix}${line}\n`, "utf8");

    const entry = {
      ts: now.getTime(),
      time: timeStr,
      level,
      subKind: fileKey === "L0_AUDIT" ? "audit" : undefined,
      ...record,
      line,
    };
    return { ok: true, filePath, entry };
  } catch (err) {
    // 日志采集全程吞错，绝不中断主流程
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 显式写入台账变更审计日志（L0-ledger-changes.md） */
export function appendAuditLog(projectRoot, record = {}) {
  return appendActivityLog(projectRoot, "L0", { ...record, audit: true });
}

function collectLogFilesRecursive(dir, targetLevels, filePrefixFilter = null) {
  const out = [];
  function walk(d) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "capsules") continue;
        walk(full);
      } else if (ent.isFile()) {
        const m = /^(L[0-4])-.*\.(md|jsonl)$/i.exec(ent.name);
        if (m && targetLevels.includes(m[1].toUpperCase())) {
          if (filePrefixFilter && !ent.name.toLowerCase().startsWith(filePrefixFilter.toLowerCase())) {
            continue;
          }
          out.push({ abs: full, name: ent.name, level: m[1].toUpperCase(), ext: m[2].toLowerCase() });
        }
      }
    }
  }
  walk(dir);
  // 路径字典序倒序 = 最新年月/周/分片在前
  out.sort((a, b) => b.abs.localeCompare(a.abs));
  return out;
}

/**
 * 查询活动日志（双向兼容 DSH 原生 YYYY-MM/weekN/L*-*.md 与旧版 .jsonl）
 * 支持 level ("all"|"L0".."L4")、语义视图 view ("audit"|"milestones"|"turns"|"files"|"tools"|"users")、
 * 游标分页 cursor（数字偏移）与默认条数 logDefaultLimit
 */
export function queryActivityLogs(
  projectRoot,
  { level = "all", view = null, limit = null, cursor = 0, query = "", conversationId = null } = {}
) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, items: [], error: "项目尚未初始化台账。" };
  const paths = resolveProjectPaths(projectRoot, manifest);
  const settings = resolveEffectiveSettings(manifest);
  if (!fs.existsSync(paths.logDir)) {
    return { ok: true, count: 0, totalMatched: 0, items: [], nextCursor: null, hasMore: false };
  }

  let targetLevels = level === "all" ? LOG_LEVELS : [String(level).toUpperCase()];
  let filePrefixFilter = null;
  if (view && LOG_VIEWS[view]) {
    targetLevels = [LOG_VIEWS[view].level];
    filePrefixFilter = LOG_VIEWS[view].filePrefix;
  }

  const files = collectLogFilesRecursive(paths.logDir, targetLevels, filePrefixFilter);
  const items = [];
  const q = String(query || "").trim().toLowerCase();
  const platform = String(conversationId || "").match(/^(antigravity|codex|pi|opencode|dsh):/)?.[1];
  const shortCid = conversationId ? String(conversationId).slice(platform ? platform.length + 1 : 0).slice(0, 8) : null;
  const defaultLimit = Number(settings.logDefaultLimit) || 30;
  const pageSize = Math.max(1, Math.min(200, Number(limit) || defaultLimit));
  const offset = Math.max(0, Number(cursor) || 0);
  const scanCap = Math.min(4000, offset + pageSize * 3 + 200);

  for (const file of files) {
    const lines = fs.readFileSync(file.abs, "utf8").split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      let obj = null;
      if (file.ext === "jsonl") {
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
      } else {
        if (!line.startsWith("- ")) continue;
        obj = parseDshLogLine(file.level, line, file.name);
      }
      if (!obj) continue;
      if (platform && obj.platform && platform !== obj.platform) continue;
      if (conversationId && obj.conversationId) {
        if (obj.conversationId !== conversationId && obj.conversationId !== shortCid) continue;
      }
      if (q && !JSON.stringify(obj).toLowerCase().includes(q)) continue;
      items.push(obj);
      if (items.length >= scanCap) break;
    }
    if (items.length >= scanCap) break;
  }

  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const sliced = items.slice(offset, offset + pageSize);
  const hasMore = offset + sliced.length < items.length;
  const nextCursor = hasMore ? offset + sliced.length : null;

  return {
    ok: true,
    view: view || null,
    level: view ? LOG_VIEWS[view]?.level : level,
    count: sliced.length,
    totalMatched: items.length,
    cursor: offset,
    nextCursor,
    hasMore,
    items: sliced,
  };
}

/**
 * 写入 L1 回合小结（ledger_log_write）
 */
export function writeTurnSummaryL1(projectRoot, { summary, nextStep = "", conversationId = "unknown", files = [] }) {
  return appendActivityLog(projectRoot, "L1", {
    conversationId,
    summary: String(summary || "").trim(),
    nextStep: String(nextStep || "").trim(),
    files: Array.isArray(files) ? files : [],
  });
}

/**
 * 渲染压缩/新会话后的「最近的工作」（复用 L1 回合小结，倒序、带真实时刻与距今多久，有界）
 */
export function renderRecentWorkSection(projectRoot, maxItems = 6) {
  const res = queryActivityLogs(projectRoot, { level: "L1", limit: maxItems });
  if (!res.ok || res.items.length === 0) return "";

  const now = Date.now();
  const lines = [
    "### 最近的工作（已经做过了，不要重做）",
    "> 取自 L1 回合小结（倒序，最近在最上）；如需更早记录请调用 `ledger_log({view:\"turns\"})`。",
  ];
  for (const item of res.items.slice(0, maxItems)) {
    const ago = item.ts ? formatTimeAgo(item.ts, now) : "";
    const nextPart = item.nextStep ? ` → 下一步：${item.nextStep}` : "";
    lines.push(`- **${item.time || ""}（${ago}）**：${item.summary || ""}${nextPart}`);
  }
  return lines.join("\n");
}

/** 查询最新一条 L1 回合小结的时间戳（毫秒，无则返回 0） */
export function getLatestActivityTimestampMs(projectRoot) {
  try {
    const res = queryActivityLogs(projectRoot, { level: "L1", limit: 1 });
    return res?.ok && res.items?.[0]?.ts ? Number(res.items[0].ts) || 0 : 0;
  } catch {
    return 0;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 逐字胶囊（独立于活动日志，无条件持久化至 PLUGIN_DATA/capsules/，按 capsuleStoreSessions 轮转）
// ═══════════════════════════════════════════════════════════════════════════

function capsuleDir() {
  const dir = path.join(getPluginDataDir(), "capsules");
  ensureDir(dir);
  return dir;
}

function capsuleFilePath(conversationId) {
  const safeId = String(conversationId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(capsuleDir(), `${safeId}.json`);
}

function pruneCapsuleStoreSessions(maxSessions = 40) {
  const limit = Math.max(1, Number(maxSessions) || 40);
  try {
    const dir = capsuleDir();
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => {
        const abs = path.join(dir, e.name);
        return { abs, mtimeMs: fs.statSync(abs).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length > limit) {
      for (const stale of files.slice(limit)) {
        try {
          fs.unlinkSync(stale.abs);
        } catch {
          // 忽略删除失败
        }
      }
    }
  } catch {
    // 忽略目录清理异常
  }
}

export function loadCapsule(conversationId) {
  return readJsonSafe(capsuleFilePath(conversationId), {
    conversationId,
    userQuotes: [],
    errors: [],
    changedFiles: [],
    transcriptPath: null,
    lastSeq: 0,
    updatedAt: null,
  });
}

/** 向逐字胶囊追加素材（受 capsuleUserMsgChars / capsuleErrorChars / capsuleArtifactMax / capsuleStoreSessions 精细约束） */
export function recordCapsuleMatter(
  conversationId,
  { userQuote, errorText, changedFile, transcriptPath, seq } = {},
  settings = null
) {
  if (!conversationId) return null;
  const cap = loadCapsule(conversationId);
  const now = formatLocalTime(new Date(), true);
  const maxUserChars = Number(settings?.capsuleUserMsgChars) || 1200;
  const maxErrChars = Number(settings?.capsuleErrorChars) || 1200;
  const maxArtifacts = Math.max(20, Number(settings?.capsuleArtifactMax) || 100);
  const maxQuotesStore = Math.max(60, (Number(settings?.capsuleUserMsgMax) || 12) * 3);
  const maxErrorsStore = Math.max(40, (Number(settings?.capsuleErrorMax) || 8) * 3);

  if (transcriptPath) cap.transcriptPath = transcriptPath;
  if (Number.isFinite(seq) && seq > (cap.lastSeq || 0)) cap.lastSeq = seq;

  if (userQuote && String(userQuote).trim()) {
    const text = String(userQuote).trim();
    const last = cap.userQuotes[cap.userQuotes.length - 1];
    if (!last || last.text !== text.slice(0, maxUserChars)) {
      cap.userQuotes.push({ time: now, seq: seq ?? cap.lastSeq, text: text.slice(0, maxUserChars) });
      if (cap.userQuotes.length > maxQuotesStore) cap.userQuotes = cap.userQuotes.slice(-maxQuotesStore);
    }
  }

  if (errorText && String(errorText).trim()) {
    const text = String(errorText).trim();
    cap.errors.push({ time: now, seq: seq ?? cap.lastSeq, text: text.slice(0, maxErrChars) });
    if (cap.errors.length > maxErrorsStore) cap.errors = cap.errors.slice(-maxErrorsStore);
  }

  if (changedFile && String(changedFile).trim()) {
    const fp = String(changedFile).trim();
    if (!cap.changedFiles.includes(fp)) {
      cap.changedFiles.push(fp);
      if (cap.changedFiles.length > maxArtifacts) cap.changedFiles = cap.changedFiles.slice(-maxArtifacts);
    }
  }

  cap.updatedAt = now;
  writeJsonAtomic(capsuleFilePath(conversationId), cap);
  if (settings?.capsuleStoreSessions) {
    pruneCapsuleStoreSessions(settings.capsuleStoreSessions);
  }
  return cap;
}

/** 渲染高保真逐字胶囊文本（带真实时间与距今多久 + 跨天保留 + 旧报错状态警示 + 完整消费 capsule* 限流配置） */
export function renderCapsuleText(conversationId, settings, { nowMs = Date.now(), cycleCutoffMs = 0 } = {}) {
  const cap = loadCapsule(conversationId);
  const maxQuotes = Number(settings?.capsuleUserMsgMax ?? settings?.capsuleMaxUserQuotes) || 12;
  const maxUserChars = Number(settings?.capsuleUserMsgChars) || 600;
  const maxErrors = Number(settings?.capsuleErrorMax ?? settings?.capsuleMaxErrors) || 8;
  const maxErrChars = Number(settings?.capsuleErrorChars) || 600;
  const maxArtifacts = Number(settings?.capsuleArtifactMax) || 20;
  const maxChars = Number(settings?.capsuleMaxChars) || 12000;

  const parseTs = (t) => {
    const ms = Date.parse(String(t || "").replace(" ", "T"));
    return Number.isFinite(ms) ? ms : 0;
  };

  const lines = ["### 高保真逐字胶囊（压缩/接力保底指针 · 全带真实时间戳）"];
  if (cap.transcriptPath) {
    lines.push(`- 原始轨迹重读入口：\`ledger_recall\`（已记录至 seq ${cap.lastSeq || 0}；全量原话见 L4 与本会话磁盘胶囊原件）`);
  }
  if (cap.changedFiles.length > 0) {
    lines.push(`- 本会话变更文件（${cap.changedFiles.length}）：${cap.changedFiles.slice(-maxArtifacts).join(" · ")}`);
  }

  const quotes = cap.userQuotes.slice(-maxQuotes);
  if (quotes.length > 0) {
    lines.push("- **用户原话摘录**（保留跨天上下文；时间越近权重越高，历史话语不覆盖当前指令）：");
    // 倒序展示：最新原话优先排前，保证截断时先保近期
    for (const q of [...quotes].reverse()) {
      const txt = String(q.text || "").replace(/\r?\n/g, " ");
      const clipped = txt.length > maxUserChars ? txt.slice(0, maxUserChars - 1) + "…" : txt;
      const qTs = parseTs(q.time);
      const age = qTs ? formatTimeAgo(qTs, nowMs) : "";
      const isOlder = cycleCutoffMs > 0 && qTs > 0 && qTs < cycleCutoffMs;
      const prefix = isOlder ? "🕰️ 较早" : "🔥 近期";
      lines.push(`  - [${prefix} · ${q.time}${age ? `（${age}）` : ""} #${q.seq}] ${clipped}`);
    }
  }

  const errs = cap.errors.slice(-maxErrors);
  if (errs.length > 0) {
    lines.push("- **报错原文摘录**（带时间戳；较早报错请先核实是否已修通，勿误当现行阻塞）：");
    for (const e of [...errs].reverse()) {
      const txt = String(e.text || "").replace(/\r?\n/g, " ");
      const clipped = txt.length > maxErrChars ? txt.slice(0, maxErrChars - 1) + "…" : txt;
      const eTs = parseTs(e.time);
      const age = eTs ? formatTimeAgo(eTs, nowMs) : "";
      const isOldErr = cycleCutoffMs > 0 && eTs > 0 && eTs < cycleCutoffMs;
      const errTag = isOldErr ? "⚠️ 上周期较早报错 · 请先核实" : "本周期报错";
      lines.push(`  - [${errTag} · ${e.time}${age ? `（${age}）` : ""} #${e.seq}] ${clipped}`);
    }
  }

  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars - 36) + "\n…（已按预算截断；完整原件在 L4/胶囊文件）";
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// transcript.jsonl 水位估算与两段式 ledger_recall
// ═══════════════════════════════════════════════════════════════════════════

/** 判断一次 CHECKPOINT 是否由用户手动 /compact 触发（倒序回溯至前一个 CHECKPOINT/PLANNER_RESPONSE 即止） */
function isPrecededByManualCompact(parsedEvents, idx) {
  const start = Math.max(0, idx - 5);
  for (let j = idx - 1; j >= start; j--) {
    const ev = parsedEvents[j];
    if (!ev) continue;
    const src = String(ev.source || "").toUpperCase();
    const t = String(ev.type || "").toUpperCase();
    if (t === "CHECKPOINT" || t === "PLANNER_RESPONSE") return false;
    if (src === "USER_EXPLICIT" || t === "USER_INPUT") {
      const body = String(ev.content || "");
      const m = body.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const userLine = (m ? m[1] : body).trim();
      return /^\/compact\b/i.test(userLine);
    }
  }
  return false;
}

/** 只解析当前会话。传入会话/路径失效时严禁借用另一会话的最近轨迹。 */
export function resolveTranscriptPath(conversationId = null, explicitPath = null) {
  if (explicitPath) return fs.existsSync(explicitPath) ? explicitPath : null;

  if (conversationId) {
    const cap = loadCapsule(conversationId);
    if (cap?.transcriptPath && fs.existsSync(cap.transcriptPath)) {
      return cap.transcriptPath;
    }
    const rawId = String(conversationId).replace(/^antigravity:/, "");
    if (!/^[a-z0-9_-]+$/i.test(rawId) || process.env.LEDGER_MEMORY_ISOLATE_LEGACY === "1") return null;
    const candidate = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "brain",
      rawId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

/**
 * 自动探测本机当前 Antigravity 版本的实际自动压缩上限：
 * 1. 优先只读匹配 ~/.gemini/agy-patches/ 中与当前 language_server.exe 字节大小吻合的补丁清单；
 * 2. 其次扫描当前版本 language_server.exe 更新后产生的自动 CHECKPOINT（严格排除用户手动 /compact，防低水位手动压缩误污染上限）；
 * 3. 未触发过自动压缩时，退回 1M 模型窗口与实测最高未压缩值之大者。
 */
export function detectActualCompactionLimit({ modelWindowTokens = 1000000 } = {}) {
  if (process.env.LEDGER_MEMORY_ISOLATE_LEGACY === "1") {
    return { limitTokens: modelWindowTokens, source: "model-window-default", maxObservedTokens: 0 };
  }
  const brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain");
  let binaryMtime = 0;
  let binarySize = 0;
  try {
    const lsPath = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
      "Programs",
      "antigravity",
      "resources",
      "bin",
      "language_server.exe"
    );
    if (fs.existsSync(lsPath)) {
      const st = fs.statSync(lsPath);
      binaryMtime = st.mtimeMs;
      binarySize = st.size;
    }
  } catch {
    // 忽略读取失败
  }

  let patchManifestLimit = 0;
  try {
    const patchesDir = path.join(os.homedir(), ".gemini", "agy-patches");
    if (binarySize > 0 && fs.existsSync(patchesDir)) {
      const files = fs
        .readdirSync(patchesDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".json") && e.name.toLowerCase().includes("language_server"))
        .map((e) => {
          const full = path.join(patchesDir, e.name);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (const f of files) {
        const m = readJsonSafe(f.full, null);
        const lim = Number(m?.context_limit);
        const pSize = Number(m?.patched_size);
        if (Number.isFinite(lim) && lim > 0 && pSize === binarySize) {
          patchManifestLimit = lim;
          break;
        }
      }
    }
  } catch {
    // 忽略补丁清单读取异常
  }

  let observedAutoCheckpointLimit = 0;
  let maxObservedTokens = 0;

  if (fs.existsSync(brainDir)) {
    try {
      for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const p = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(p)) continue;
        const stat = fs.statSync(p);
        if (binaryMtime > 0 && stat.mtimeMs < binaryMtime) continue;

        const parsed = [];
        for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
          if (!line) continue;
          try {
            parsed.push(JSON.parse(line));
          } catch {
            // 跳过损坏行
          }
        }

        let lastCtx = 0;
        for (let i = 0; i < parsed.length; i++) {
          const obj = parsed[i];
          const inTok = Number(obj.input_tokens) || 0;
          const cacheTok = Number(obj.cache_read_tokens) || 0;
          const typeStr = String(obj.type || "").toLowerCase();
          const isCp =
            typeStr.includes("compact") ||
            typeStr === "checkpoint" ||
            (obj.source === "SYSTEM" && String(obj.content || "").includes("Conversation compacted"));

          if (!isCp && (inTok > 0 || cacheTok > 0)) {
            lastCtx = inTok + cacheTok;
            if (lastCtx > maxObservedTokens) maxObservedTokens = lastCtx;
          }
          if (isCp) {
            const isManual = isPrecededByManualCompact(parsed, i);
            const isBrowserSubagentCp = String(obj.content || "").startsWith("# Browser Session Checkpoint");
            const cpTok = inTok + cacheTok || lastCtx;
            if (!isManual && !isBrowserSubagentCp && cpTok > 0) {
              observedAutoCheckpointLimit = Math.max(observedAutoCheckpointLimit, cpTok);
            }
          }
        }
      }
    } catch {
      // 忽略目录扫描异常
    }
  }

  if (patchManifestLimit > 0) {
    return {
      limitTokens: patchManifestLimit,
      source: "patch-manifest",
      maxObservedTokens,
    };
  }
  if (observedAutoCheckpointLimit > 0) {
    return {
      limitTokens: observedAutoCheckpointLimit,
      source: "measured-checkpoint",
      maxObservedTokens,
    };
  }
  return {
    limitTokens: Math.max(modelWindowTokens, maxObservedTokens),
    source: maxObservedTokens > 0 ? "model-window-unclamped" : "model-window-default",
    maxObservedTokens,
  };
}

/** 读取并统计 Antigravity transcript.jsonl 的真实 Token 水位（精准区分自动压缩与手动 /compact） */
export function estimateTranscriptPressure(
  transcriptPath,
  estimatedContextChars = 400000,
  { compactionLimitTokens = null, modelWindowTokens = 1000000 } = {}
) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { available: false, totalChars: 0, stepCount: 0, ratio: 0 };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // 忽略单行解析失败
      }
    }

    let compactDetected = false;
    let compactCount = 0;
    let manualCompactCount = 0;
    let autoCompactCount = 0;
    let lastCompactKind = null;
    let lastCompactStepIndex = null;
    let lastStepIdx = 0;
    let lastModel = null;
    let lastInputTokens = 0;
    let lastCacheReadTokens = 0;
    let lastOutputTokens = 0;
    let lastTurnStepIndex = null;
    let cumulativeInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let hasOutputUsage = false;
    let cumulativeCacheReadTokens = 0;
    let hasTokenMetrics = false;

    for (let i = 0; i < parsed.length; i++) {
      const obj = parsed[i];
      if (!obj || typeof obj !== "object") continue;
      lastStepIdx = Math.max(lastStepIdx, Number.isFinite(obj.step_index) ? obj.step_index : i);
      const typeStr = String(obj.type || "").toLowerCase();
      const isCp = !String(obj.content || "").startsWith("# Browser Session Checkpoint") && (
        /^(?:compact|compacted|compaction|checkpoint|context_compacted)$/.test(typeStr) ||
        (obj.source === "SYSTEM" && String(obj.content || "").includes("Conversation compacted")));
      if (isCp) {
        compactDetected = true;
        compactCount += 1;
        const isManual = isPrecededByManualCompact(parsed, i);
        if (isManual) {
          manualCompactCount += 1;
          lastCompactKind = "manual";
        } else {
          autoCompactCount += 1;
          lastCompactKind = "auto";
        }
        lastCompactStepIndex = Number.isFinite(obj.step_index) ? obj.step_index : lastStepIdx;
      }

      const inTok = Number(obj.input_tokens);
      const cacheTok = Number(obj.cache_read_tokens);
      // AGY 顶层单步值；不把输入、缓存、缺失字段或可强制转换的字符串当作净产出。
      const outTok = Number.isSafeInteger(obj.output_tokens) && obj.output_tokens >= 0 ? obj.output_tokens : NaN;
      if (Number.isFinite(outTok)) hasOutputUsage = true;
      if (Number.isFinite(inTok) || Number.isFinite(cacheTok) || Number.isFinite(outTok)) {
        hasTokenMetrics = true;
        const validIn = Number.isFinite(inTok) ? inTok : 0;
        const validCache = Number.isFinite(cacheTok) ? cacheTok : 0;
        const validOut = Number.isFinite(outTok) ? outTok : 0;
        cumulativeInputTokens += validIn;
        cumulativeOutputTokens += validOut;
        cumulativeCacheReadTokens += validCache;
        if (!isCp && (validIn > 0 || validCache > 0)) {
          lastInputTokens = validIn;
          lastCacheReadTokens = validCache;
          lastOutputTokens = validOut;
          lastTurnStepIndex = Number.isFinite(obj.step_index) ? obj.step_index : lastStepIdx;
          if (obj.model) lastModel = String(obj.model);
        }
      }
    }

    const totalChars = stat.size;
    const activeContextTokens = lastCacheReadTokens + lastInputTokens;
    const nextTurnEstimatedTokens = activeContextTokens + lastOutputTokens;

    if (hasTokenMetrics && activeContextTokens > 0) {
      const win = Math.max(50000, Number(modelWindowTokens) || 1000000);
      const detected =
        Number.isFinite(Number(compactionLimitTokens)) && Number(compactionLimitTokens) > 0
          ? { limitTokens: Number(compactionLimitTokens), source: "configured", maxObservedTokens: activeContextTokens }
          : detectActualCompactionLimit({ modelWindowTokens: win });
      const limit = Math.max(activeContextTokens, Math.max(50000, detected.limitTokens));
      const ratio = Math.min(1, activeContextTokens / limit);
      const cacheHitRate = Number((lastCacheReadTokens / activeContextTokens).toFixed(4));
      return {
        available: true,
        mode: "tokens",
        transcriptPath,
        model: lastModel,
        totalChars,
        stepCount: lines.length,
        lastStepIdx,
        lastTurnStepIndex,
        activeContextTokens,
        nextTurnEstimatedTokens,
        inputTokens: lastInputTokens,
        cacheReadTokens: lastCacheReadTokens,
        outputTokens: lastOutputTokens,
        cacheHitRate,
        cacheHitPercent: Math.round(cacheHitRate * 100),
        compactionLimitTokens: limit,
        compactionLimitSource: detected.source,
        maxObservedTokens: detected.maxObservedTokens || activeContextTokens,
        remainingToCompactionTokens: Math.max(0, limit - activeContextTokens),
        modelWindowTokens: win,
        modelWindowPercent: Number(((activeContextTokens / win) * 100).toFixed(1)),
        cumulativeInputTokens,
        cumulativeOutputTokens: hasOutputUsage ? cumulativeOutputTokens : null,
        cumulativeCacheReadTokens,
        ratio: Number(ratio.toFixed(4)),
        percent: Math.round(ratio * 100),
        compactDetected,
        compactCount,
        manualCompactCount,
        autoCompactCount,
        lastCompactKind,
        lastCompactStepIndex,
      };
    }

    const ratio = Math.min(1, totalChars / Math.max(50000, estimatedContextChars));
    return {
      available: true,
      mode: "chars",
      cumulativeOutputTokens: hasOutputUsage ? cumulativeOutputTokens : null,
      transcriptPath,
      model: lastModel,
      totalChars,
      stepCount: lines.length,
      lastStepIdx,
      ratio: Number(ratio.toFixed(4)),
      percent: Math.round(ratio * 100),
      compactDetected,
      compactCount,
      manualCompactCount,
      autoCompactCount,
      lastCompactKind,
      lastCompactStepIndex,
    };
  } catch {
    return { available: false, totalChars: 0, stepCount: 0, ratio: 0 };
  }
}

/**
 * ledger_recall：两段式读回被压缩掉的历史逐字原文
 */
export function recallTranscript(conversationId, {
  transcriptPath = null,
  mode = "range",
  seqs = [],
  fromSeq = 0,
  toSeq = Infinity,
  maxChars = 24000,
} = {}) {
  const cap = loadCapsule(conversationId);
  const targetPath = transcriptPath || cap.transcriptPath;
  if (!targetPath || !fs.existsSync(targetPath)) {
    return {
      ok: false,
      error: "未找到当前会话的 transcript.jsonl 轨迹文件，无法执行逐字回查。",
      capsuleFallback: cap,
    };
  }

  const lines = fs.readFileSync(targetPath, "utf8").split(/\r?\n/).filter(Boolean);
  const events = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      const seq = Number.isFinite(obj.step_index) ? obj.step_index : i;
      events.push({ seq, ...obj });
    } catch {
      // 跳过
    }
  }

  if (mode === "index") {
    const index = events
      .filter((e) => e.seq >= fromSeq && e.seq <= toSeq)
      .map((e) => {
        const text = String(e.content || "");
        return {
          seq: e.seq,
          type: e.type || e.source || "step",
          time: e.created_at || "",
          chars: text.length + String(e.thinking || "").length,
          summary: text.replace(/\r?\n/g, " ").slice(0, 120),
        };
      });
    return { ok: true, mode: "index", totalEvents: events.length, items: index };
  }

  const selected = mode === "events" && Array.isArray(seqs) && seqs.length > 0
    ? events.filter((e) => seqs.includes(e.seq))
    : events.filter((e) => e.seq >= fromSeq && e.seq <= toSeq);

  const out = [];
  let usedChars = 0;
  let truncated = false;

  for (const e of selected) {
    const block = {
      seq: e.seq,
      type: e.type || e.source || "step",
      time: e.created_at || "",
      content: e.content || "",
      thinking: e.thinking || undefined,
      toolCalls: e.tool_calls || undefined,
    };
    const size = JSON.stringify(block).length;
    if (usedChars + size > maxChars && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(block);
    usedChars += size;
  }

  return {
    ok: true,
    mode,
    returnedCount: out.length,
    totalMatched: selected.length,
    truncated,
    events: out,
  };
}
