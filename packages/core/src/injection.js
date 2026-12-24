/**
 * 上下文注入引擎（SessionStart / PreInvocation / Stop 共享状态与渲染）
 *
 * V5 共有注入能力：
 * 1. 开局即推：活跃台账 + 记忆面地图 + 六维文件锚定地图（fileAnchor） + 目标树 + 交接单 + 最近的工作 + 被压段路标 + G6 能力引导
 * 2. 防 Prompt 缓存破坏：PreInvocation 常态零注入；仅在台账变更 / 有回执 / 有欠账 / 达水位档位 / 检测到压缩时增量注入
 * 3. G2 完整 0–100 区块绝对分数模型（weightMustInject / weightPrincipleScore / weightDoneCap / blockHistoryMax / maxReadChars）
 *    开启 blockInjection 后输出达标正文 + 带分数与原因的折叠 TOC 目录
 * 4. 配置警戒线保险预固化 + 压后自适应窗口预算高保真重注 + D208 设置快照
 */
import path from "node:path";
import {
  fnv1a,
  formatLocalTime,
  formatTimeAgo,
  getPluginDataDir,
  readJsonSafe,
  shaHex,
  withFileLock,
  writeJsonAtomic,
} from "./utils.js";
import { isFingerprintLine, stripFingerprints } from "./fingerprint.js";
import {
  discoverSubprojects,
  getProjectStatus,
  readManifest,
  resolveProjectRoot,
} from "./project.js";
import { getSettingsBroadcast, normalizePressureTiers, resolveEffectiveSettings } from "./settings.js";
import {
  getLatestHandoff,
  getTriageKeepDetailed,
  readCoreDocument,
} from "./ledger.js";
import { renderGoalTree } from "./cards.js";
import { listExtensions } from "./extensions.js";
import {
  estimateTranscriptPressure,
  getLatestActivityTimestampMs,
  loadCapsule,
  renderCapsuleText,
  renderRecentWorkSection,
} from "./logs-capsule.js";
import {
  evaluateCompactionGate,
  loadCycleState,
  markCycleEvent,
  renderShadowedIndex,
  runHighFidelityCompaction,
} from "./compactor.js";
import { renderSurfaceMap } from "./file-anchor.js";
import { renderUnenabledCapabilitiesAndUpgrade } from "./capabilities.js";
import { v5Context } from "./v5-bridge.js";
import { readV5HotSessions, renderV5StateInjectionBlock } from "./v5-state.js";
import { renderV5MemoryMap2, runV5DynamicRecall } from "./v5-recall.js";
import { extractV5ActiveBlocks, recordV5WorkOutput, touchV5BlockUsage, v5TaskRelevanceOf } from "./v5-cooling.js";
import {
  TAIL_BUDGET_RATIO,
  detectStaleLedgerBanners,
  extractCycleTailFocus,
  renderPostCompactionFourQuestions,
  renderTailFocusSection,
} from "./tail-focus.js";
import {
  renderOpeningMapNoteForProject,
  renderPostCompactMapNoteForProject,
} from "./memory-map.js";

function sessionStatePath(conversationId) {
  const safeId = String(conversationId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(getPluginDataDir(), `session-state-${safeId}.json`);
}

function blockHistoryPath(projectRoot) {
  const safe = fnv1a(String(projectRoot || "default"));
  return path.join(getPluginDataDir(), `block-history-${safe}.json`);
}

export function loadSessionState(conversationId) {
  return readJsonSafe(sessionStatePath(conversationId), {
    conversationId,
    lastInjectedHash: null,
    lastRevision: null,
    lastBroadcastSeq: 0,
    firedPressureTiers: [],
    lastCompactDetected: false,
    lastCompactCount: 0,
    lastObservedTokens: 0,
    touchedFilesThisTurn: [],
    ledgerWrittenAt: 0,
    triageDoneAt: 0,
    fileModifiedAt: 0,
    pendingReceipts: [],
    turnOwed: false,
    lastUserTurnSig: null,
    queriedMemoryThisTurn: false,
    epilogueSentThisTurn: false,
  });
}

export function saveSessionState(conversationId, state) {
  writeJsonAtomic(sessionStatePath(conversationId), state);
}

/** 标记本回合已调用记忆查询工具（供 G1 epilogue.js 静默判定） */
export function markMemoryQueried(conversationId) {
  if (!conversationId) return;
  const st = loadSessionState(conversationId);
  if (!st.queriedMemoryThisTurn) {
    st.queriedMemoryThisTurn = true;
    saveSessionState(conversationId, st);
  }
}

/** 记录本回合文件改动（供 PostToolUse 调用） */
export function markFileModified(conversationId, filePath) {
  if (!conversationId) return;
  const st = loadSessionState(conversationId);
  st.fileModifiedAt = Date.now();
  st.owedReminderAt = null;
  if (filePath && !st.touchedFilesThisTurn.includes(filePath)) {
    st.touchedFilesThisTurn.push(filePath);
    if (st.touchedFilesThisTurn.length > 50) st.touchedFilesThisTurn = st.touchedFilesThisTurn.slice(-50);
  }
  st.turnOwed = true;
  st.needsLedgerWrite = true;
  st.needsTriage = true;
  saveSessionState(conversationId, st);
  markCycleEvent(conversationId, "modify", st.fileModifiedAt);
}

/** 记录本回合已完成台账落盘或分流（并登记回执与周期状态） */
export function markLedgerProgress(conversationId, { kind = "write", receipt = null } = {}) {
  if (!conversationId) return;
  const st = loadSessionState(conversationId);
  const now = Date.now();
  if (kind === "write") {
    st.ledgerWrittenAt = now;
    st.needsLedgerWrite = false;
  }
  if (kind === "write" || kind === "log") {
    // L1 仅满足压缩周期的 flush，不能替代活动台账的收尾义务。
    markCycleEvent(conversationId, "flush", now);
  }
  if (kind === "triage") {
    st.triageDoneAt = now;
    st.needsTriage = false;
    markCycleEvent(conversationId, "triage", now);
  }
  if (kind === "write" || kind === "triage") {
    // 旧状态没有分项标志，沿用“写后清账”。新修改同时作废之前的写入与分流。
    st.turnOwed = Boolean((st.needsLedgerWrite ?? st.ledgerWrittenAt < st.fileModifiedAt) || st.needsTriage);
    st.owedReminderAt = null;
  }
  if (receipt) {
    st.pendingReceipts.push(`${formatLocalTime(now, true)} ${receipt}`);
    if (st.pendingReceipts.length > 10) st.pendingReceipts = st.pendingReceipts.slice(-10);
  }
  saveSessionState(conversationId, st);
}

/**
 * 将活跃台账按 Markdown 二级标题切分为区块（自动跳过指纹行，与 DSH 区块轴一致）
 */
export function splitMarkdownBlocks(rawText) {
  const clean = stripFingerprints(rawText || "");
  const lines = clean.split(/\r?\n/).filter((l) => !isFingerprintLine(l));
  const blocks = [];
  let current = { heading: "头部总纲", lines: [] };

  for (const line of lines) {
    const m = line.match(/^##\s+(.+)$/);
    if (m) {
      if (current.lines.length > 0) blocks.push({ ...current, text: current.lines.join("\n").trim() });
      current = { heading: m[1].trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length > 0) {
    blocks.push({ ...current, text: current.lines.join("\n").trim() });
  }
  return blocks;
}

/** 更新区块变更热区历史（受 blockHistoryMax 约束） */
function updateAndLoadBlockHistory(projectRoot, blocks, maxHistory = 30) {
  if (!projectRoot) return {};
  const p = blockHistoryPath(projectRoot);
  const hist = readJsonSafe(p, {});
  const now = Date.now();
  let changed = false;

  for (const b of blocks) {
    const hash = fnv1a(b.text);
    const prev = hist[b.heading];
    if (!prev || prev.hash !== hash) {
      hist[b.heading] = { hash, updatedAt: now, hits: (prev?.hits || 0) + 1 };
      changed = true;
    }
  }

  const keys = Object.keys(hist);
  const limit = Math.max(5, Number(maxHistory) || 30);
  if (keys.length > limit) {
    const sorted = keys.sort((a, b) => (hist[b]?.updatedAt || 0) - (hist[a]?.updatedAt || 0)).slice(0, limit);
    const trimmed = {};
    for (const k of sorted) trimmed[k] = hist[k];
    writeJsonAtomic(p, trimmed);
    return trimmed;
  }
  if (changed) writeJsonAtomic(p, hist);
  return hist;
}

/**
 * G2：对单个活跃台账区块执行 0–100 绝对分数模型打分
 * - 原则/底线/铁律/总纲/红线：保底 weightPrincipleScore（默认 85）
 * - 进行中/下一步/阻塞/未完成/待办：加分
 * - 当前聚焦文件命中（fileAnchor 开启）：加分
 * - 近期热改区块（blockHistory）：加分
 * - 已完成/已处理/已过期/变更登记历史区：封顶 weightDoneCap（默认 25）
 */
export function scoreLedgerBlock(block, idx, { anchorNames = [], blockHistory = {}, settings = {} } = {}) {
  const principleFloor = Number(settings.weightPrincipleScore ?? 85);
  const doneCap = Number(settings.weightDoneCap ?? 25);
  const heading = String(block.heading || "");
  const text = String(block.text || "");
  const reasons = [];

  let score = idx === 0 ? 75 : 45;
  if (idx === 0) reasons.push("头部总纲");

  const isPrinciple = /(?:总纲|原则|底线|红线|铁律|约束|规范|严禁|禁止)/.test(heading) ||
    /(?:严禁|铁律|红线|根本原则)/.test(text.slice(0, 300));
  const isActiveWork = /(?:当前|进展|进度|下一步|待办|进行中|阻塞|风险|必做|TODO|FIXME)/i.test(heading) ||
    /-\s*\[\s\]/.test(text);
  const isDoneOnly =
    /(?:已完成|已归档|已处理|已过期|历史归档|作废|废弃)/.test(heading) ||
    (/变更登记/.test(heading)) ||
    (text.includes("- [x]") && !/-\s*\[\s\]/.test(text) && !isPrinciple && idx > 0);

  if (isActiveWork) {
    score += 25;
    reasons.push("活跃进展");
  }

  if (settings.fileAnchor !== false && anchorNames.length > 0) {
    const low = text.toLowerCase();
    if (anchorNames.some((n) => n && low.includes(n))) {
      score += 18;
      reasons.push("聚焦文件命中");
    }
  }

  const hRec = blockHistory[heading];
  if (hRec && Date.now() - (hRec.updatedAt || 0) < 6 * 3600 * 1000) {
    score += 10;
    reasons.push("近期热改");
  }

  if (isPrinciple) {
    score = Math.max(score, principleFloor);
    reasons.push(`原则保底≥${principleFloor}`);
  }

  if (isDoneOnly && !isPrinciple) {
    score = Math.min(score, doneCap);
    reasons.push(`完成封顶≤${doneCap}`);
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return {
    ...block,
    idx,
    score: clamped,
    reasons,
  };
}

/**
 * 按 blockInjection、0–100 绝对分数模型与 maxReadChars 渲染活跃台账注入正文
 * 支持 foldDoneOnCompaction（压后/接力模式）：即便未开 blockInjection，也将 [x] 已完成与变更登记章节折叠为可恢复单行目录
 */
export function renderActiveForInjection(
  activeContent,
  settings,
  anchoredFiles = [],
  { projectRoot = null, foldDoneOnCompaction = false, maxCharsOverride = 0 } = {}
) {
  const baseMax = maxCharsOverride > 0 ? maxCharsOverride : (Number(settings?.maxReadChars) || 32000);
  const maxReadChars = Math.max(800, baseMax);
  const clipMax = (txt) =>
    txt.length > maxReadChars
      ? `${txt.slice(0, maxReadChars - 48)}\n\n> …（已按 maxReadChars=${maxReadChars} 截断，全文请调 \`ledger_read\`）`
      : txt;

  if (!settings.blockInjection && !foldDoneOnCompaction) {
    return { mode: "full", body: clipMax(activeContent), omittedHeadings: [], scoredBlocks: [] };
  }

  const blocks = splitMarkdownBlocks(activeContent);
  const mustScore = Number(settings.weightMustInject ?? 70);
  const doneCap = Number(settings.weightDoneCap ?? 25);
  const anchorNames = (anchoredFiles || []).map((f) => path.basename(String(f || "")).toLowerCase()).filter(Boolean);
  const blockHistory = updateAndLoadBlockHistory(projectRoot, blocks, settings.blockHistoryMax || 30);

  const scored = blocks.map((b, idx) => scoreLedgerBlock(b, idx, { anchorNames, blockHistory, settings }));
  let mustBlocks;
  if (settings.blockInjection) {
    mustBlocks = scored.filter((b) => b.score >= mustScore);
  } else {
    // 压后降噪模式：保留所有活跃/未完成/原则正文，仅折叠已完成/历史与变更登记区块
    mustBlocks = scored.filter((b) => !(b.idx > 0 && b.score <= doneCap));
  }

  // 至少保底保留最高分的一块，避免极端阈值全空
  if (mustBlocks.length === 0 && scored.length > 0) {
    const top = [...scored].sort((a, b) => b.score - a.score)[0];
    mustBlocks.push(top);
  }
  const mustIdx = new Set(mustBlocks.map((b) => b.idx));
  const kept = scored.filter((b) => mustIdx.has(b.idx));
  const omitted = scored.filter((b) => !mustIdx.has(b.idx));

  let toc = "";
  if (omitted.length > 0) {
    const label = settings.blockInjection
      ? `共 ${omitted.length} 块低于必注阈值 ${mustScore} 分`
      : `共 ${omitted.length} 块已完成/历史章节已折叠`;
    const tocLines = [
      `### 折叠区块目录（${label} · 磁盘 LEDGER.md 原文未删，按需 \`ledger_read({target:"active"})\` 或查归档恢复）`,
      ...omitted.map(
        (b) => `- **${b.heading}**（${b.score} 分${b.reasons.length ? ` · ${b.reasons.join("/")}` : ""}）`
      ),
    ];
    toc = `\n\n${tocLines.join("\n")}`;
  }

  return {
    mode: "blocks",
    body: clipMax(kept.map((b) => b.text).join("\n\n") + toc),
    omittedHeadings: omitted.map((b) => b.heading),
    scoredBlocks: scored.map((b) => ({ heading: b.heading, score: b.score, included: mustIdx.has(b.idx), reasons: b.reasons })),
  };
}

/** 渲染双层分流清单（短期焦点 + 长期底线约束，带时间戳与年龄） */
export function renderDualKeepSection(conversationId, nowMs = Date.now()) {
  const detailed = getTriageKeepDetailed(conversationId, { nowMs });
  if (detailed.all.length === 0) return "";
  const lines = ["### 分流保留清单（keep · 短期焦点 2 周期/6h 自动归入 _stash 可恢复；长期约束永久生效）"];
  if (detailed.shortItems.length > 0) {
    lines.push("- **短期焦点**：");
    for (const k of detailed.shortItems) {
      lines.push(`  - [${k.time}${k.age ? ` · ${k.age}` : ""}] ${k.text}`);
    }
  }
  if (detailed.longItems.length > 0) {
    lines.push("- **长期约束 / 底线**：");
    for (const k of detailed.longItems) {
      lines.push(`  - [长期 · ${k.time}] ${k.text}`);
    }
  }
  return lines.join("\n");
}

/**
 * 按平台判断当前是否应启用压后末尾焦点保护工具箱（tail-focus）
 * - settings.enableTailFocus === "on" | true  -> 强制开
 * - settings.enableTailFocus === "off" | false -> 强制关
 * - "auto"（默认）：dsh 默认关闭；antigravity / codex / opencode / pi 等黑盒/外部压缩平台默认开启
 */
export function shouldUseTailFocus(settings, platform = null) {
  const mode = settings?.enableTailFocus ?? "auto";
  if (mode === true || mode === "on") return true;
  if (mode === false || mode === "off") return false;
  const p = String(platform || "").trim().toLowerCase();
  if (p === "dsh") return false;
  return true;
}

// 独立故障域：单个可选视图损坏或只读，不影响主台账与其他视图。
function optional(render, fallback = "") {
  try { return render(); } catch { return fallback; }
}

function clip(text, budget) {
  if (!text || budget <= 0) return "";
  if (text.length <= budget) return text;
  return text.slice(0, budget - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

// 每段先保底，再按顺序让出空余；不允许一份长交接单或长台账挤掉其他恢复入口。
function packSections(parts, budget) {
  const entries = parts.filter(([text]) => text);
  const available = Math.max(0, budget - Math.max(0, entries.length - 1) * 2);
  const weight = entries.reduce((sum, [, w]) => sum + w, 0);
  const sizes = entries.map(([text, w]) => Math.min(text.length, Math.floor(available * w / weight)));
  let left = available - sizes.reduce((sum, n) => sum + n, 0);
  return entries.map(([text], i) => {
    const extra = Math.min(left, text.length - sizes[i]);
    left -= extra;
    return clip(text, sizes[i] + extra);
  }).filter(Boolean).join("\n\n");
}

function renderMemoryViews(projectRoot, conversationId, status, settings, ctx) {
  const { memBase, info } = ctx || {};
  const map = ctx && settings.injectMemoryMap !== false
    ? optional(() => renderV5MemoryMap2(memBase, info, { limit: 6 }).trim()) : "";
  const goals = settings.injectGoalsSummary !== false && status.counts.goals > 0
    ? optional(() => `### 目标树摘要\n${renderGoalTree(projectRoot).markdown}`) : "";
  const directory = settings.injectMemoryMap !== false
    ? optional(() => renderMemoryMap(projectRoot, status, settings)) : "";
  return {
    state: renderState(projectRoot, conversationId, ctx),
    map: clip(map, 1400), goals: clip(goals, 1200), directory: clip(directory, 900),
  };
}

function renderState(projectRoot, sid, ctx) {
  if (!ctx) return "";
  return optional(() => withFileLock(`v5-${shaHex(projectRoot)}`, () => {
    let text = renderV5StateInjectionBlock(projectRoot, ctx.memBase, ctx.info, sid)
      .trim().replace(/自动刷新于 [^）]+）/, "自动汇总）");
    if (ctx.info.manifest.protocolDeclined || ctx.info.manifest.upgradeDeclined) {
      text = text.replace(/（待补 V5 抬头[^\n]*?`）/, "");
    }
    return text;
  }));
}

function sessionMemory(st, projectRoot, ctx) {
  // 会话跨目录锁定时，不复用另一项目的卡号、正文指纹和提醒。
  if (st.memoryProject && st.memoryProject !== projectRoot) {
    st.lastInjectedHash = st.lastRevision = null;
    st.touchedFilesThisTurn = [];
    st.recentReadFiles = [];
    st.needsLedgerWrite = st.needsTriage = false;
    st.pendingReceipts = [];
    st.turnOwed = false;
    st.v5Pushed = [];
    st.v5Signal = null;
    st.v5HotHash = null;
  }
  st.memoryProject = projectRoot;
  return ctx ? optional(() => fnv1a(JSON.stringify(readV5HotSessions(ctx.memBase))), null) : null;
}

function updateWorkMeter(ctx, st, pressure, platform) {
  // AGY 是 append-only 累计量；Pi / Codex 从原生事件计，不得再记一遍。
  const total = pressure.cumulativeOutputTokens;
  if (!ctx || platform !== "antigravity" || !Number.isSafeInteger(total) || total <= 0) return;
  const delta = total - (st.v5TranscriptOutput || 0);
  if (delta > 0) withFileLock(`v5-${shaHex(ctx.info.projectRoot)}`, () => {
    if (recordV5WorkOutput(ctx.memBase, delta)?.ok !== false) st.v5TranscriptOutput = total;
  });
}

function dynamicTail(ctx, st, userMessage, activeContent, revision) {
  if (!ctx) return "";
  const userText = typeof userMessage === "string" ? userMessage.trim().slice(0, 1200) : "";
  const cap = loadCapsule(st.conversationId);
  const recentFiles = [...new Set([...(st.recentReadFiles || []), ...st.touchedFilesThisTurn.slice().reverse(), ...cap.changedFiles.slice().reverse()])].slice(0, 10);
  const recentErrors = cap.errors.slice(-2).reverse().map((e) => String(e.text || "").slice(0, 300));
  if (!userText && !recentFiles.length && !recentErrors.length) return "";
  const sig = fnv1a(JSON.stringify([userText, recentFiles, recentErrors, revision]));
  if (sig === st.v5Signal) return ""; // Hook 重放不翻页，不再扫库或重复累计阅读次数。
  if (userText) optional(() => {
    const headings = extractV5ActiveBlocks(activeContent)
      .filter((b) => !b.isChangeRegister && v5TaskRelevanceOf(b.text, userText) >= 0.25)
      .map((b) => b.heading);
    if (headings.length) withFileLock(`v5-${shaHex(ctx.info.projectRoot)}`, () => touchV5BlockUsage(ctx.memBase, headings, "hit"));
  });
  const alreadyPushed = new Set(st.v5Pushed || []);
  const result = runV5DynamicRecall(ctx.memBase, ctx.info, { userText, recentFiles, recentErrors, alreadyPushed });
  st.v5Signal = sig;
  if (!result) return "";
  st.v5Pushed = [...alreadyPushed, ...result.pushedKeys].slice(-1800);
  return clip(result.text.trim(), 1200);
}

/**
 * 统一压缩后 / 外部接力高保真上下文组装器（支持按平台开关 tail-focus，严格可逆）
 * 供 buildPreInvocationInjection(justCompacted) 与 external-compactor.js 共用，绝不重复造轮子。
 */
export function assemblePostCompactionContext({
  projectRoot,
  conversationId,
  revision = 1,
  settings,
  platform = null,
  budgetChars = 14000,
  transcriptPath = null,
  activeContent = "",
  shadowedText = "",
  touchedFiles = [],
  justCompacted = true,
  headerText = null,
  extraZoneASection = "",
  extraZoneBSection = "",
  nowMs = Date.now(),
} = {}) {
  const totalBudget = Math.max(1, Math.floor(Number(budgetChars) || 14000));
  const useTailFocus = shouldUseTailFocus(settings, platform);
  const tailReserveBudget = useTailFocus ? Math.floor(totalBudget * TAIL_BUDGET_RATIO) : Math.floor(totalBudget * 0.25);

  const cycle = loadCycleState(conversationId);
  const tailFocus = useTailFocus
    ? extractCycleTailFocus(transcriptPath, {
        justCompacted,
        nowMs,
        touchedFiles,
      })
    : { latestActivityMs: 0, items: [], hasTail: false };

  // ── Zone A：末尾 16% 尾段焦点（按平台可选） + D177 四问不打断 + 分流清单 ──
  const header = headerText || `【项目台账 · 压缩后高保真重注（rev ${revision} · 预算上限 ${totalBudget} 字符）】`;
  const fourQ = useTailFocus ? renderPostCompactionFourQuestions({ isSessionStart: false }) : "";
  const keepText = renderDualKeepSection(conversationId, nowMs);
  const tailFocusText = useTailFocus ? renderTailFocusSection(tailFocus, { maxChars: Math.max(200, tailReserveBudget) }) : "";
  const zoneAText = packSections([
    [header, 12], [extraZoneASection, 12], [tailFocusText, 38], [keepText, 24], [fourQ, 14],
  ], tailReserveBudget);

  // Footer（D208 设置快照永久置底保留，不随 Zone B 裁剪丢失）
  const footerText = settings?.injectSettingsSnapshot
    ? `> ⚙️ 当前生效设置（优先级：${settings.settingPrecedence}）：行数上限 ${settings.maxActiveLines} · 区块注入 ${settings.blockInjection ? "开" : "关"} · 警戒水位 ${Math.round((settings.highFidelityCompactRatio || 0.9) * 100)}% · Stop强追回 ${settings.stopRecoveryGate ? "开" : "关"}`
    : "";

  // ── Zone B：剩余 ~52% 预算动态弹性分配（横幅告警 / L1 / 被压段 / 降噪台账 / 胶囊） ──
  const l1LatestMs = getLatestActivityTimestampMs(projectRoot);
  const latestActivityMs = Math.max(tailFocus.latestActivityMs || 0, l1LatestMs || 0);
  const staleCheck = detectStaleLedgerBanners(activeContent, { latestActivityMs, nowMs });
  const staleAlertSection = staleCheck.hasConflict
    ? `> ⚠️ **台账陈旧横幅冲突告警（只读提醒，严禁擅改正文）**：\n${staleCheck.warnings.map((w) => `> - ${w.message}`).join("\n")}`
    : "";

  const recentWork = settings?.injectRecentWorkOnCompact
    ? renderRecentWorkSection(projectRoot, settings.recentWorkMaxItems)
    : "";

  const remaining = totalBudget - zoneAText.length - footerText.length - 4;
  const ctx = optional(() => v5Context(projectRoot), null);
  const views = optional(() => renderMemoryViews(projectRoot, conversationId, getProjectStatus(projectRoot), settings, ctx), {});
  const active = activeContent && renderActiveForInjection(activeContent, settings, touchedFiles, {
    projectRoot, foldDoneOnCompaction: true, maxCharsOverride: Math.max(1, remaining),
  }).body;
  const capsule = settings?.highFidelityCompact && optional(() => renderCapsuleText(
    conversationId, settings, { nowMs, cycleCutoffMs: cycle.lastCompactCycleAt || 0 }
  ));
  const mapPostNote = optional(() => renderPostCompactMapNoteForProject(projectRoot)?.text, "");
  const combinedExtraZoneB = [mapPostNote, extraZoneBSection].filter(Boolean).join("\n\n");
  const zoneBText = packSections([
    [staleAlertSection, 5], [views.state, 20], [active, 24], [capsule, 15],
    [views.map, 13], [views.goals, 8], [shadowedText, 8], [recentWork, 6],
    [views.directory, 5], [combinedExtraZoneB, 6],
  ], remaining);
  const merged = clip([zoneAText, zoneBText, footerText].filter(Boolean).join("\n\n"), totalBudget);

  return {
    text: merged,
    tailFocus,
    staleCheck,
    zoneAChars: zoneAText.length,
    tailReserveBudget,
  };
}

/** 渲染记忆面地图与阅读顺序（主动推送，治“查到一份就停手”） */
function renderMemoryMap(projectRoot, status, settings) {
  const exts = settings.enableExtensions !== false
    ? optional(() => listExtensions(projectRoot), [])
    : [];

  const lines = [
    "### 记忆面地图与阅读顺序",
    `- **项目**：\`${path.basename(projectRoot)}\`（V${status.protocolVersion} · rev ${status.revision} · 活跃台账 ${status.activeLines}/${status.maxActiveLines} 行）`,
    `- **卡片库**：决策卡 \`decisions/\`（${status.counts.decisions}）· 目标树 \`goals/\`（${status.counts.goals}）· 经验教训 \`lessons/\`（${status.counts.lessons}）· 交接单 \`_handoff/\`（${status.counts.handoffs}）`,
    `- **检索入口**：先 \`ledger_search\` 搜全记忆面，再 \`ledger_read\` 读原文；回查被压掉的逐字历史用 \`ledger_recall\`（先 \`mode:"index"\` 再 \`mode:"events"\`）。`,
  ];
  if (exts.length > 0) {
    lines.push(`- **已挂载扩展记忆**（\`ledger_extension\` 读取）：${exts.slice(0, 10).map((e) => `\`${e.id}\`(${e.mode}) ${clip(e.description, 60)}`).join(" · ")}`);
  }
  return lines.join("\n");
}

/**
 * 构建 SessionStart 注入文本（新会话开局即推）
 */
export function buildSessionStartInjection({ conversationId, cwd, workspacePaths = [], platform = null }) {
  const resolved = resolveProjectRoot({ cwd: cwd || workspacePaths[0], conversationId, platform });
  const manifest = readManifest(resolved.projectRoot);

  if (!manifest) {
    const subs = discoverSubprojects(resolved.projectRoot);
    if (subs.length > 0) {
      return [
        "【项目台账 · 总工作区未锁定】",
        `当前工作目录 \`${resolved.projectRoot}\` 本身未建立台账，但检测到以下已建台账的子项目：`,
        ...subs.map((s) => `- \`${s.name}\`（\`${s.path}\`）`),
        "请在首轮回复前先向使用者确认：要锁定到哪个子项目（调用 `ledger_lock`）、初始化当前目录（`ledger_init`），还是仅为一次性排查（`ledger_note`）。",
      ].join("\n");
    }
    return [
      "【项目台账 · 尚未初始化】",
      `当前目录 \`${resolved.projectRoot}\` 尚未建立项目台账。`,
      "若使用者准备在此长期推进项目，请先向使用者确认是否调用 `ledger_init` 建立台账（插件不会擅自创建）；若仅为一次性排查，可用 `ledger_note`。",
    ].join("\n");
  }

  const status = getProjectStatus(resolved.projectRoot);
  const settings = resolveEffectiveSettings(manifest, null, platform);
  const activeDoc = readCoreDocument(resolved.projectRoot, "active");
  const ctx = optional(() => v5Context(resolved.projectRoot), null);
  const st = loadSessionState(conversationId);
  st.v5HotHash = sessionMemory(st, resolved.projectRoot, ctx);
  const views = renderMemoryViews(resolved.projectRoot, conversationId, status, settings, ctx);
  const injectedActive = renderActiveForInjection(activeDoc.content, settings, [], { projectRoot: resolved.projectRoot });
  const sections = [
    `【项目台账 · 开局注入（${path.basename(resolved.projectRoot)} · rev ${status.revision}）】`,
    views.state, injectedActive.body, views.map, views.goals, views.directory,
  ];

  if (settings.fileAnchor) {
    const surfaceMap = optional(() => renderSurfaceMap(resolved.projectRoot, { limit: 8 }));
    if (surfaceMap) sections.push(surfaceMap);
  }
  const mapOpening = optional(() => renderOpeningMapNoteForProject(resolved.projectRoot)?.text, "");
  if (mapOpening) sections.push(mapOpening);
  const handoff = getLatestHandoff(resolved.projectRoot);
  if (handoff) {
    sections.push(`### 最新交接单指针\n- 文件：\`${handoff.relPath}\`（如需全文请用 \`ledger_read\`）`);
  }
  if (settings.injectRecentWorkOnCompact) {
    const recent = renderRecentWorkSection(resolved.projectRoot, settings.recentWorkMaxItems);
    if (recent) sections.push(recent);
  }
  const shadowedOnStart = renderShadowedIndex(conversationId, {
    maxShown: settings.shadowedIndexMax || 12,
  });
  if (shadowedOnStart) sections.push(shadowedOnStart);

  // G6：首轮未启用能力与 V2 升级温和引导（尊重 protocolDeclined 永久静默）
  const capPrompt = renderUnenabledCapabilitiesAndUpgrade(resolved.projectRoot, manifest);
  if (capPrompt) sections.push(capPrompt);

  // 台账陈旧状态横幅只读冲突告警 + 长间隔/续接开局轻量焦点校准（不打断工作）
  const nowMs = Date.now();
  const l1LatestMs = getLatestActivityTimestampMs(resolved.projectRoot);
  const capTsMs = (() => {
    const u = loadCapsule(conversationId)?.updatedAt;
    const ms = u ? Date.parse(String(u).replace(" ", "T")) : 0;
    return Number.isFinite(ms) ? ms : 0;
  })();
  const latestRefMs = Math.max(l1LatestMs, capTsMs);
  const staleCheck = detectStaleLedgerBanners(activeDoc.content, { latestActivityMs: latestRefMs, nowMs });
  if (staleCheck.hasConflict) {
    sections.push(
      `> ⚠️ **台账陈旧横幅冲突告警（只读提醒，严禁擅改正文）**：\n${staleCheck.warnings.map((w) => `> - ${w.message}`).join("\n")}`
    );
  }
  const hasGap = latestRefMs > 0 && nowMs - latestRefMs > 2 * 3600 * 1000;
  if (handoff || shadowedOnStart || hasGap) {
    const gapDesc = handoff
      ? `最新交接单 ${handoff.fileName}`
      : hasGap
        ? `距上次活跃已过去 ${formatTimeAgo(latestRefMs, nowMs)}`
        : "已有历史被压段记录";
    sections.push(renderPostCompactionFourQuestions({ isSessionStart: true, gapDesc }));
  }

  if (settings.injectSettingsSnapshot) {
    sections.push(
      `> ⚙️ 当前生效设置（优先级：${settings.settingPrecedence}）：行数上限 ${settings.maxActiveLines} · 区块注入 ${settings.blockInjection ? `开（阈值 ${settings.weightMustInject}）` : "关"} · 警戒水位 ${Math.round((settings.highFidelityCompactRatio || 0.9) * 100)}% · 尾置回查 ${settings.epilogueHook ? "开" : "关"} · Stop强追回 ${settings.stopRecoveryGate ? "开" : "关"}`
    );
  }

  const fullText = packSections(sections.map((s, i) => [s, i === 2 ? 18 : 1]), Number(settings.maxReadChars || 32000) + 8000);
  st.lastInjectedHash = fnv1a(activeDoc.content);
  st.lastRevision = status.revision;
  st.lastBroadcastSeq = getSettingsBroadcast(platform).seq || 0;
  saveSessionState(conversationId, st);

  return fullText;
}

/**
 * 构建 PreInvocation 增量注入文本（常态返回 null 保护 Prompt 缓存；仅变更/回执/欠账/水位/压缩时注入）
 */
export function buildPreInvocationInjection({
  conversationId,
  cwd,
  workspacePaths = [],
  transcriptPath = null,
  platform = null,
  userMessage = "",
  forcePostCompact = false,
  outMeta = null,
}) {
  const resolved = resolveProjectRoot({ cwd: cwd || workspacePaths[0], conversationId, platform });
  const manifest = readManifest(resolved.projectRoot);
  if (!manifest) return null;

  // 下方只解析这次 Hook 给出的轨迹，不让项目概览再读一次旧轨迹。
  const status = getProjectStatus(resolved.projectRoot);
  const settings = resolveEffectiveSettings(manifest, null, platform);
  const st = loadSessionState(conversationId);
  const activeDoc = readCoreDocument(resolved.projectRoot, "active");
  const curHash = fnv1a(activeDoc.content);
  const ctx = optional(() => v5Context(resolved.projectRoot), null);
  const hotHash = sessionMemory(st, resolved.projectRoot, ctx);
  const changed = st.lastInjectedHash !== curHash || st.lastRevision !== status.revision;

  const pieces = [];
  let postBudget = 0;

  // 1. 双重压缩感知（支持单会话多次压缩）：① compactCount 递增 ② 真实 activeContextTokens 骤降 ≥ 45%
  const pressure = estimateTranscriptPressure(transcriptPath, settings.estimatedContextChars, {
    compactionLimitTokens: settings.compactionLimitTokens || null,
  });
  optional(() => updateWorkMeter(ctx, st, pressure, platform));
  const curCompactCount = pressure.compactCount || 0;
  const prevCompactCount = st.lastCompactCount || 0;
  const curTokens = pressure.mode === "tokens" ? (pressure.activeContextTokens || 0) : 0;
  const prevTokens = st.lastObservedTokens || 0;
  const tokenDropDetected = prevTokens >= 100000 && curTokens > 0 && curTokens <= prevTokens * 0.55;
  const observedCompact = pressure.available && (curCompactCount > prevCompactCount || tokenDropDetected);
  const justCompacted = (forcePostCompact === true || observedCompact) &&
    !(platform === "codex" && settings.codexPostCompactReinject === false);

  if (outMeta && typeof outMeta === "object") {
    outMeta.justCompacted = Boolean(justCompacted);
  }
  if (pressure.available) st.lastCompactCount = curCompactCount;
  // CHECKPOINT 与下一次真实低水位可能相隔多个 Hook。不要把同一次压缩判成两次。
  if (justCompacted && (!curTokens || pressure.lastTurnStepIndex <= pressure.lastCompactStepIndex)) {
    st.lastObservedTokens = 0;
    st.ignoreTokensThrough = pressure.lastCompactStepIndex ?? -1;
  } else if (curTokens > 0 && pressure.lastTurnStepIndex > (st.ignoreTokensThrough ?? -1)) {
    st.lastObservedTokens = curTokens;
  }

  if (justCompacted) {
    st.lastCompactDetected = true;
    st.firedPressureTiers = [];
    st.v5Pushed = [];
    st.v5Signal = null;

    const compactSource =
      forcePostCompact ? `${platform || "host"}:post-compact` : curCompactCount > prevCompactCount && pressure.lastCompactKind === "manual"
        ? "manual:slash-compact"
        : tokenDropDetected
          ? "auto:token-drop"
          : "auto:official-captured";
    const compactOutcome = optional(() => runHighFidelityCompaction({
      projectRoot: resolved.projectRoot,
      conversationId,
      platform,
      source: compactSource,
      transcriptPath,
      previousTokens: prevTokens,
    }), null);

    const limitTok = pressure.compactionLimitTokens || 256000;
    const budgetChars =
      settings.reinjectMaxChars > 0
        ? settings.reinjectMaxChars
        : limitTok <= 300000
          ? 6000
          : limitTok <= 600000
            ? 10000
            : 14000;

    const shadowedText = [
      compactOutcome?.preCapsule && `压前胶囊：\`${compactOutcome.preCapsule}\``,
      compactOutcome?.capsuleArtifact?.ok && `恢复胶囊：\`${compactOutcome.capsuleArtifact.capRelFromProj}\``,
      compactOutcome?.shadowedMarkdown || renderShadowedIndex(conversationId, { transcriptPath, maxShown: settings.shadowedIndexMax || 12 }),
    ].filter(Boolean).join("\n");

    const effectiveSettings = limitTok <= 300000 ? { ...settings, blockInjection: true } : settings;
    const assembled = assemblePostCompactionContext({
      projectRoot: resolved.projectRoot,
      conversationId,
      revision: status.revision,
      settings: effectiveSettings,
      platform,
      budgetChars,
      transcriptPath,
      activeContent: activeDoc.content,
      shadowedText,
      touchedFiles: st.touchedFilesThisTurn,
      justCompacted: true,
    });

    pieces.push(assembled.text);
    postBudget = budgetChars;
    st.lastInjectedHash = curHash;
    st.lastRevision = status.revision;
  } else if (changed) {
    const selfWritten =
      Boolean(conversationId) &&
      manifest.lastWriterConversationId &&
      manifest.lastWriterConversationId === conversationId &&
      st.lastRevision !== null;

    if (selfWritten) {
      const compactShadow = renderShadowedIndex(conversationId, { compact: true });
      pieces.push(
        `【项目台账 · 短版同步（rev ${st.lastRevision} → ${status.revision}）】本轮变更由当前会话刚写入，正文已略去以节省上下文（复核请用 \`ledger_read\`）。` +
        (compactShadow ? `\n${compactShadow}` : "")
      );
    } else {
      pieces.push(`【项目台账 · 变更同步（rev ${st.lastRevision ?? "?"} → ${status.revision}）】`);
      pieces.push(
        renderActiveForInjection(activeDoc.content, settings, st.touchedFilesThisTurn, {
          projectRoot: resolved.projectRoot,
        }).body
      );
      const views = renderMemoryViews(resolved.projectRoot, conversationId, status, settings, ctx);
      pieces.push(...[views.state, views.map, views.goals, views.directory].filter(Boolean));
    }
    if (selfWritten && hotHash !== st.v5HotHash) pieces.push(renderState(resolved.projectRoot, conversationId, ctx));
    st.lastInjectedHash = curHash;
    st.lastRevision = status.revision;
  } else if (hotHash && hotHash !== st.v5HotHash) {
    pieces.push(renderState(resolved.projectRoot, conversationId, ctx));
  }
  st.v5HotHash = hotHash;

  // 2b. 设置广播同步
  const broadcast = getSettingsBroadcast(platform);
  if ((broadcast.seq || 0) > (st.lastBroadcastSeq || 0)) {
    const diffSummary =
      Array.isArray(broadcast.changes) && broadcast.changes.length > 0
        ? broadcast.changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join("；")
        : "使用者主动推送了最新面板配置";
    pieces.push(
      `> ⚙️ **设置已更新（广播 #${broadcast.seq}）**：${diffSummary}。当前生效：行数上限 ${settings.maxActiveLines} · 区块注入 ${settings.blockInjection ? "开" : "关"} · 压缩线 ${settings.compactionLimitTokens || "自动"} · Stop强追回 ${settings.stopRecoveryGate ? "开" : "关"}。`
    );
    st.lastBroadcastSeq = broadcast.seq;
  }

  // 3. 水位档位提醒（消费 pressureTiers + highFidelityCompactRatio + nudgeMinRatio）
  const nudgeMin = Number(settings.nudgeMinRatio ?? 0.15);
  if (!justCompacted && pressure.available && settings.autoCompact && pressure.ratio >= nudgeMin &&
      (!pressure.compactDetected || pressure.lastTurnStepIndex > pressure.lastCompactStepIndex)) {
    const srcLabel =
      pressure.compactionLimitSource === "configured"
        ? "面板配置"
        : pressure.compactionLimitSource === "patch-manifest"
          ? "补丁清单"
          : pressure.compactionLimitSource === "measured-checkpoint"
            ? "实测压缩线"
            : "窗口基线";
    const detail =
      pressure.mode === "tokens"
        ? `上下文水位已达 **${pressure.percent}%**（${pressure.activeContextTokens.toLocaleString()} / ${pressure.compactionLimitTokens.toLocaleString()} tokens [${srcLabel}]，模型 \`${pressure.model || "unknown"}\`，缓存命中 ${pressure.cacheHitPercent}%）`
        : `上下文估算水位已达 **${pressure.percent}%**`;

    const highRatio = Number(settings.highFidelityCompactRatio || 0.9);
    const tierValues = normalizePressureTiers(settings.pressureTiers, [0.3, 0.5, highRatio]);
    const highTierVal = Math.max(highRatio, tierValues[tierValues.length - 1] || highRatio);
    const gateCheck = evaluateCompactionGate(conversationId, settings);

    let preSolidifyNote = "";
    const highTierId = `tier-${Math.round(highTierVal * 100)}`;
    if (pressure.ratio >= highTierVal && !st.firedPressureTiers.includes(highTierId) && settings.highFidelityCompact) {
      const preRes = runHighFidelityCompaction({
        projectRoot: resolved.projectRoot,
        conversationId,
        platform,
        source: `auto:${Math.round(highTierVal * 100)}%`,
        transcriptPath,
      });
      if (preRes?.capsuleArtifact?.ok) {
        preSolidifyNote = `（保险逐字胶囊已提前落盘：\`${preRes.capsuleArtifact.capRelFromProj}\`）`;
      }
    }

    const missingHint = gateCheck.missing.length > 0
      ? `本周期尚缺：${gateCheck.missing.join(" + ")}。`
      : "本周期落盘与分流已齐备。";

    // 从高到低构造档位（保证高档优先触发并抑制所有更低档）
    const descValues = Array.from(new Set([...tierValues, highTierVal])).sort((a, b) => b - a);
    const tiers = descValues.map((val, idx) => {
      const pct = Math.round(val * 100);
      const id = `tier-${pct}`;
      const isHighest = idx === 0;
      const msg = isHighest
        ? `${detail}（≥ ${pct}%）：临近官方压缩线，${missingHint}请优先完成 \`ledger_write\` + \`ledger_log_write\` + \`ledger_triage\` 落盘${preSolidifyNote}；无需提前手动压缩，官方自动压缩后插件将按当前窗口预算自动重注核心记忆与被压段路标。`
        : val >= 0.5
          ? `${detail}（≥ ${pct}%）：建议本回合顺手整理台账进展并执行一次 \`ledger_triage\` 分流。`
          : `${detail}（≥ ${pct}%）：可顺手将阶段结论固化进台账或决策卡。`;
      return { id, ratio: val, msg };
    });

    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i];
      if (pressure.ratio >= t.ratio && !st.firedPressureTiers.includes(t.id)) {
        for (let j = i; j < tiers.length; j++) {
          if (!st.firedPressureTiers.includes(tiers[j].id)) {
            st.firedPressureTiers.push(tiers[j].id);
          }
        }
        pieces.push(`> ⚠️ **水位提醒**：${t.msg}`);
        break;
      }
    }
  }

  // 4. 上回合欠账提醒（turnEndPull > 0 开启）
  if (Number(settings.turnEndPull) > 0 && st.turnOwed && st.touchedFilesThisTurn.length > 0 && st.owedReminderAt !== st.fileModifiedAt) {
    const missing = [st.needsLedgerWrite !== false && "`ledger_write`", st.needsTriage && "`ledger_triage`"].filter(Boolean);
    pieces.push(
      `> 📝 **台账欠账提醒**：修改了 ${st.touchedFilesThisTurn.length} 个文件，尚需完成 ${missing.join(" 与 ")}。`
    );
    st.owedReminderAt = st.fileModifiedAt; // 提醒不是落盘；Stop 仍需看真实欠账。
  }

  // 5. 变更回执无条件追加（取完即清）
  if (st.pendingReceipts.length > 0) {
    pieces.push(`> ✅ **台账变更回执**：\n${st.pendingReceipts.map((r) => `> - ${r}`).join("\n")}`);
    st.pendingReceipts = [];
  }

  const tail = optional(() => dynamicTail(ctx, st, userMessage, activeDoc.content, status.revision));
  if (tail) pieces.push(tail);
  saveSessionState(conversationId, st);
  const text = pieces.filter(Boolean).join("\n\n");
  if (postBudget && text.length > postBudget) {
    const [body, ...extra] = pieces;
    const footerAt = body.lastIndexOf("\n\n> ⚙️ 当前生效设置");
    const footer = footerAt >= 0 ? body.slice(footerAt) : "";
    const main = footer ? body.slice(0, footerAt) : body;
    return clip(packSections([main, ...extra].map((s, i) => [s, i === 0 ? 8 : 1]), postBudget - footer.length) + footer, postBudget);
  }
  return text || null;
}
