/**
 * Antigravity 外部压缩器核心引擎（零侵入、100% 官方接口兼容）
 *
 * 基于对 Antigravity 官方自动压缩 vs 手动 `/compact` 的实测研究，提供三种外部压缩模式：
 * 1. relay（跨会话高保真接力压缩，推荐）：
 *    - 读取原会话 transcript.jsonl + V3 活跃台账 + L1 最近工作 + 逐字胶囊 + 被压段索引 + 分流 keep
 *    - 强制执行周期硬门与 V3 逐字胶囊落盘
 *    - 按目标预算编译自包含的「高保真重开上下文包」（relayPrompt），支持直接调用官方
 *      `ConversationService/CreateConversation` 启动全新干净会话（Token 瞬间归零、无官方法摘要失真）
 * 2. companion（同会话 `/compact` 伴生预处理器）：
 *    - 在用户手动执行 `/compact` 前先完成周期硬门核验、V3 胶囊落盘、被压段路标登记
 *    - 输出精准可控的 `/compact <focusPrompt>` 聚焦指令，消除手按 `/compact` 丢约束/丢细节的风险
 * 3. inspect（离线分析当前会话的压缩历史与自动/手动压缩分类诊断）
 */
import fs from "node:fs";
import path from "node:path";
import { formatLocalTime } from "./utils.js";
import { readManifest, resolveProjectPaths } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { getLatestHandoff, getTriageKeep, readCoreDocument } from "./ledger.js";
import {
  estimateTranscriptPressure,
  renderCapsuleText,
  renderRecentWorkSection,
  resolveTranscriptPath,
} from "./logs-capsule.js";
import {
  renderShadowedIndex,
  runHighFidelityCompaction,
} from "./compactor.js";
import { assemblePostCompactionContext } from "./injection.js";
import { renderSurfaceMap } from "./file-anchor.js";

/** 分析一个会话轨迹中所有压缩事件（精准区分自动压缩 vs 手动 /compact） */
export function inspectCompactionHistory(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, error: "未找到 transcript.jsonl 文件", events: [] };
  }
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const parsed = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const events = [];
  let prevTok = 0;
  for (let i = 0; i < parsed.length; i++) {
    const ev = parsed[i];
    const type = String(ev.type || "").toUpperCase();
    const inTok = Number(ev.input_tokens) || 0;
    const cacheTok = Number(ev.cache_read_tokens) || 0;
    const totalTok = inTok + cacheTok;

    if (type === "CHECKPOINT" || type.includes("COMPACT")) {
      let triggeredBySlashCompact = false;
      for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
        const p = parsed[j];
        const pt = String(p?.type || "").toUpperCase();
        // 遇到上一轮模型回复或上一次 CHECKPOINT 立即终止回溯，绝不跨压缩段误判
        if (pt === "CHECKPOINT" || pt === "PLANNER_RESPONSE") break;
        if (String(p?.source || "").toUpperCase() === "USER_EXPLICIT" || pt === "USER_INPUT") {
          const body = String(p.content || "");
          const m = body.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
          if (/^\/compact\b/i.test((m ? m[1] : body).trim())) {
            triggeredBySlashCompact = true;
          }
          break;
        }
      }
      let nextModelTok = 0;
      for (let j = i + 1; j < Math.min(parsed.length, i + 10); j++) {
        const nt = (Number(parsed[j]?.input_tokens) || 0) + (Number(parsed[j]?.cache_read_tokens) || 0);
        if (nt > 0) {
          nextModelTok = nt;
          break;
        }
      }
      const isBrowserCp = String(ev.content || "").startsWith("# Browser Session Checkpoint");
      events.push({
        stepIndex: ev.step_index ?? i,
        time: ev.created_at || "",
        kind: isBrowserCp ? "browser-subagent-checkpoint" : triggeredBySlashCompact ? "manual-slash-compact" : "official-auto-compact",
        beforeTokens: prevTok,
        checkpointInputTokens: inTok,
        checkpointCacheTokens: cacheTok,
        checkpointOutputTokens: Number(ev.output_tokens) || 0,
        afterTokens: nextModelTok,
        reductionPercent: prevTok > 0 && nextModelTok > 0 ? Number((((prevTok - nextModelTok) / prevTok) * 100).toFixed(1)) : null,
        summaryChars: String(ev.content || "").length,
      });
    } else if (totalTok > 0) {
      prevTok = totalTok;
    }
  }

  return {
    ok: true,
    transcriptPath,
    totalSteps: parsed.length,
    compactionCount: events.length,
    events,
  };
}

/**
 * 构建外部高保真接力压缩包（供跨会话接力 CreateConversation 或同会话 /compact 伴生聚焦使用）
 */
export function buildExternalCompactionBundle({
  projectRoot,
  conversationId,
  transcriptPath = null,
  budgetChars = 12000,
  force = false,
  note = "",
  nextTaskHint = "",
} = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) {
    return { ok: false, error: "项目尚未初始化 V3/V2 台账，无法生成外部高保真压缩包。" };
  }
  const settings = resolveEffectiveSettings(manifest);
  const resolvedTp = resolveTranscriptPath(conversationId, transcriptPath);
  const pressure = estimateTranscriptPressure(resolvedTp, settings.estimatedContextChars, {
    compactionLimitTokens: settings.compactionLimitTokens || null,
  });

  // 1. 先走统一高保真压缩编排器（严格校验周期硬门 + 落盘 V3 逐字胶囊成品 + 写 shadowed.json）
  const compactRes = runHighFidelityCompaction({
    projectRoot,
    conversationId,
    source: "manual",
    transcriptPath: resolvedTp,
    note: note || "外部高保真压缩器固化",
    force,
  });
  if (!compactRes.ok) {
    return compactRes;
  }

  // 2. 共用统一 48% 黄金预留 + 四问对齐 + 末尾 16% 尾段焦点 + [x] 折叠降噪引擎
  const maxChars = Math.max(3000, Number(budgetChars) || 12000);
  const activeDoc = readCoreDocument(projectRoot, "active");
  const keeps = getTriageKeep(conversationId);
  const shadowed = renderShadowedIndex(conversationId, {
    transcriptPath: resolvedTp,
    maxShown: settings.shadowedIndexMax || 12,
  });
  const surfaceMap = settings.fileAnchor ? renderSurfaceMap(projectRoot, { limit: 6 }) : "";
  const handoff = getLatestHandoff(projectRoot);
  const headerText = [
    `# 高保真外部压缩接力包 · ${path.basename(projectRoot)}（rev ${manifest.revision || 1} · ${formatLocalTime(new Date(), true)}）`,
    `> 本会话由外部高保真压缩器从原会话 \`${conversationId}\` 无损接力启动。原会话全量逐字轨迹、L4 与 V3 胶囊原件完整保留在磁盘，遇细节请主动 \`ledger_recall\` 读原件。`,
  ].join("\n");
  const extraZoneASection = nextTaskHint ? `## 🎯 本轮接力指定焦点\n${nextTaskHint.trim()}` : "";
  const extraZoneBSection = [
    surfaceMap,
    handoff ? `### 最新交接单\n- \`${handoff.relPath}\`` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const assembled = assemblePostCompactionContext({
    projectRoot,
    conversationId,
    revision: manifest.revision || 1,
    settings,
    budgetChars: maxChars,
    transcriptPath: resolvedTp,
    activeContent: activeDoc.content,
    shadowedText: shadowed,
    justCompacted: false,
    headerText,
    extraZoneASection,
    extraZoneBSection,
  });
  const relayPrompt = assembled.text;

  // 同时生成给同会话手动 `/compact` 附带的精准聚焦指令（显式置顶当前焦点，防止旧问题吸走重心）
  const latestFocusLine = assembled.tailFocus?.substantiveRequests?.slice(-1)?.[0]?.text?.slice(0, 140) || "";
  const slashCompactDirective = [
    `/compact 请严格保留当前末尾焦点与底线约束，禁止把已完成旧问题重判为现行任务：`,
    `项目=${path.basename(projectRoot)} (rev ${manifest.revision || 1})；`,
    nextTaskHint ? `当前目标：${nextTaskHint.trim()}；` : latestFocusLine ? `当前尾段焦点：${latestFocusLine}；` : "",
    ...(keeps.length > 0 ? [`必留事项：${keeps.slice(0, 6).join("；")}；`] : []),
    compactRes.capsuleArtifact?.ok ? `逐字胶囊原件已落盘：${compactRes.capsuleArtifact.capRelFromProj}。` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    ok: true,
    mode: "external-high-fidelity",
    projectRoot,
    conversationId,
    pressure,
    capsuleArtifact: compactRes.capsuleArtifact,
    shadowedRecord: compactRes.shadowedRecord,
    relayPrompt,
    relayPromptChars: relayPrompt.length,
    slashCompactDirective,
  };
}

/**
 * 调用官方本地 ConversationService/CreateConversation 启动高保真接力新会话
 * 严格使用官方文档化环境变量 ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN
 */
export async function launchRelayConversation({
  title,
  relayPrompt,
  model = "pro",
  projectId = process.env.ANTIGRAVITY_PROJECT_ID,
  tags = ["external-compact", "ledger-relay"],
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
} = {}) {
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      dryMode: true,
      error: "未检测到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 环境变量（非宿主终端环境）。已生成完整 relayPrompt，可直接复制到新会话或宿主终端执行。",
    };
  }
  const url = `http://${lsAddress}/product.v1.ConversationService/CreateConversation`;
  const body = {
    ...(projectId ? { projectId } : {}),
    title: title || `高保真接力 · ${formatLocalTime(new Date(), false)}`,
    model,
    tags,
    prompt: [{ text: relayPrompt }],
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  if (!resp.ok) {
    return { ok: false, status: resp.status, error: text };
  }
  return { ok: true, response: JSON.parse(text) };
}
