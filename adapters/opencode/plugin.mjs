/**
 * OpenCode 原生项目台账插件（opencode-ledger-memory）
 *
 * 零外部运行时依赖：优先桥接本机 Daemon HTTP `/api/hooks/dispatch`，离线或失败时自动回落内置 Core。
 * 挂载生命周期：
 * - tool.execute.before：物理拦截未授权修改 PRINCIPLES.md（直接 throw Error）
 * - tool.execute.after：采集文件变更、工具错误、记忆查询与台账进度
 * - experimental.chat.system.transform：向 output.system 追加开局/增量/压后恢复上下文（空转零注入、防重）
 * - experimental.session.compacting：调用 BeforeCompact 预固化逐字胶囊并追加恢复重点
 * - event：监听 session.created / session.compacted / session.idle
 */
import http from "node:http";
import path from "node:path";
import {
  dispatchHookLifecycle,
  getLedgerMemoryHome,
  hookToolFailure,
  hookToolSkipped,
  readJsonSafe,
  shaHex,
} from "../../packages/core/src/index.js";

const PLATFORM = "opencode";
const MAX_CALL_CACHE = 256;

function isPlatformEnabled(platformId = PLATFORM) {
  const st = readJsonSafe(path.join(getLedgerMemoryHome(), "platform-state.json"), null);
  if (st?.enabled && platformId in st.enabled) return Boolean(st.enabled[platformId]);
  return true;
}

function readDaemonState() {
  const st = readJsonSafe(path.join(getLedgerMemoryHome(), "daemon.json"), null);
  if (!st || !st.port || !st.token) return null;
  return st;
}

function postDaemonHook(event, payload, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const st = readDaemonState();
    if (!st) return resolve({ ok: false, fallback: true });
    const body = JSON.stringify({
      event: "HookLifecycleV5",
      payload: { ...payload, hookEventName: event, platform: PLATFORM },
    });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: st.port,
        path: "/api/hooks/dispatch",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${st.port}`,
          Authorization: `Bearer ${st.token}`,
          Accept: "application/json",
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          chunks += d;
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return resolve({ ok: false, fallback: true });
          }
          try {
            const data = chunks ? JSON.parse(chunks) : null;
            if (data && data.hookProtocol === 5 && !data.unhandled) {
              return resolve({ ok: true, result: data });
            }
          } catch {
            /* 响应解析失败，回落内置 Core */
          }
          resolve({ ok: false, fallback: true });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, fallback: true });
    });
    req.on("error", () => {
      resolve({ ok: false, fallback: true });
    });
    req.on("socket", (socket) => {
      socket.unref?.();
    });
    req.end(body);
  });
}

async function dispatchOpenCodeHook(event, payload = {}) {
  if (!isPlatformEnabled(PLATFORM)) {
    const decision = event === "BeforeTool" ? "allow" : event === "TurnStop" ? "stop" : undefined;
    return { ok: true, event, bypassed: true, blocked: false, decision, injectText: null };
  }
  const normalized = { ...payload, platform: PLATFORM };
  if (process.env.LEDGER_NO_DAEMON_BRIDGE !== "1") {
    try {
      const via = await postDaemonHook(event, normalized);
      if (via.ok && via.result) return via.result;
    } catch {
      /* Daemon 不可用或超时，自动回落内置 Core */
    }
  }
  return dispatchHookLifecycle(event, normalized);
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function normalizeToolArgs(toolName, rawArgs) {
  let args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  if (toolName === "apply_patch") {
    const patch = typeof rawArgs === "string" ? rawArgs : args.command ?? args.patch ?? args.input;
    if (typeof patch === "string") args = { ...args, patch };
  }
  return args;
}

export default async function ledgerMemoryOpenCodePlugin(ctx = {}) {
  const defaultCwd =
    firstNonEmpty(ctx?.directory, ctx?.worktree, ctx?.project?.worktree, ctx?.cwd) || process.cwd();
  const defaultSessionId =
    firstNonEmpty(ctx?.sessionID, ctx?.sessionId, ctx?.conversationId) ||
    `anonymous-${shaHex(defaultCwd)}`;

  const states = new Map();
  const callArgsCache = new Map();

  function getSessionState(sessionId) {
    if (!states.has(sessionId)) {
      states.set(sessionId, {
        opened: false,
        opening: null,
        pendingCompactRecovery: false,
        turn: 0,
        lastUserMessage: "",
      });
    }
    return states.get(sessionId);
  }

  function rememberCallArgs(callKey, toolName, toolArgs) {
    if (!callKey) return;
    if (callArgsCache.size >= MAX_CALL_CACHE) {
      const oldest = callArgsCache.keys().next().value;
      if (oldest !== undefined) callArgsCache.delete(oldest);
    }
    callArgsCache.set(callKey, { toolName, toolArgs });
  }

  function resolveMeta(input = {}, extra = {}) {
    const cwd = firstNonEmpty(input?.cwd, input?.directory, extra?.cwd, defaultCwd) || process.cwd();
    const sessionId =
      firstNonEmpty(
        input?.sessionID,
        input?.sessionId,
        input?.session_id,
        input?.conversationId,
        extra?.sessionID,
        extra?.sessionId,
        defaultSessionId
      ) || defaultSessionId;
    const workspacePaths = Array.isArray(input?.workspacePaths) && input.workspacePaths.length
      ? input.workspacePaths
      : [cwd];
    const transcriptPath = firstNonEmpty(input?.transcriptPath, input?.transcript_path) || null;
    return { conversationId: sessionId, cwd, workspacePaths, transcriptPath };
  }

  return {
    "tool.execute.before": async (input = {}, output = {}) => {
      if (!isPlatformEnabled(PLATFORM)) return;
      const meta = resolveMeta(input);
      const toolName = firstNonEmpty(input?.tool, input?.toolName, input?.tool_name);
      const rawArgs = output?.args ?? input?.args ?? input?.toolArgs ?? input?.tool_input ?? {};
      const toolArgs = normalizeToolArgs(toolName, rawArgs);
      const callId = firstNonEmpty(input?.callID, input?.callId, input?.id);
      if (callId) rememberCallArgs(`${meta.conversationId}:${callId}`, toolName, toolArgs);

      const res = await dispatchOpenCodeHook("BeforeTool", {
        ...meta,
        toolName,
        toolArgs,
      });
      if (res?.blocked || res?.decision === "force_ask") {
        throw new Error(res.reason || "【项目台账安全防线】禁止直接修改 PRINCIPLES.md");
      }
    },

    "tool.execute.after": async (input = {}, output = {}) => {
      if (!isPlatformEnabled(PLATFORM)) return;
      const meta = resolveMeta(input);
      const callId = firstNonEmpty(input?.callID, input?.callId, input?.id);
      const cacheKey = callId ? `${meta.conversationId}:${callId}` : "";
      const cached = cacheKey ? callArgsCache.get(cacheKey) : null;
      if (cacheKey) callArgsCache.delete(cacheKey);

      const toolName = firstNonEmpty(input?.tool, input?.toolName, input?.tool_name, cached?.toolName);
      const rawArgs = input?.args ?? output?.args ?? input?.toolArgs ?? cached?.toolArgs ?? {};
      const toolArgs = normalizeToolArgs(toolName, rawArgs);
      const error = hookToolFailure(output) || hookToolFailure(input);
      const preview = hookToolSkipped(output) || hookToolSkipped(input);
      const changedFiles = Array.isArray(output?.metadata?.changedFiles)
        ? output.metadata.changedFiles
        : Array.isArray(input?.changedFiles)
          ? input.changedFiles
          : undefined;

      await dispatchOpenCodeHook("AfterTool", {
        ...meta,
        toolName,
        toolArgs,
        toolResult: output,
        error,
        preview,
        changedFiles,
      });
    },

    "experimental.chat.system.transform": async (input = {}, output = {}) => {
      if (!isPlatformEnabled(PLATFORM)) return;
      if (!output || typeof output !== "object") return;
      if (!Array.isArray(output.system)) output.system = [];

      const meta = resolveMeta(input);
      const state = getSessionState(meta.conversationId);
      const userMessage = firstNonEmpty(
        input?.userMessage,
        input?.prompt,
        input?.lastUserInput,
        state.lastUserMessage
      );
      state.lastUserMessage = "";

      const pieces = [];
      const pushUnique = (text) => {
        const trimmed = typeof text === "string" ? text.trim() : "";
        if (trimmed && !pieces.includes(trimmed)) pieces.push(trimmed);
      };

      if (state.pendingCompactRecovery) {
        const res = await dispatchOpenCodeHook("AfterCompact", {
          ...meta,
          userMessage,
        });
        state.pendingCompactRecovery = false;
        state.opened = true;
        state.opening = null;
        pushUnique(res?.injectText);
      } else {
        if (!state.opened) {
          const startRes = await dispatchOpenCodeHook("SessionStart", meta);
          state.opened = true;
          pushUnique(startRes?.injectText);
        } else if (state.opening) {
          pushUnique(state.opening);
          state.opening = null;
        }
        const turnRes = await dispatchOpenCodeHook("BeforeTurn", {
          ...meta,
          userMessage,
          turnId: input?.turnId ?? input?.turn_id ?? ++state.turn,
        });
        pushUnique(turnRes?.injectText);
      }

      const combined = pieces.join("\n\n").trim();
      if (combined && !output.system.includes(combined)) {
        output.system.push(combined);
      }
    },

    "experimental.session.compacting": async (input = {}, output = {}) => {
      if (!isPlatformEnabled(PLATFORM)) return;
      const meta = resolveMeta(input);
      const res = await dispatchOpenCodeHook("BeforeCompact", {
        ...meta,
        tokensBefore: input?.tokensBefore,
        reason: input?.reason || "auto",
      });

      const brief = [res?.outcome?.compactFocusBrief, res?.outcome?.capsulePreview]
        .filter((s) => typeof s === "string" && s.trim())
        .join("\n\n")
        .trim();
      if (!brief || !output || typeof output !== "object") return;

      if (Array.isArray(output.context)) {
        if (!output.context.includes(brief)) output.context.push(brief);
      } else {
        const prev = typeof output.prompt === "string" ? output.prompt : "";
        if (!prev.includes(brief)) {
          output.prompt = prev ? `${prev}\n\n${brief}` : brief;
        }
      }
    },

    event: async (payload = {}) => {
      if (!isPlatformEnabled(PLATFORM)) return;
      const ev = payload?.event && typeof payload.event === "object" ? payload.event : payload;
      const type = String(ev?.type || "");
      const props = ev?.properties && typeof ev.properties === "object" ? ev.properties : ev || {};
      const sessionId =
        firstNonEmpty(
          props?.sessionID,
          props?.sessionId,
          props?.info?.id,
          props?.session?.id,
          props?.id,
          defaultSessionId
        ) || defaultSessionId;
      const meta = resolveMeta({ ...props, sessionID: sessionId });

      if (type === "session.created") {
        states.delete(sessionId);
        const state = getSessionState(sessionId);
        const res = await dispatchOpenCodeHook("SessionStart", meta);
        state.opened = true;
        state.opening = res?.injectText || null;
        return res;
      }

      if (type === "session.compacted") {
        const state = getSessionState(sessionId);
        state.pendingCompactRecovery = true;
        state.opening = null;
        return { ok: true, event: type, pendingCompactRecovery: true };
      }

      if (type === "session.idle") {
        return dispatchOpenCodeHook("TurnStop", { ...meta, fullyIdle: true });
      }

      if (type === "session.deleted") {
        states.delete(sessionId);
        return { ok: true, event: type, cleared: true };
      }

      if (type === "message.updated" && props?.info?.role === "user") {
        const text = firstNonEmpty(props?.info?.content, props?.text, props?.part?.text);
        if (text) getSessionState(sessionId).lastUserMessage = text;
      }
    },
  };
}

export const LedgerMemoryPlugin = ledgerMemoryOpenCodePlugin;
