/**
 * 标准化跨平台 Hook 抽象引擎（供 Daemon /api/hooks/dispatch 与各平台适配器直调共用）
 *
 * 统一事件模型：
 * - SessionStart   -> 开局注入（活跃台账 + 6维地图 + 目标树 + 交接 + V3→V4 温和提醒）
 * - BeforeTurn     -> 回合前增量注入（AGY PreInvocation / Codex UserPromptSubmit & PreModelRequest）
 * - BeforeTool     -> 工具前拦截（PreToolUse：PRINCIPLES.md 双重物理防线）
 * - AfterTool      -> 工具后采集（PostToolUse：L2/L3、报错胶囊、查记忆静默 epilogue、落盘进度）
 * - BeforeCompact  -> 压缩前编排（周期硬门校验 + 逐字胶囊固化）
 * - AfterCompact   -> 压缩后高保真重注（按 platform 自动决定是否启用 tail-focus）
 * - TurnStop       -> 回合结束防漏追回（Stop）
 */
import fs from "node:fs";
import path from "node:path";
import {
  appendActivityLog,
  buildPreInvocationInjection,
  buildSessionStartInjection,
  detectPrincipleMutation,
  evaluateCompactionGate,
  formatLocalTime,
  getPluginDataDir,
  getPrincipleAuthStatus,
  isMemoryQueryTool,
  loadSessionState,
  markFileModified,
  markLedgerProgress,
  markMemoryQueried,
  normalizeSessionKey,
  readManifest,
  recordCapsuleMatter,
  recordSessionContext,
  renderEpilogueHook,
  resolveEffectiveSettings,
  resolveProjectRoot,
  runHighFidelityCompaction,
  saveSessionState,
} from "@ledger-memory/core";
import { recordToolUsage } from "./audit-stream.js";
import { isPlatformEnabled } from "./plugin-discovery.js";

const EVENT_ALIASES = {
  SessionStart: "SessionStart",
  PreInvocation: "BeforeTurn",
  UserPromptSubmit: "BeforeTurn",
  PreModelRequest: "BeforeTurn",
  BeforeTurn: "BeforeTurn",
  PreToolUse: "BeforeTool",
  "tool.execute.before": "BeforeTool",
  BeforeTool: "BeforeTool",
  PostToolUse: "AfterTool",
  "tool.execute.after": "AfterTool",
  AfterTool: "AfterTool",
  PreCompact: "BeforeCompact",
  BeforeCompact: "BeforeCompact",
  PostCompact: "AfterCompact",
  AfterCompact: "AfterCompact",
  Stop: "TurnStop",
  TurnStop: "TurnStop",
};

function appendDiag(enabled, line) {
  if (!enabled) return;
  try {
    const p = path.join(getPluginDataDir(), "diag.log");
    fs.appendFileSync(p, `[${formatLocalTime(new Date(), true)}] ${line}\n`, "utf8");
  } catch {
    // 忽略诊断日志写入错误
  }
}

function extractFilePathFromToolArgs(args = {}) {
  if (!args || typeof args !== "object") return null;
  return args.Path || args.path || args.filePath || args.TargetFile || args.file_path || null;
}

function isFileMutationTool(toolName = "") {
  const n = String(toolName).toLowerCase();
  return (
    n.includes("write_file") ||
    n.includes("edit_file") ||
    n.includes("replace_file") ||
    n.includes("multi_replace") ||
    n === "write" ||
    n === "edit" ||
    n === "patch" ||
    n.includes("apply_patch")
  );
}

function isPrincipleWriteAttempt(projectRoot, cwd, toolName = "", args = {}) {
  const n = String(toolName).toLowerCase();
  if (n.includes("ledger_write") && String(args?.target || "").toLowerCase() === "principles") {
    return {
      matched: true,
      channel: "ledger_write",
      targetName: "PRINCIPLES.MD",
      reason: "检测到尝试通过 ledger_write 修改根本原则，请先通过 ledger_principles_access 申请限时授权或用 ledger_propose_principle 提交提案。",
    };
  }
  return detectPrincipleMutation(projectRoot, toolName, args, { cwd });
}

/**
 * 统一处理任意平台的生命周期 Hook 事件
 * @param {string} rawEventName
 * @param {object} payload
 */
export function dispatchUnifiedHook(rawEventName, payload = {}) {
  const ev = EVENT_ALIASES[rawEventName || payload.hookEventName || payload.event] || rawEventName || "";
  const platform = String(payload.platform || "generic").toLowerCase();
  const rawCid = payload.conversationId || payload.sessionId || "default";
  const sessionKey = normalizeSessionKey(rawCid, platform);
  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : process.cwd());
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const transcriptPath = payload.transcriptPath || null;

  // 若用户在「记忆枢纽」暂停了该平台服务，立即安全旁路放行，绝不阻塞主循环
  if (platform && platform !== "generic" && !isPlatformEnabled(platform)) {
    if (ev === "BeforeTool") return { ok: true, event: ev, decision: "allow", blocked: false, bypassed: true };
    if (ev === "TurnStop") return { ok: true, event: ev, decision: "stop", bypassed: true };
    return { ok: true, event: ev, injectText: null, injectSteps: [], bypassed: true };
  }

  if (ev === "SessionStart" || ev === "BeforeTurn" || ev === "AfterTool") {
    recordSessionContext(rawCid, { cwd, workspacePaths, transcriptPath, platform });
  }

  if (ev === "SessionStart") {
    const text = buildSessionStartInjection({
      conversationId: sessionKey,
      cwd,
      workspacePaths,
    });
    if (!text) return { ok: true, event: ev, injectText: null, injectSteps: [] };
    return {
      ok: true,
      event: ev,
      injectText: text,
      injectSteps: [{ systemMessage: { systemMessage: text } }],
    };
  }

  if (ev === "BeforeTurn") {
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const manifest = readManifest(resolved.projectRoot);
    const settings = resolveEffectiveSettings(manifest, null, platform);
    const userText = payload.lastUserInput || payload.prompt || "";

    const preSt = loadSessionState(sessionKey);
    const userSig = `${payload.invocationNum ?? ""}:${userText.slice(0, 200)}`;
    if (userText && preSt.lastUserTurnSig !== userSig) {
      preSt.lastUserTurnSig = userSig;
      preSt.queriedMemoryThisTurn = false;
      preSt.epilogueSentThisTurn = false;
      saveSessionState(sessionKey, preSt);
    }

    recordCapsuleMatter(
      sessionKey,
      {
        userQuote: userText,
        transcriptPath,
        seq: payload.initialNumSteps,
      },
      settings
    );

    if (userText.trim()) {
      appendActivityLog(resolved.projectRoot, "L4", {
        conversationId: rawCid,
        invocationNum: payload.invocationNum,
        userInput: userText,
      });
    }

    const injectMeta = { justCompacted: false };
    const mainInject = buildPreInvocationInjection({
      conversationId: sessionKey,
      cwd,
      workspacePaths,
      transcriptPath,
      platform,
      outMeta: injectMeta,
    });

    const curSt = loadSessionState(sessionKey);
    const epilogueRes = manifest
      ? renderEpilogueHook({
          userText,
          enabled: settings.epilogueHook !== false,
          queriedMemoryThisTurn: Boolean(curSt.queriedMemoryThisTurn),
          alreadySentThisTurn: Boolean(curSt.epilogueSentThisTurn),
          justCompacted: Boolean(injectMeta.justCompacted),
        })
      : null;

    if (epilogueRes) {
      curSt.epilogueSentThisTurn = true;
      saveSessionState(sessionKey, curSt);
    }

    const finalParts = [mainInject, epilogueRes?.text].filter(Boolean);
    appendDiag(
      settings.diagFile,
      `[${platform}] BeforeTurn cid=${rawCid.slice(0, 8)} mainLen=${mainInject ? mainInject.length : 0} epilogue=${epilogueRes ? epilogueRes.triggers.join(",") : "none"} compacted=${injectMeta.justCompacted}`
    );

    if (finalParts.length === 0) {
      return { ok: true, event: ev, injectText: null, injectSteps: [] };
    }
    const merged = finalParts.join("\n\n");
    return {
      ok: true,
      event: ev,
      injectText: merged,
      injectSteps: [{ systemMessage: { systemMessage: merged } }],
    };
  }

  if (ev === "BeforeTool") {
    const toolCall = payload.toolCall || { name: payload.toolName, args: payload.toolArgs };
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const settings = resolveEffectiveSettings(readManifest(resolved.projectRoot), null, platform);
    const guardEnabled =
      platform === "codex"
        ? settings.codexBlockPrinciplesExit2 !== false
        : platform === "opencode"
          ? settings.opencodeToolExecuteGuard !== false
          : true;
    const authWin = getPrincipleAuthStatus(resolved.projectRoot);
    const hit =
      guardEnabled && !authWin?.active
        ? isPrincipleWriteAttempt(resolved.projectRoot, cwd, toolCall.name, toolCall.args)
        : { matched: false };
    if (hit.matched) {
      recordToolUsage({
        platform,
        source: "hook:BeforeTool",
        tool: toolCall.name || "unknown",
        conversationId: rawCid,
        projectRoot: resolved.projectRoot || cwd,
        ok: true,
        blocked: true,
        summary: `原则防手滑拦截（${hit.channel || "file"}）：尝试修改 ${hit.targetName || "PRINCIPLES.md"}`,
      });
      return {
        ok: true,
        event: ev,
        decision: "force_ask",
        blocked: true,
        reason: `【项目台账安全防线】${hit.reason || "检测到尝试修改根本原则（PRINCIPLES.md），必须经由使用者本人确认。"}`,
      };
    }
    return { ok: true, event: ev, decision: "allow", blocked: false };
  }

  if (ev === "AfterTool") {
    const toolCall = payload.toolCall || { name: payload.toolName, args: payload.toolArgs };
    const toolName = String(toolCall.name || "");
    const args = toolCall.args || {};
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const manifest = readManifest(resolved.projectRoot);
    const settings = resolveEffectiveSettings(manifest, null, platform);
    const filePath = extractFilePathFromToolArgs(args);

    if (isMemoryQueryTool(toolName)) {
      markMemoryQueried(sessionKey);
    }

    if (payload.error) {
      recordCapsuleMatter(
        sessionKey,
        {
          errorText: `[${toolName}] ${payload.error}`,
          transcriptPath,
          seq: payload.stepIdx,
        },
        settings
      );
    }

    if (filePath) {
      const isMut = isFileMutationTool(toolName);
      appendActivityLog(resolved.projectRoot, "L2", {
        conversationId: rawCid,
        stepIdx: payload.stepIdx,
        tool: toolName,
        op: isMut ? "write" : "read",
        file: filePath,
      });
      if (isMut && !String(filePath).includes("-ledger-memory")) {
        markFileModified(sessionKey, filePath);
        recordCapsuleMatter(sessionKey, { changedFile: filePath, transcriptPath, seq: payload.stepIdx }, settings);
      }
    }

    appendActivityLog(resolved.projectRoot, "L3", {
      conversationId: rawCid,
      stepIdx: payload.stepIdx,
      tool: toolName,
      error: payload.error || undefined,
    });

    recordToolUsage({
      platform,
      source: "hook:AfterTool",
      tool: toolName || "unknown",
      conversationId: rawCid,
      projectRoot: resolved.projectRoot,
      ok: !payload.error,
      blocked: false,
      error: payload.error || null,
      summary: filePath ? `操作文件 ${path.basename(String(filePath))}` : "",
    });

    if (toolName.includes("ledger_write") || toolName.includes("ledger_log_write")) {
      markLedgerProgress(sessionKey, { kind: "write" });
    } else if (toolName.includes("ledger_triage")) {
      markLedgerProgress(sessionKey, { kind: "triage" });
    }

    return { ok: true, event: ev };
  }

  if (ev === "BeforeCompact") {
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const manifest = readManifest(resolved.projectRoot);
    if (!manifest) return { ok: true, event: ev, skipped: true };
    const settings = resolveEffectiveSettings(manifest, null, platform);
    if (platform === "codex" && settings.codexPreCompactSolidify === false) {
      return { ok: true, event: ev, skipped: true, reason: "disabled_by_codex_setting" };
    }
    const gate = evaluateCompactionGate(sessionKey, settings);
    const outcome = runHighFidelityCompaction({
      projectRoot: resolved.projectRoot,
      conversationId: sessionKey,
      source: `${platform}:pre-compact`,
      force: true,
      transcriptPath,
      tokensBefore: payload.tokensBefore || 0,
      tokensLimit: payload.tokensLimit || settings.compactionLimitTokens || 0,
    });
    return { ok: true, event: ev, gate, outcome };
  }

  if (ev === "AfterCompact") {
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const settings = resolveEffectiveSettings(readManifest(resolved.projectRoot), null, platform);
    if (platform === "codex" && settings.codexPostCompactReinject === false) {
      return { ok: true, event: ev, injectText: null, injectSteps: [], skipped: true };
    }
    const injectMeta = { justCompacted: true };
    const text = buildPreInvocationInjection({
      conversationId: sessionKey,
      cwd,
      workspacePaths,
      transcriptPath,
      platform,
      outMeta: injectMeta,
    });
    return {
      ok: true,
      event: ev,
      injectText: text || null,
      injectSteps: text ? [{ systemMessage: { systemMessage: text } }] : [],
    };
  }

  if (ev === "TurnStop") {
    const resolved = resolveProjectRoot({ cwd, conversationId: sessionKey, platform });
    const manifest = readManifest(resolved.projectRoot);
    if (!manifest) return { ok: true, event: ev, decision: "stop" };
    const settings = resolveEffectiveSettings(manifest, null, platform);
    const st = loadSessionState(sessionKey);
    const shouldRecover =
      settings.stopRecoveryGate &&
      !payload.continuationActive &&
      (payload.terminationReason === "NO_TOOL_CALL" || !payload.terminationReason) &&
      st.turnOwed &&
      st.touchedFilesThisTurn.length > 0;

    appendDiag(
      settings.diagFile,
      `[${platform}] TurnStop cid=${rawCid.slice(0, 8)} recover=${shouldRecover} owed=${st.turnOwed} files=${st.touchedFilesThisTurn.length}`
    );

    if (shouldRecover) {
      recordToolUsage({
        platform,
        source: "hook:TurnStop",
        tool: "StopRecoveryGate",
        conversationId: rawCid,
        projectRoot: resolved.projectRoot,
        ok: true,
        blocked: true,
        summary: `Stop 强追回：改过 ${st.touchedFilesThisTurn.length} 个文件未更新台账`,
      });
      return {
        ok: true,
        event: ev,
        decision: "continue",
        reason: `【项目台账 · Stop 强追回】本回合修改了 ${st.touchedFilesThisTurn.length} 个工作区文件但尚未更新台账，请调用 ledger_write 与 ledger_log_write 完成落盘后再结束。`,
      };
    }
    return { ok: true, event: ev, decision: "stop" };
  }

  return { ok: true, event: ev, unhandled: true };
}
