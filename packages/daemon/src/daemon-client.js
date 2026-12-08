/**
 * 本地按需自启 Daemon 客户端（供各平台插件 / Hook / stdio 桥接器使用）
 *
 * 特性：
 * - 读取 ~/.ledger-memory/daemon.json 获取当前运行的 port 与 Bearer Token
 * - 若未启动或进程已死：通过跨进程文件锁单实例自动后台拉起 Daemon，毫秒级轮询就绪
 * - 若因沙箱/权限极端情况无法启动或连通：返回 { ok: false, fallback: true } 供调用方优雅降级直调内置 Core
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getLedgerMemoryHome, readJsonSafe, withFileLock } from "@ledger-memory/core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DAEMON_STATE_FILENAME = "daemon.json";

export function daemonStateFilePath() {
  return path.join(getLedgerMemoryHome(), DAEMON_STATE_FILENAME);
}

export function readDaemonState() {
  const st = readJsonSafe(daemonStateFilePath(), null);
  if (!st || !st.port || !st.token) return null;
  return st;
}

/** 轻量本地 HTTP JSON 请求（零第三方依赖，强超时控制） */
export function localHttpRequest({
  port,
  method = "GET",
  urlPath = "/health",
  token = null,
  body = null,
  timeoutMs = 1500,
}) {
  return new Promise((resolve) => {
    const payloadStr = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Host: `127.0.0.1:${port}`,
      Accept: "application/json",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payloadStr !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payloadStr);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          chunks += d;
        });
        res.on("end", () => {
          try {
            const data = chunks ? JSON.parse(chunks) : null;
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
          } catch {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: chunks });
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
    req.on("error", (err) => {
      resolve({ ok: false, error: String(err?.message || err) });
    });

    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

/** 检测 Daemon 是否存活健康 */
export async function checkDaemonHealth(state = null, timeoutMs = 450) {
  const st = state || readDaemonState();
  if (!st?.port) return { running: false, state: null };
  const res = await localHttpRequest({ port: st.port, urlPath: "/health", timeoutMs });
  if (res.ok && res.data?.ok) {
    return { running: true, state: st, health: res.data };
  }
  return { running: false, state: st };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 确保本地 Daemon 处于运行态；若未运行则单实例后台按需拉起并等待就绪
 */
export async function ensureDaemonRunning({
  cliScriptPath = path.resolve(__dirname, "../bin/ledger-memory.mjs"),
  waitTimeoutMs = 3500,
  autoSpawn = true,
} = {}) {
  const existing = await checkDaemonHealth(null, 400);
  if (existing.running) {
    return { ok: true, spawned: false, state: existing.state, health: existing.health };
  }

  if (!autoSpawn || !fs.existsSync(cliScriptPath)) {
    return { ok: false, fallback: true, error: "daemon_not_running" };
  }

  // 使用跨进程文件锁避免多 Agent 并发拉起多个重复 Daemon
  let spawned = false;
  withFileLock("daemon-spawn", () => {
    const st = readDaemonState();
    // 若锁内发现已有新鲜启动记录（<3s），不再重复拉起
    if (st?.startedAtMs && Date.now() - st.startedAtMs < 3000) {
      return;
    }
    try {
      const child = spawn(process.execPath, [cliScriptPath, "serve", "--background"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env },
      });
      child.unref();
      spawned = true;
    } catch {
      spawned = false;
    }
  });

  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(100);
    const check = await checkDaemonHealth(null, 350);
    if (check.running) {
      return { ok: true, spawned, state: check.state, health: check.health };
    }
  }

  return { ok: false, fallback: true, spawned, error: "daemon_start_timeout" };
}

/** 向本地 Daemon 派发标准化 Hook 事件（带自动拉起与降级信号） */
export async function dispatchHookViaDaemon(eventName, payload = {}, opts = {}) {
  const ensured = await ensureDaemonRunning({
    autoSpawn: opts.autoSpawn !== false,
    waitTimeoutMs: opts.waitTimeoutMs || 1800,
    cliScriptPath: opts.cliScriptPath,
  });
  if (!ensured.ok || !ensured.state) {
    return { ok: false, fallback: true, error: ensured.error || "daemon_unavailable" };
  }
  const res = await localHttpRequest({
    port: ensured.state.port,
    method: "POST",
    urlPath: "/api/hooks/dispatch",
    token: ensured.state.token,
    body: { event: eventName, payload },
    timeoutMs: opts.requestTimeoutMs || 3500,
  });
  if (!res.ok || !res.data) {
    return { ok: false, fallback: true, error: res.error || `http_${res.status}` };
  }
  return { ok: true, fallback: false, result: res.data };
}
