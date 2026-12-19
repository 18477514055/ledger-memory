#!/usr/bin/env node
/** Codex CLI command hooks: stdin 一份事件；stdout 至多一份该事件允许的 JSON。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getLedgerMemoryHome, hookToolFailure, hookToolSkipped, shaHex } from "../../packages/core/src/index.js";
import { dispatchUnifiedHook, dispatchHookViaDaemon, isPlatformEnabled } from "../../packages/daemon/src/index.js";

const contextEvents = new Set(["SessionStart", "SubagentStart", "UserPromptSubmit", "PostToolUse"]);
const stopEvents = new Set(["Stop", "SubagentStop"]);

export function normalizeCodexInput(ev, payload) {
  const cwd = payload.cwd || process.cwd();
  const transcriptPath = payload.agent_transcript_path || payload.transcript_path || payload.transcriptPath || null;
  // 子代理与主线程共享 session_id；其 agent_id 才是各自的 thread id。
  const conversationId = payload.agent_id || payload.session_id || payload.sessionId || payload.conversationId ||
    `anonymous-${shaHex(transcriptPath || cwd)}`;
  const userMessage = ev === "UserPromptSubmit"
    ? payload.prompt || payload.user_prompt || payload.userMessage || payload.lastUserInput || "" : "";
  const input = {
    platform: "codex", conversationId, cwd, transcriptPath, userMessage,
    workspacePaths: payload.workspace_roots || payload.workspacePaths || [],
    turnId: payload.turn_id ?? payload.turnId, invocationNum: payload.invocationNum,
    stepIdx: payload.stepIdx, initialNumSteps: payload.initialNumSteps,
    trigger: payload.trigger, tokensBefore: payload.tokensBefore,
    continuationActive: Boolean(payload.stop_hook_active || payload.continuationActive),
    terminationReason: payload.terminationReason, error: payload.error,
  };
  if (ev === "PreToolUse" || ev === "PostToolUse") {
    const name = payload.tool_name || payload.toolName || payload.toolCall?.name || "";
    let args = payload.tool_input ?? payload.toolArgs ?? payload.toolCall?.args ?? {};
    // 0.179 原生 apply_patch 形如 {command:"*** Begin Patch..."}，并不是 path 或 patch。
    if (name === "apply_patch") {
      const patch = typeof args === "string" ? args : args.command ?? args.patch ?? args.input;
      if (typeof patch === "string") args = { patch };
    }
    input.toolCall = { name, args };
    if (ev === "PostToolUse") {
      // 不向 daemon 复制整份工具结果（可能含图片、私密内容）。
      input.error = hookToolFailure(payload);
      input.preview = hookToolSkipped(payload);
      input.changedFiles = payload.changedFiles;
    }
  }
  if (ev === "PostModelRequest") input.outputTokens = payload.token_usage?.output_tokens;
  return input;
}

async function dispatch(event, input) {
  if (process.env.LEDGER_NO_DAEMON_BRIDGE !== "1") {
    try {
      const via = await dispatchHookViaDaemon("HookLifecycleV5", { ...input, hookEventName: event },
        { autoSpawn: false, requestTimeoutMs: 1500 });
      if (via.ok && via.result?.hookProtocol === 5 && !via.result.unhandled) return via.result;
    } catch { /* 离线、旧 daemon 或传输失败：使用同一份本地 Core。 */ }
  }
  return dispatchUnifiedHook(event, input);
}

// PostCompact 的 stdout 只支持通用状态字段。仅存待恢复标记，绝不在无注入通道时
// 调用会推进指纹的 AfterCompact，也不把台账正文复制到临时文件。
function markerFor(input) {
  return path.join(getLedgerMemoryHome(), `codex-compact-${shaHex(JSON.stringify([input.conversationId, input.cwd]))}.pending`);
}
function takeMarker(file) {
  try { fs.unlinkSync(file); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

export async function runCodexHook(eventName, payload = {}) {
  const ev = eventName || payload.hook_event_name;
  const input = normalizeCodexInput(ev, payload);
  if (ev === "PostModelRequest" && (payload.kind !== "sampling" || payload.status !== "completed" ||
      !Number.isSafeInteger(input.outputTokens) || input.outputTokens <= 0)) return { ok: true, skipped: true };
  if (ev === "PostCompact") {
    if (!isPlatformEnabled("codex")) return { ok: true, bypassed: true };
    fs.writeFileSync(markerFor(input), "", { mode: 0o600 });
    return { ok: true, event: ev, deferred: true };
  }
  if (!contextEvents.has(ev)) return dispatch(stopEvents.has(ev) ? "Stop" : ev, input);

  const marker = markerFor(input);
  const pending = takeMarker(marker) || (ev === "SessionStart" && payload.source === "compact");
  const pieces = [];
  let result;
  if (pending) {
    try {
      result = await dispatch("PostCompact", input);
      if (result.injectText) pieces.push(result.injectText);
    } catch (error) {
      fs.writeFileSync(marker, "", { mode: 0o600 });
      throw error;
    }
  }
  if (ev === "PostToolUse") {
    result = await dispatch(ev, input);
    // PreModelRequest 是只读观察事件。工具执行后在下一次推理前用可注入的 PostToolUse
    // 补增量，不伪造新用户轮次，也不把工具内容当作用户原话。
    if (!pending && !result.bypassed) {
      const sync = await dispatch("BeforeTurn", { ...input, toolCall: undefined, error: undefined });
      if (sync.injectText) pieces.push(sync.injectText);
    }
  } else if (!pending || ev === "UserPromptSubmit") {
    result = await dispatch(ev === "SubagentStart" ? "SessionStart" : ev, input);
    if (result.injectText) pieces.push(result.injectText);
  }
  return { ...result, injectText: pieces.join("\n\n") || null };
}

export function codexOutput(ev, payload, res) {
  if (contextEvents.has(ev) && res.injectText) {
    return { hookSpecificOutput: { hookEventName: ev, additionalContext: res.injectText } };
  }
  if (stopEvents.has(ev) && !payload.stop_hook_active && res.decision === "continue" && res.reason) {
    return { decision: "block", reason: res.reason };
  }
  if (ev === "PreCompact" && res.gate?.allowed === false) {
    // 自动压缩时可能已经没有发起工具调用的空间，禁止形成“压缩被拒→重试”循环。
    return payload.trigger === "manual" ? { continue: false, stopReason: res.gate.reason }
      : { systemMessage: `自动压缩已预固化，请在恢复后补记。${res.gate.missing.join("；")}` };
  }
  return null;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ev = process.argv.find((a) => a.startsWith("--event="))?.slice(8);
  try {
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    ev ||= payload.hook_event_name;
    if (!ev || (payload.hook_event_name && payload.hook_event_name !== ev)) throw new Error("event mismatch");
    const res = await runCodexHook(ev, payload);
    if (ev === "PreToolUse" && (res.blocked || res.decision === "force_ask")) {
      process.stderr.write((res.reason || "项目台账：禁止直接修改 PRINCIPLES.md") + "\n");
      process.exitCode = 2;
    } else {
      const out = codexOutput(ev, payload, res);
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    }
  } catch {
    process.stderr.write("Ledger Memory：Codex 事件解析或分发失败，请检查钩子与本地运行时。\n");
    process.exitCode = ev === "PreToolUse" ? 2 : 1;
  }
}
