#!/usr/bin/env node
/**
 * 极轻量 Stdio MCP 桥接器（兼容所有仅支持 stdio 传输的 Coding Agent）
 *
 * 工作方式：
 * 1. 启动时异步非阻塞按需拉起本地 Daemon（保证 Web 看板、插件中心与多 Agent 全局态同步就绪）；
 * 2. 通过标准 StdioServerTransport 暴露完整 23+ MCP 工具，直接共享 ~/.ledger-memory/ 统一状态与文件锁；
 * 3. 即使极端沙箱禁止监听本地端口，依然 100% 离线降级为内置 @ledger-memory/core 正常运行，绝不中断对话！
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CORE_VERSION } from "@ledger-memory/core";
import { createLedgerMcpServer } from "../src/mcp-factory.js";
import { ensureDaemonRunning } from "../src/daemon-client.js";

// 异步尝试按需拉起 Daemon（绝不阻塞 stdio 握手）
if (process.env.LEDGER_NO_AUTO_DAEMON !== "1") {
  ensureDaemonRunning({ autoSpawn: true, waitTimeoutMs: 1200 }).catch(() => {});
}

// 纯终端宿主（如 Codex CLI）默认仅暴露 23 个标准模型工具（含 ledger_propose_principle 与 ledger_principles_access），
// 裁剪掉 17 个需要侧边栏 UI 才能用的 app_* 按钮工具，减少模型干扰并防止误调。
const includeAppTools = process.env.LEDGER_INCLUDE_APP_TOOLS === "1";

const server = createLedgerMcpServer({
  serverName: process.env.LEDGER_MCP_SERVER_NAME || "ledger-memory",
  version: CORE_VERSION,
  includeAppTools,
});
const transport = new StdioServerTransport();
await server.connect(transport);
