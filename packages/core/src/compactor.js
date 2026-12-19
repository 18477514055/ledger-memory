/**
 * 高保真压缩编排器（适配有/无原生压缩事件的宿主）
 *
 * 核心铁律与机制：
 * 1. 先记台账，再压缩（D47 / D131 周期判据：flushedAt > lastCompactCycleAt + 收尾硬门 hardMaintenanceGate）
 * 2. 单一方式：分流后压缩（keep 逐字注回 / stash 落 _stash / drop 丢弃）
 * 3. D165 唯一出口：胶囊目录由 capsuleDirRel() 唯一生成，落盘与指针永不分叉
 * 4. 逐字胶囊落盘成品：写入 _ledger-log/YYYY-MM/weekN/capsules/YYYY-MM-DD-HHmmss-<sid>.md（带三处指纹）
 * 5. D160 / D182 被压段索引（shadowed.json）：存储侧永久只追加不删除，渲染侧有界且如实报告折叠段数
 * 6. 按水位或原生 Hook 压前预固化 + 压缩捕获后的自适应窗口预算高保真重注
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ensureDir,
  formatLocalTime,
  getArchiveSubdir,
  getPluginDataDir,
  isUnderReal,
  resolveRealSafe,
  readJsonSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from "./utils.js";
import { stampFingerprint } from "./fingerprint.js";
import { fingerprintBrandOf } from "./protocol.js";
import { readManifest, resolveProjectPaths } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { decayExpiredTriageKeep, getLatestHandoff, getTriageKeep } from "./ledger.js";
import {
  appendActivityLog,
  estimateTranscriptPressure,
  loadCapsule,
  recordCapsuleMatter,
  renderCapsuleText,
  renderRecentWorkSection,
  resolveTranscriptPath,
} from "./logs-capsule.js";

export const CAPSULE_DIR_NAME = "capsules";

function shadowedStorePath() {
  return path.join(getPluginDataDir(), "shadowed.json");
}

function cycleStorePath() {
  return path.join(getPluginDataDir(), "compaction-cycles.json");
}

/**
 * D165 唯一出口：计算胶囊目录相对记忆根的路径（统一正斜杠，落盘与渲染共用）
 * @param {object|null} manifest
 * @param {Date} [now]
 */
export function capsuleDirRel(manifest, now = new Date()) {
  if (!manifest) return null;
  const logRel = String(manifest.logDir || "_ledger-log").replace(/\\/g, "/").replace(/\/+$/, "");
  const period = getArchiveSubdir(now, manifest.archiveWeekMode || "month");
  return `${logRel}/${period}/${CAPSULE_DIR_NAME}`;
}

/** 读取压缩周期状态（按 conversationId 独立记录） */
export function loadCycleState(conversationId) {
  const store = readJsonSafe(cycleStorePath(), { bySession: {} });
  const key = String(conversationId || "default");
  return (
    store.bySession?.[key] || {
      conversationId: key,
      lastCompactCycleAt: 0,
      lastPreSolidifyAt: 0,
      flushedAt: 0,
      triagedAt: 0,
      fileModifiedAt: 0,
      lastShadowedEndSeq: 0,
      postCompactAnchorTokens: 0,
      cycleCount: 0,
    }
  );
}

/** 保存压缩周期状态 */
export function saveCycleState(conversationId, patch) {
  const store = readJsonSafe(cycleStorePath(), { bySession: {} });
  const key = String(conversationId || "default");
  const cur = loadCycleState(key);
  const next = { ...cur, ...patch, conversationId: key };
  store.bySession = store.bySession || {};
  store.bySession[key] = next;
  writeJsonAtomic(cycleStorePath(), store);
  return next;
}

/** 同步周期事件（写台账 / L1 / 分流 / 文件修改） */
export function markCycleEvent(conversationId, kind, atMs = Date.now()) {
  if (!conversationId) return null;
  if (kind === "flush") return saveCycleState(conversationId, { flushedAt: atMs });
  if (kind === "triage") return saveCycleState(conversationId, { triagedAt: atMs });
  if (kind === "modify") return saveCycleState(conversationId, { fileModifiedAt: atMs, flushedAt: 0, triagedAt: 0 });
  return loadCycleState(conversationId);
}

/**
 * 周期判据与收尾硬门（对齐原 DSH D47 / D131）
 * 判定当前会话是否满足「先记台账与分流，再执行压缩」的铁律
 */
export function evaluateCompactionGate(conversationId, settings, { nowMs = Date.now(), force = false } = {}) {
  const cycle = loadCycleState(conversationId);
  if (force) {
    return { allowed: true, bypassed: true, missing: [], reason: "已显式 force=true 强制放行", cycle };
  }

  const requireFlush = settings?.requireFlushBeforeCompact !== false;
  const hardGate = settings?.hardMaintenanceGate !== false;
  const maxAgeMs = Number(settings?.triageOwedMaxAgeMs) || 20 * 60 * 1000;

  if (!requireFlush) {
    return { allowed: true, bypassed: false, missing: [], reason: "已关闭压缩前必须落盘约束", cycle };
  }

  const missing = [];
  const flushedThisCycle = cycle.flushedAt > cycle.lastCompactCycleAt && cycle.flushedAt >= cycle.fileModifiedAt;
  const triagedThisCycle = cycle.triagedAt > cycle.lastCompactCycleAt && cycle.triagedAt >= cycle.fileModifiedAt;

  if (!flushedThisCycle) {
    missing.push("ledger_write / ledger_log_write（本周期进展尚未落盘台账或 L1 小结）");
  }
  if (!triagedThisCycle) {
    missing.push("ledger_triage（本周期尚未执行留/落/丢分流）");
  }

  if (missing.length === 0) {
    return { allowed: true, bypassed: false, missing: [], reason: "已满足周期判据（落盘 + 分流完成）", cycle };
  }

  // 收尾硬门关闭时，若自上次修改/周期已超时则按旧策略宽容放行，避免阻塞
  const refTs = Math.max(cycle.fileModifiedAt || 0, cycle.lastCompactCycleAt || 0);
  const elapsed = refTs > 0 ? nowMs - refTs : 0;
  if (!hardGate && elapsed >= maxAgeMs) {
    return {
      allowed: true,
      bypassed: true,
      missing,
      reason: `收尾硬门已关闭且超期（${Math.round(elapsed / 60000)} 分钟），宽容放行压缩。`,
      cycle,
    };
  }

  return {
    allowed: false,
    bypassed: false,
    missing,
    reason: `收尾硬门拦截（铁律：先记台账，再压缩）：请先完成 ${missing.join("；")}，再执行高保真压缩。`,
    cycle,
  };
}

/**
 * 落盘 V3 规范逐字胶囊成品 Markdown（对齐原 DSH _ledger-log/YYYY-MM/weekN/capsules/）
 */
export function persistCapsuleArtifact(projectRoot, conversationId, {
  source = "manual",
  now = new Date(),
  startSeq = 0,
  endSeq = 0,
  transcriptPath = null,
  platform = null,
} = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return { ok: false, skipped: "no_manifest" };

  const paths = resolveProjectPaths(projectRoot, manifest);
  const settings = resolveEffectiveSettings(manifest, null, platform);
  const dirRel = capsuleDirRel(manifest, now);
  if (!dirRel) return { ok: false, skipped: "no_log_dir" };

  const absDir = path.join(paths.memoryRoot, dirRel);
  if (!isUnderReal(paths.memoryRoot, absDir)) {
    throw new Error(`安全拒绝：胶囊落盘目录越界 (${dirRel})`);
  }
  ensureDir(absDir);

  const timeStr = formatLocalTime(now, true);
  const stampFile = timeStr.replace(/[: ]/g, "-").replace(/-(\d{2})-(\d{2})-(\d{2})$/, "-$1$2$3");
  const shortSid = String(conversationId || "local").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "local";
  // 原生 Before/AfterCompact 可能在同一秒内执行；同平台 sessionKey 前八位也可能完全相同。
  const fileName = `${stampFile}-${shortSid}-${randomUUID()}.md`;
  const absPath = path.join(absDir, fileName);
  const capRelInMem = `${dirRel}/${fileName}`;
  const capRelFromProj = path.relative(paths.projectRoot, absPath).replace(/\\/g, "/");

  const cap = loadCapsule(conversationId);
  const keeps = getTriageKeep(conversationId);
  const handoff = getLatestHandoff(projectRoot);
  const recentL1 = renderRecentWorkSection(projectRoot, settings.recentWorkMaxItems || 6);
  const maxQuotes = Number(settings.capsuleUserMsgMax) || 12;
  const maxQuoteChars = Number(settings.capsuleUserMsgChars) || 600;
  const maxErrors = Number(settings.capsuleErrorMax) || 8;
  const maxErrorChars = Number(settings.capsuleErrorChars) || 600;
  const maxArtifacts = Number(settings.capsuleArtifactMax) || 20;

  const lines = [
    `# 逐字胶囊 · ${timeStr} · [${shortSid}]`,
    "",
    `> **来源**：${formatSourceLabel(source)}`,
    `> **会话**：\`${conversationId}\``,
    `> **覆盖区间**：${transcriptPath && endSeq > 0 ? `seq ${startSeq}–${endSeq}` : "宿主未提供可定位区间"}`,
    `> **这是什么**：限量采集的用户原话 / 报错原文 / 变更文件 / 分流保留 / 磁盘真源入口，不等于完整会话。`,
    "",
  ];

  // 1. 分流保留清单（keep）
  if (keeps.length > 0) {
    lines.push("### 分流保留清单（keep · 下一轮必须知道）", "");
    for (const k of keeps) lines.push(`- ${k}`);
    lines.push("");
  }

  // 2. 用户原话（逐字正序，受 capsuleUserMsgMax / capsuleUserMsgChars 限流）
  lines.push("### 用户原话（逐字，按时间正序 —— 含约束与纠正）", "");
  const sliceQuotes = cap.userQuotes.slice(-maxQuotes);
  if (sliceQuotes.length === 0) {
    lines.push("- （本会话暂无采集到的用户原话）");
  } else {
    for (const q of sliceQuotes) {
      const txt = String(q.text || "").replace(/\r?\n/g, "\\n");
      const clipped = txt.length > maxQuoteChars ? txt.slice(0, maxQuoteChars - 1) + "…" : txt;
      lines.push(`- \`${q.time}\` [seq ${q.seq ?? "?"}] ${clipped}`);
    }
  }
  lines.push("");

  // 3. 报错原文（受 capsuleErrorMax / capsuleErrorChars 限流）
  lines.push("### 报错原文（逐字）", "");
  const sliceErrors = cap.errors.slice(-maxErrors);
  if (sliceErrors.length === 0) {
    lines.push("- （本会话无工具/运行报错记录）");
  } else {
    for (const e of sliceErrors) {
      const txt = String(e.text || "").replace(/\r?\n/g, "\\n");
      const clipped = txt.length > maxErrorChars ? txt.slice(0, maxErrorChars - 1) + "…" : txt;
      lines.push(`- \`${e.time}\` [seq ${e.seq ?? "?"}] ${clipped}`);
    }
  }
  lines.push("");

  // 4. 变更文件清单（器物索引，受 capsuleArtifactMax 限流）
  lines.push("### 本会话变更文件（器物索引）", "");
  const sliceFiles = cap.changedFiles.slice(-maxArtifacts);
  if (sliceFiles.length === 0) {
    lines.push("- （暂无文件修改记录）");
  } else {
    for (const f of sliceFiles) lines.push(`- \`${f}\``);
  }
  lines.push("");

  // 5. 最近的工作（L1）
  if (recentL1) {
    lines.push(recentL1, "");
  }

  // 6. 可确定性重读的磁盘真源副本
  lines.push("### 可确定性重读的副本（磁盘真源 —— 比摘要可靠）", "");
  lines.push(`- 活跃台账：\`${paths.activePath}\``);
  if (paths.decisionsDir) lines.push(`- 关键决策卡：\`${paths.decisionsDir}\``);
  lines.push(`- 归档目录：\`${paths.archiveDir}\``);
  lines.push(`- 活动日志（按平台与日志配置采集）：\`${paths.logDir}\``);
  lines.push(`- 历次逐字胶囊目录：\`${absDir}\``);
  if (handoff) lines.push(`- 最新交接单：\`${handoff.absPath}\``);
  const officialPath = transcriptPath || cap.transcriptPath || resolveTranscriptPath(conversationId);
  if (officialPath && fs.existsSync(officialPath)) lines.push(`- 宿主会话原件：\`${officialPath}\``);
  lines.push("");

  const body = lines.join("\n");
  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(body, { kind: "capsule", project: manifest.projectId, key: capRelInMem, brand: fingerprintBrandOf(manifest) })
    : body;

  writeFileAtomic(absPath, finalRaw);
  appendActivityLog(projectRoot, "L0", {
    conversationId,
    action: "capsule_persisted",
    summary: `落盘逐字胶囊成品 ${capRelInMem}（${formatSourceLabel(source)}，seq ${startSeq}–${endSeq}）`,
  });

  return {
    ok: true,
    absPath,
    capRelInMem,
    capRelFromProj,
    dirRel,
    chars: finalRaw.length,
    quotesCount: cap.userQuotes.length,
    errorsCount: cap.errors.length,
    changedFilesCount: cap.changedFiles.length,
  };
}

function formatSourceLabel(source) {
  const warning = /^auto:(\d+%)$/.exec(source);
  if (warning) return `自动（${warning[1]} 警戒线预固化）`;
  const map = {
    manual: "手动（ledger_compact）",
    "manual:slash-compact": "手动（/compact 触发捕获）",
    "auto:official-captured": "自动（捕获宿主压缩）",
    "auto:token-drop": "自动（Token 骤降捕获官方压缩）",
  };
  return map[source] || String(source || "unknown");
}

// ═══════════════════════════════════════════════════════════════════════════
// D160 / D182 被压段索引（shadowed.json —— 存储永久只追加，渲染有界）
// ═══════════════════════════════════════════════════════════════════════════

export function readShadowedStore() {
  return readJsonSafe(shadowedStorePath(), { version: 1, bySession: {} });
}

export function getShadowedSegments(conversationId) {
  if (!conversationId) return [];
  const store = readShadowedStore();
  const arr = store.bySession?.[String(conversationId)];
  return Array.isArray(arr) ? arr : [];
}

/**
 * 追加一条被压段索引（按 summarySeq 去重幂等，存储侧永不截断删旧）
 */
export function recordShadowedSegment({
  conversationId,
  startSeq = 0,
  endSeq = 0,
  summarySeq = null,
  nodes = 0,
  shadowedTokens = 0,
  source = "auto:official-captured",
  capRel = null,
  at = Date.now(),
}) {
  if (!conversationId) return null;
  const key = String(conversationId);
  const store = readShadowedStore();
  store.bySession = store.bySession || {};
  const list = Array.isArray(store.bySession[key]) ? [...store.bySession[key]] : [];

  const lo = Math.min(Number(startSeq) || 0, Number(endSeq) || 0);
  const hi = Math.max(Number(startSeq) || 0, Number(endSeq) || 0);
  const sumSeq = summarySeq != null && Number.isFinite(Number(summarySeq)) ? Number(summarySeq) : hi;

  // 按 summarySeq 幂等去重
  const existing = list.find((x) => x.summarySeq === sumSeq && x.source === source);
  if (existing) return existing;

  const rec = {
    at,
    summarySeq: sumSeq,
    start: lo,
    end: hi,
    nodes: Number(nodes) || Math.max(1, hi - lo + 1),
    shadowedTokens: Math.round(Number(shadowedTokens) || 0),
    source,
    ...(capRel ? { capRel } : {}),
  };

  // D182 硬纪律：存储侧只追加、绝不截断
  list.push(rec);
  store.bySession[key] = list;
  writeJsonAtomic(shadowedStorePath(), store);
  return rec;
}

/**
 * 渲染「被压掉的历史：可以按需读回原文」路标地图（对齐原 DSH renderShadowedIndex）
 * 渲染侧有界，折叠更早段时必须如实告知数量
 */
export function renderShadowedIndex(conversationId, { transcriptPath = null, maxShown = 12, compact = false } = {}) {
  const list = getShadowedSegments(conversationId);
  if (list.length === 0) return "";

  const idxMax = Math.max(1, Number(maxShown) || 12);
  const folded = list.length > idxMax ? list.length - idxMax : 0;
  const shown = folded > 0 ? list.slice(list.length - idxMax) : list;

  if (compact) {
    const latest = list[list.length - 1];
    return (
      `> 🧭 **被压段路标（共 ${list.length} 段，最近：seq ${latest.start}–${latest.end}）**：` +
      `轨迹可用时按需用 \`ledger_recall({mode:"index", fromSeq:${latest.start}, toSeq:${latest.end}})\`` +
      (latest.capRel ? ` 或读胶囊 \`${latest.capRel}\`` : "") +
      "。"
    );
  }

  const lines = [
    "### ★ 被压掉的历史：可以按需读回原文（不只是摘要）",
    "以下为捕获到的历史区间。轨迹保留情况由宿主决定；缺失时可读胶囊摘录。",
  ];

  for (const x of shown) {
    const hm = formatLocalTime(x.at || Date.now(), false).slice(5);
    const tokPart = x.shadowedTokens > 0 ? `，约 ${x.shadowedTokens.toLocaleString()} tok 换下` : "";
    const capPart = x.capRel ? ` ｜ 胶囊原件：\`${x.capRel}\`` : "";
    lines.push(
      `- **seq ${x.start}–${x.end}**（${x.nodes} 步，${hm}，${formatSourceLabel(x.source)}${tokPart}）→ \`ledger_recall({mode:"index", fromSeq:${x.start}, toSeq:${x.end}})\`${capPart}`
    );
  }

  if (folded > 0) {
    lines.push(
      `> ★ 上面仅展开最近 **${idxMax}** 段；更早的 **${folded}** 段未展开但**从未删除**（完整记录保存在 \`${shadowedStorePath()}\`），可直接调 \`ledger_recall\` 按更小 seq 查回。`
    );
  }

  const officialPath = transcriptPath || resolveTranscriptPath(conversationId);
  if (officialPath && fs.existsSync(officialPath)) {
    lines.push(`> ★ **官方会话原件**（最后回溯底牌）：\`${officialPath}\``);
  }

  return lines.join("\n");
}

/**
 * 统一高保真压缩执行器（支持手动 ledger_compact、水位预固化、原生压缩事件）
 */
export function runHighFidelityCompaction({
  projectRoot,
  conversationId,
  source = "manual",
  transcriptPath = null,
  note = "",
  force = false,
  previousTokens = 0,
  tokensBefore = 0,
  platform = null,
} = {}) {
  const cid = conversationId || "default";
  // A pre-hook may see a symlink while the post-hook receives the resolved workspace.
  if (projectRoot) projectRoot = resolveRealSafe(projectRoot);
  const manifest = projectRoot ? readManifest(projectRoot) : null;
  const settings = resolveEffectiveSettings(manifest, null, platform);
  const now = new Date();
  const nowMs = now.getTime();

  // 1. 手动入口严格执行周期判据 + 收尾硬门（先记台账，再压缩）
  const isPostOfficial =
    source === "auto:official-captured" ||
    source === "auto:token-drop" ||
    source === "manual:slash-compact" || source.endsWith(":post-compact");
  const preOnly = /^auto:\d+%$/.test(source) || source.endsWith(":pre-compact");
  const gate = evaluateCompactionGate(cid, settings, {
    nowMs,
    force: force || isPostOfficial || preOnly,
  });

  if (!gate.allowed) {
    return {
      ok: false,
      blockedByGate: true,
      gate,
      error: gate.reason,
      missing: gate.missing,
    };
  }

  // 2. 若有手动备注，先写入胶囊素材
  const resolvedTranscript = resolveTranscriptPath(cid, transcriptPath);
  const pressure = estimateTranscriptPressure(resolvedTranscript, settings.estimatedContextChars, {
    compactionLimitTokens: settings.compactionLimitTokens || null,
  });

  if (note && String(note).trim()) {
    recordCapsuleMatter(cid, {
      userQuote: `[压缩备注/${source}] ${String(note).trim()}`,
      transcriptPath: resolvedTranscript,
      seq: pressure.lastStepIdx || 0,
    });
  }

  // 3. 计算本周期覆盖的 seq 区间与换下 Token 估算
  const cycle = loadCycleState(cid);
  const endSeq = isPostOfficial && pressure.lastCompactStepIndex > (cycle.lastShadowedEndSeq || 0)
    ? pressure.lastCompactStepIndex : pressure.lastStepIdx || 0;
  const startSeq = cycle.lastShadowedEndSeq > 0 ? cycle.lastShadowedEndSeq + 1 : 0;
  const nodes = Math.max(1, endSeq - startSeq + 1);
  const curTokens = pressure.mode === "tokens" ? (pressure.activeContextTokens || 0) : 0;
  const shadowedTokens = isPostOfficial
    ? (curTokens > 0 ? Math.max(0, (previousTokens || cycle.tokensBefore || 0) - curTokens) : 0)
    : curTokens;

  // 4. 落盘 V3 规范逐字胶囊成品 Markdown
  let capsuleArtifact = { ok: false, skipped: "no_project" };
  if (projectRoot && manifest && settings.highFidelityCompact !== false) {
    capsuleArtifact = persistCapsuleArtifact(projectRoot, cid, {
      source,
      platform,
      now,
      startSeq: Math.min(startSeq, endSeq),
      endSeq,
      transcriptPath: resolvedTranscript,
    });
  }

  // 5. 追加被压段索引（仅在官方压缩捕获或手动固化有新步数时记入 shadowed.json）
  let shadowedRecord = null;
  if ((isPostOfficial || source === "manual") && pressure.available && endSeq > 0 && endSeq >= startSeq) {
    shadowedRecord = recordShadowedSegment({
      conversationId: cid,
      startSeq,
      endSeq,
      summarySeq: endSeq,
      nodes,
      shadowedTokens,
      source,
      capRel: capsuleArtifact.ok ? capsuleArtifact.capRelFromProj : null,
      at: nowMs,
    });
  }

  // 6. 推进压缩周期状态（防错 ①：锚点取压后水位；并执行短期 keep 严格可逆衰减入 _stash/）
  const nextCycleCount = (cycle.cycleCount || 0) + (preOnly ? 0 : 1);
  let decayResult = { archivedCount: 0 };
  if ((isPostOfficial || source === "manual") && projectRoot && manifest) {
    decayResult = decayExpiredTriageKeep(projectRoot, cid, {
      currentCycleCount: nextCycleCount,
      nowMs,
    });
  }
  const updatedCycle = saveCycleState(cid, {
    ...(preOnly
      ? { lastPreSolidifyAt: nowMs, tokensBefore: tokensBefore || curTokens,
          preCapsule: capsuleArtifact.ok ? capsuleArtifact.capRelFromProj : null, preProject: projectRoot }
      : {
          lastCompactCycleAt: nowMs,
          lastShadowedEndSeq: Math.max(endSeq, cycle.lastShadowedEndSeq || 0),
          tokensBefore: 0,
          preCapsule: null,
          preProject: null,
          postCompactAnchorTokens: curTokens,
          cycleCount: nextCycleCount,
        }),
  });

  // 7. 生成可供 /compact 附带的精简保留重点引导 & 重注索引文本
  const keeps = getTriageKeep(cid);
  const shadowedMarkdown = renderShadowedIndex(cid, {
    transcriptPath: resolvedTranscript,
    maxShown: settings.shadowedIndexMax || 12,
  });
  const capsulePreview = renderCapsuleText(cid, settings);

  const compactFocusBrief = [
    `请保留当前项目（${projectRoot ? path.basename(projectRoot) : "未锁定"}）的核心状态与以下约束：`,
    ...(keeps.length > 0 ? keeps.slice(0, 8).map((k) => `- ${k}`) : ["- 保留未完成的任务列表、关键文件路径与用户既定约束"]),
    capsuleArtifact.ok ? `- 压缩前逐字原件已落盘：${capsuleArtifact.capRelFromProj}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    ok: true,
    source,
    gate,
    cycle: updatedCycle,
    keepDecay: decayResult,
    pressure,
    capsuleArtifact,
    preCapsule: isPostOfficial && cycle.preProject === projectRoot ? cycle.preCapsule : null,
    shadowedRecord,
    shadowedMarkdown,
    capsulePreview,
    compactFocusBrief,
    nextAction: [
      preOnly ? "压前保护，不推进压缩周期。" : isPostOfficial ? "已准备压后恢复。" : "已完成手动固化，可附带 compactFocusBrief 执行宿主压缩。",
      capsuleArtifact.ok ? "胶囊已落盘。" : "未生成胶囊。",
      shadowedRecord ? "已登记历史区间。" : "未新增历史区间。",
    ].join(""),
  };
}
