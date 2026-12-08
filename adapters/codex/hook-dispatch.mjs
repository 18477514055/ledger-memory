#!/usr/bin/env node
/**
 * Codex CLI 生命周期 Hook 统一分发器（codex-ledger-memory v3.0.0）
 *
 * 协议对齐：
 * - stdin 接收 Codex 事件 JSON
 * - 优先毫秒级调用本地 Daemon (/api/hooks/dispatch, platform="codex")
 * - Daemon 不可达时无缝降级为内置 @ledger-memory/core（离线零阻塞）
 * - PreToolUse 命中写 PRINCIPLES.md 时输出 stderr 并以 exit code 2 物理阻断！
 */
import fs from "node:fs";
import { dispatchUnifiedHook, dispatchHookViaDaemon } from "../../packages/daemon/src/index.js";

function readStdin() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function getEventArg() {
  const flag = process.argv.find((a) => a.startsWith("--event="));
  return flag ? flag.slice("--event=".length) : "";
}

export async function runCodexHook(eventName, payload = {}) {
  const enriched = {
    ...payload,
    platform: "codex",
    conversationId: payload.session_id || payload.sessionId || payload.conversationId || "codex-default",
    cwd: payload.cwd || process.cwd(),
    lastUserInput: payload.prompt || payload.user_prompt || payload.lastUserInput || "",
    toolCall: payload.toolCall || {
      name: payload.tool_name || payload.toolName || "",
      args: payload.tool_input || payload.toolArgs || {},
    },
  };

  let res = null;
  if (process.env.LEDGER_NO_DAEMON_BRIDGE !== "1") {
    const via = await dispatchHookViaDaemon(eventName, enriched, { autoSpawn: false, requestTimeoutMs: 900 });
    if (via.ok && via.result) res = via.result;
  }
  if (!res) {
    res = dispatchUnifiedHook(eventName, enriched);
  }
  return res;
}

if (process.argv[1] && process.argv[1].endsWith("hook-dispatch.mjs")) {
  try {
    const ev = getEventArg();
    const payload = readStdin();
    const res = await runCodexHook(ev, payload);

    // Codex CLI 物理阻断约定：PreToolUse 拦截退出码 2 + stderr 说明
    if (ev === "PreToolUse" && (res?.blocked || res?.decision === "force_ask")) {
      process.stderr.write((res.reason || "【项目台账安全防线】禁止擅自修改 PRINCIPLES.md") + "\n");
      process.exit(2);
    }

    if (res?.injectText) {
      process.stdout.write(res.injectText + "\n");
    } else if (ev === "Stop" && res?.decision === "continue" && res?.reason) {
      process.stdout.write(JSON.stringify({ decision: "block", reason: res.reason }));
    }
  } catch {
    // 绝不抛未捕获异常阻塞 Codex 主循环
    process.exit(0);
  }
}
