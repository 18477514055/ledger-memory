#!/usr/bin/env node
/**
 * Ledger Memory 无头 CLI（支持 Windows / Linux / SSH / WSL 服务器全功能操控）
 *
 * 子命令：
 *   serve [--port=N] [--idle=M]  前台运行 Daemon（供按需自启或 systemd/pm2 使用）
 *   start                        后台按需启动 Daemon 并输出端点信息
 *   stop                         优雅停止正在运行的本地 Daemon
 *   restart                      重启本地 Daemon
 *   status                       查询本地 Daemon 健康状态、端口、数据目录与已知项目数
 *   discover [--adopt]           扫描本机已安装的各平台插件（DSH/AGY/Codex/OpenCode/Pi），可选自动纳管
 *   board                        打印带令牌的本地 Web 看板/管理面板地址
 */
import { listKnownProjects, getLedgerMemoryHome } from "@ledger-memory/core";
import {
  autoAdoptPreExistingPlugins,
  checkDaemonHealth,
  discoverAllLocalPlugins,
  ensureDaemonRunning,
  localHttpRequest,
  readDaemonState,
  startDaemon,
} from "../src/index.js";

function parseFlag(prefix, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const cmd = process.argv[2] || "status";

if (cmd === "serve") {
  const preferredPort = Number(parseFlag("--port=", "0")) || undefined;
  const idleExitMinutes = parseFlag("--idle=", null);
  const inst = await startDaemon({
    preferredPort,
    idleExitMinutes: idleExitMinutes !== null ? Number(idleExitMinutes) : undefined,
    autoAdoptOnStart: false,
  });

  if (!process.argv.includes("--background")) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          pid: process.pid,
          port: inst.port,
          webUi: `http://127.0.0.1:${inst.port}/?token=${inst.token}`,
          mcp: inst.state.endpoints.mcp,
          dataDir: getLedgerMemoryHome(),
        },
        null,
        2
      )
    );
  }

  const graceful = async () => {
    await inst.stop();
    process.exit(0);
  };
  process.on("SIGINT", graceful);
  process.on("SIGTERM", graceful);
} else if (cmd === "start") {
  const res = await ensureDaemonRunning({ autoSpawn: true, waitTimeoutMs: 5000 });
  if (!res.ok) {
    console.error("❌ 启动本地 Daemon 失败:", res.error);
    process.exit(1);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        spawned: res.spawned,
        pid: res.state.pid,
        port: res.state.port,
        mcp: res.state.endpoints.mcp,
        webUi: `http://127.0.0.1:${res.state.port}/?token=${res.state.token}`,
      },
      null,
      2
    )
  );
} else if (cmd === "stop") {
  const st = readDaemonState();
  if (!st) {
    console.log(JSON.stringify({ ok: true, message: "本地 Daemon 未在运行。" }));
    process.exit(0);
  }
  const r = await localHttpRequest({
    port: st.port,
    method: "POST",
    urlPath: "/api/daemon/shutdown",
    token: st.token,
    timeoutMs: 2000,
  });
  console.log(JSON.stringify({ ok: true, stopped: r.ok, pid: st.pid, port: st.port }));
} else if (cmd === "restart") {
  const st = readDaemonState();
  if (st) {
    await localHttpRequest({
      port: st.port,
      method: "POST",
      urlPath: "/api/daemon/shutdown",
      token: st.token,
      timeoutMs: 1500,
    });
    await new Promise((r) => setTimeout(r, 300));
  }
  const res = await ensureDaemonRunning({ autoSpawn: true, waitTimeoutMs: 5000 });
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === "status") {
  const health = await checkDaemonHealth(null, 600);
  const projects = listKnownProjects();
  console.log(
    JSON.stringify(
      {
        running: health.running,
        dataDir: getLedgerMemoryHome(),
        knownProjects: projects.length,
        ...(health.running
          ? {
              pid: health.state.pid,
              port: health.state.port,
              version: health.health?.version,
              uptimeSec: health.health?.uptimeSec,
              mcpEndpoint: health.state.endpoints.mcp,
            }
          : {}),
      },
      null,
      2
    )
  );
} else if (cmd === "discover") {
  const autoAdopt = process.argv.includes("--adopt");
  const out = autoAdopt ? autoAdoptPreExistingPlugins() : discoverAllLocalPlugins();
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "board") {
  const res = await ensureDaemonRunning({ autoSpawn: true, waitTimeoutMs: 5000 });
  if (!res.ok) {
    console.error("❌ 无法启动 Daemon:", res.error);
    process.exit(1);
  }
  const url = `http://127.0.0.1:${res.state.port}/?token=${res.state.token}`;
  console.log(url);
} else {
  console.log("用法: ledger-memory <serve|start|stop|restart|status|discover [--adopt]|board>");
}
