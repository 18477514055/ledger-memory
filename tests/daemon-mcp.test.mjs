/**
 * @ledger-memory/daemon 端到端测试：
 * - 127.0.0.1 监听 + 端口冲突自动递增 + daemon.json 落盘
 * - Bearer Token 防 CSRF + Host 防 DNS Rebinding
 * - 官方 Streamable HTTP MCP 客户端端到端握手与工具调用
 * - 极轻量 Stdio 桥接器端到端握手
 * - 标准化 Hook HTTP API（含原则物理阻断）与 Web UI 令牌隔离
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-daemon-home-"));
const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "lm-daemon-proj-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";

const { startDaemon, localHttpRequest, daemonStateFilePath } = await import("../packages/daemon/src/index.js");

// 先故意占一个端口验证自动顺延
const blocker = http.createServer((_req, res) => res.end("occupied"));
await new Promise((r) => blocker.listen(0, "127.0.0.1", r));
const blockedPort = blocker.address().port;

let daemon = null;
try {
  daemon = await startDaemon({ preferredPort: blockedPort, idleExitMinutes: 0 });
  assert.ok(daemon.port > blockedPort, `端口冲突时应自动顺延 (${daemon.port} > ${blockedPort})`);
  assert.ok(fs.existsSync(daemonStateFilePath()), "应原子写入 ~/.ledger-memory/daemon.json");

  // 1. /health 只读开放且绝不泄露 token
  const health = await localHttpRequest({ port: daemon.port, urlPath: "/health" });
  assert.equal(health.ok, true);
  assert.equal(health.data.ok, true);
  assert.ok(!JSON.stringify(health.data).includes(daemon.token), "/health 严禁泄露 Bearer Token");

  // 2. 无 Token 调受保护接口必返 401
  const noAuth = await localHttpRequest({ port: daemon.port, urlPath: "/api/bootstrap" });
  assert.equal(noAuth.status, 401);
  const noAuthHook = await localHttpRequest({
    port: daemon.port,
    method: "POST",
    urlPath: "/api/hooks/dispatch",
    body: { event: "SessionStart", payload: {} },
  });
  assert.equal(noAuthHook.status, 401);

  // 3. 伪造 Host（模拟 DNS Rebinding）必返 403
  const badHostStatus = await new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: daemon.port,
        path: "/health",
        headers: { Host: "evil.attacker.com" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.end();
  });
  assert.equal(badHostStatus, 403, "非法 Host 头必须返回 403");

  // 4. Web UI 静态页令牌防泄露与 HttpOnly Cookie 换发校验
  const uiNoTok = await localHttpRequest({ port: daemon.port, urlPath: "/" });
  assert.equal(uiNoTok.status, 200);
  assert.ok(!uiNoTok.text.includes(daemon.token), "访问 / 静态 HTML 绝不得内联裸露 token");
  const uiWithTok = await localHttpRequest({ port: daemon.port, urlPath: `/?token=${daemon.token}` });
  assert.equal(uiWithTok.status, 302, "携带合法 /?token=... 应换发 HttpOnly Cookie 并 302 清除地址栏明文");

  // 5. 官方 Streamable HTTP MCP 客户端端到端握手 + 工具真调
  const mcpClient = new Client({ name: "test-streamable-client", version: "1.0.0" });
  const httpTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.port}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${daemon.token}` },
    },
  });
  await mcpClient.connect(httpTransport);
  const toolList = await mcpClient.listTools();
  assert.ok(toolList.tools.length >= 43, `Streamable HTTP MCP 应暴露 43+ 工具，实际 ${toolList.tools.length}`);

  const initRes = await mcpClient.callTool({
    name: "ledger_init",
    arguments: { projectRoot: tmpProj },
  });
  assert.ok(!initRes.isError);
  assert.ok(fs.existsSync(path.join(tmpProj, ".ledger-memory.json")), "经 Streamable HTTP 初始化默认应生成 V4 项目");

  const writeRes = await mcpClient.callTool({
    name: "ledger_write",
    arguments: {
      projectRoot: tmpProj,
      target: "active",
      mode: "append",
      content: "- 通过 Streamable HTTP MCP 写入测试行",
      summary: "HTTP MCP 联调",
      conversationId: "http-cid-1",
    },
  });
  assert.ok(!writeRes.isError);
  await mcpClient.close();

  // 6. 标准化 Hook HTTP API（含 BeforeTool 拦截 PRINCIPLES.md + SessionStart 注入）
  const beforeToolBlock = await localHttpRequest({
    port: daemon.port,
    method: "POST",
    urlPath: "/api/hooks/dispatch",
    token: daemon.token,
    body: {
      event: "BeforeTool",
      payload: {
        platform: "antigravity",
        toolCall: { name: "write_file", args: { Path: path.join(tmpProj, "PRINCIPLES.md") } },
      },
    },
  });
  assert.equal(beforeToolBlock.ok, true);
  assert.equal(beforeToolBlock.data.decision, "force_ask");
  assert.equal(beforeToolBlock.data.blocked, true);

  const sessionStart = await localHttpRequest({
    port: daemon.port,
    method: "POST",
    urlPath: "/api/hooks/dispatch",
    token: daemon.token,
    body: {
      event: "SessionStart",
      payload: { platform: "codex", conversationId: "codex-s1", cwd: tmpProj },
    },
  });
  assert.equal(sessionStart.ok, true);
  assert.ok(sessionStart.data.injectText.includes("通过 Streamable HTTP MCP 写入测试行"));

  // 7. Stdio 桥接器端到端握手（验证离线/纯 stdio 客户端兼容）
  const bridgePath = path.resolve(__dirname, "../packages/daemon/bin/ledger-stdio-bridge.mjs");
  const stdioClient = new Client({ name: "test-stdio-client", version: "1.0.0" });
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [bridgePath],
    env: {
      ...process.env,
      LEDGER_MEMORY_HOME: tmpHome,
      LEDGER_MEMORY_ISOLATE_LEGACY: "1",
      LEDGER_NO_AUTO_DAEMON: "1",
    },
  });
  await stdioClient.connect(stdioTransport);
  const stdioTools = await stdioClient.listTools();
  assert.equal(stdioTools.tools.length, 25, `纯终端 Stdio 桥接器默认应暴露 25 个标准模型工具，实际 ${stdioTools.tools.length}`);
  assert.ok(stdioTools.tools.some((t) => t.name === "ledger_map"));
  assert.ok(stdioTools.tools.some((t) => t.name === "ledger_opinions"));
  assert.ok(!stdioTools.tools.some((t) => t.name === "app_principles_decide"));
  const stRes = await stdioClient.callTool({ name: "ledger_status", arguments: { projectRoot: tmpProj } });
  assert.ok(!stRes.isError);
  assert.equal(stRes.structuredContent.protocolVersion, 4);
  const mapRes = await stdioClient.callTool({ name: "ledger_map", arguments: { projectRoot: tmpProj, op: "overview" } });
  assert.ok(!mapRes.isError, `ledger_map overview 失败: ${JSON.stringify(mapRes)}`);
  assert.equal(mapRes.structuredContent.ok, true);
  const opRes = await stdioClient.callTool({ name: "ledger_opinions", arguments: { projectRoot: tmpProj, op: "list", status: "all" } });
  assert.ok(!opRes.isError);
  assert.equal(opRes.structuredContent.ok, true);
  await stdioClient.close();

  console.log("✅ [PASS] daemon-mcp.test.mjs 全绿通过（自动顺延端口/Bearer+Cookie/Host+Origin防护/Streamable HTTP MCP 43工具/Stdio 25标准工具+地图+意见/Hook API）");
} finally {
  if (daemon) await daemon.stop();
  blocker.close();
  fs.rmSync(tmpProj, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
