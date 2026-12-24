/**
 * Ledger Memory 本地按需自启 Daemon HTTP 服务器
 *
 * 安全与网络架构：
 * 1. 仅监听 127.0.0.1（优先默认端口 39471 或设置 daemonPort，端口冲突自动递增最多 30 次）；
 * 2. 强 Host 校验（防 DNS Rebinding）：仅允许 127.0.0.1 / localhost；
 * 3. 启动生成 32 字节随机 hex Token，原子落盘 ~/.ledger-memory/daemon.json（pid/port/token/version/endpoints）；
 * 4. 所有写接口、原则审批、插件管理与敏感读接口强制校验 Bearer Token（或带签名的同源查询参数）；
 * 5. 同时暴露：
 *    - /health                   只读健康检查（绝不回显 token）
 *    - /mcp                      标准 Streamable HTTP MCP 端点（@modelcontextprotocol/sdk）
 *    - /api/hooks/dispatch       标准化跨平台 Hook HTTP API
 *    - /api/bootstrap            统一总览引导（项目聚合 + 插件自动发现摘要 + Daemon 态）
 *    - /api/board/*              统一看板后端 API（六类核心记忆 / 归档 / 胶囊交接 / 日志五视图 / 被压段 / 扩展 / V4迁移）
 *    - /api/principles/*         原则提案与授权窗口（高安全物理隔离）
 *    - /api/settings             全局与广播设置
 *    - /api/plugins/*            本地已安装插件自动发现、一键纳管、同步更新与备份回滚
 *    - /                         独立现代 Web 管理面板与统一台账看板（Electron 与浏览器共用）
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CORE_VERSION,
  PLATFORM_SETTING_PROFILES,
  boardActivityLogs,
  boardArchiveInventory,
  boardCapsulesAndHandoffsList,
  boardReadOnlyFile,
  boardShadowedIndex,
  broadcastSettingsToAll,
  decidePrincipleProposal,
  formatLocalTime,
  getDefaultSettings,
  getLedgerMemoryHome,
  getMemoryItemDetail,
  getPrincipleAuthStatus,
  getSettingSpecsForPlatform,
  getSettingsBroadcast,
  getWorkbenchBootstrap,
  grantPrincipleAuthWindow,
  listCoreMemoryItems,
  listKnownProjects,
  listPrincipleProposals,
  loadPanelSettings,
  loadPlatformSettings,
  manageExtensionFromBoard,
  migrateProjectLedger,
  recordSessionContext,
  registerKnownProject,
  resetPlatformSettings,
  saveOrPreviewMemoryItem,
  savePanelSettings,
  savePlatformSettings,
  writeJsonAtomic,
  getProjectMemoryMapOverview,
  expandProjectMapFile,
  queryProjectMemoryMap,
  diffProjectMemoryMap,
  collectProjectMapOccurrences,
  getProjectMapLockOwner,
  queryProjectMapAudit,
  relateProjectMap,
  registerProjectFreeNote,
  curateProjectMemoryMap,
  resolveProjectMapOrigin,
  listProjectOpinions,
  addProjectOpinion,
  updateProjectOpinion,
} from "@ledger-memory/core";
import { createLedgerMcpServer } from "./mcp-factory.js";
import { dispatchUnifiedHook } from "./hook-engine.js";
import {
  adoptDiscoveredPlugin,
  autoAdoptPreExistingPlugins,
  discoverAllLocalPlugins,
  rollbackPluginConfig,
  syncAntigravityPluginFromSource,
  togglePlatformService,
} from "./plugin-discovery.js";
import { exportToolUsageCsv, queryToolUsage, recordToolUsage } from "./audit-stream.js";
import { checkUpdates, getEcosystemInfo } from "./ecosystem.js";
import { daemonStateFilePath } from "./daemon-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_DIR = path.join(__dirname, "web-ui");
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function isAllowedHostHeader(host = "") {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h);
}

function isAllowedOriginHeader(origin) {
  if (!origin) return true;
  try {
    const u = new URL(String(origin));
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader = "") {
  const out = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractToken(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const xTok = req.headers["x-ledger-token"];
  if (typeof xTok === "string" && xTok.trim()) return xTok.trim();
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.ledger_session) return cookies.ledger_session.trim();
  return "";
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (buf) => {
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 8 MiB 上限"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

const WEB_UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

function serveStaticFile(res, relFile) {
  const safeRel = relFile === "/" || !relFile ? "index.html" : relFile.replace(/^\/+/, "");
  if (safeRel.includes("..")) {
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  }
  const full = path.join(WEB_UI_DIR, safeRel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return sendJson(res, 404, { ok: false, error: "Not Found" });
  }
  const ext = path.extname(full).toLowerCase();
  const mime =
    ext === ".html"
      ? "text/html; charset=utf-8"
      : ext === ".js" || ext === ".mjs"
        ? "application/javascript; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".svg"
            ? "image/svg+xml"
            : "application/octet-stream";

  const content = fs.readFileSync(full, "utf8");
  const headers = {
    "Content-Type": mime,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (ext === ".html") {
    headers["Content-Security-Policy"] = WEB_UI_CSP;
    headers["X-Frame-Options"] = "DENY";
    headers["Referrer-Policy"] = "no-referrer";
  }
  res.writeHead(200, headers);
  res.end(content);
}

function listenOnAvailablePort(server, preferredPort, maxAttempts = 30) {
  return new Promise((resolve, reject) => {
    let port = preferredPort;
    let attempts = 0;

    const tryListen = () => {
      attempts++;
      const onErr = (err) => {
        server.removeListener("listening", onOk);
        if (err?.code === "EADDRINUSE" && attempts < maxAttempts) {
          port++;
          tryListen();
        } else {
          reject(err);
        }
      };
      const onOk = () => {
        server.removeListener("error", onErr);
        resolve(port);
      };
      server.once("error", onErr);
      server.once("listening", onOk);
      server.listen(port, "127.0.0.1");
    };

    tryListen();
  });
}

/**
 * 启动本地按需 Daemon 服务
 * @param {{ preferredPort?: number, idleExitMinutes?: number, autoAdoptOnStart?: boolean, discoverOpts?: object }} [options]
 */
export async function startDaemon(options = {}) {
  const settings = loadPanelSettings();
  const preferredPort = Number(options.preferredPort || settings.daemonPort || 39471);
  const idleExitMinutes = Number(
    options.idleExitMinutes !== undefined ? options.idleExitMinutes : settings.daemonIdleExitMinutes || 0
  );
  const token = options.token || crypto.randomBytes(32).toString("hex");
  const startedAtMs = Date.now();
  let lastActivityAt = startedAtMs;
  let closed = false;

  // 若启用启动自动探测，先静默发现本机既有插件（先装插件后装管理器自动感知）
  const initialDiscovery = options.autoAdoptOnStart
    ? autoAdoptPreExistingPlugins(options.discoverOpts || {}).scan
    : discoverAllLocalPlugins(options.discoverOpts || {});

  const server = http.createServer(async (req, res) => {
    lastActivityAt = Date.now();

    if (!isAllowedHostHeader(req.headers.host)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden host header" });
    }
    if (!isAllowedOriginHeader(req.headers.origin)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request" });
    }

    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    // 1. 只读健康检查（不含 token，供所有客户端探测存活）
    if (method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "ledger-memory-daemon",
        version: CORE_VERSION,
        pid: process.pid,
        port: boundPort,
        startedAt: formatLocalTime(startedAtMs, true),
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        dataDir: getLedgerMemoryHome(),
      });
    }

    if (method === "GET" && pathname === "/favicon.ico") {
      const ico = path.resolve(__dirname, "../../desktop/assets/icon.ico");
      if (fs.existsSync(ico)) {
        res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=3600" });
        res.end(fs.readFileSync(ico));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // 2. 独立 Web 管理面板静态资源（含 Fluent 2 官方 fluent.css）
    if (
      method === "GET" &&
      (pathname === "/" ||
        pathname === "/index.html" ||
        pathname === "/app.js" ||
        pathname === "/styles.css" ||
        pathname === "/fluent.css")
    ) {
      if (pathname === "/" || pathname === "/index.html") {
        // 兼容浏览器通过 /?token=... 首次免密进入：立即换发 HttpOnly Cookie 并 302 清除地址栏明文 Token
        const qTok = urlObj.searchParams.get("token") || "";
        if (qTok && constantTimeEqual(qTok, token)) {
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": `ledger_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
        return serveStaticFile(res, "index.html");
      }
      return serveStaticFile(res, pathname);
    }

    // 3. 其余全部 /mcp 与 /api/* 接口强校验 Bearer Token（或同源 HttpOnly Cookie）
    const supplied = extractToken(req);
    if (!supplied || !constantTimeEqual(supplied, token)) {
      return sendJson(res, 401, {
        ok: false,
        error: "Unauthorized: 缺少或无效的本地 Daemon Bearer Token（请从 ~/.ledger-memory/daemon.json 获取）。",
      });
    }

    try {
      // ── 4. 官方 Streamable HTTP MCP 端点 (/mcp，无状态模式) ──────────────
      if (pathname === "/mcp") {
        const includeAppTools = urlObj.searchParams.get("appTools") !== "0";
        const mcpServer = createLedgerMcpServer({
          serverName: "ledger-memory",
          version: CORE_VERSION,
          includeAppTools,
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined, // 无状态模式最兼容所有 Coding Agent 并发连接与重连
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        const body = method === "POST" ? await readJsonBody(req) : undefined;
        await transport.handleRequest(req, res, body);
        return;
      }

      // ── 5. 标准化跨平台 Hook API (/api/hooks/dispatch) ─────────────────
      if (method === "POST" && pathname === "/api/hooks/dispatch") {
        const body = await readJsonBody(req);
        const out = dispatchUnifiedHook(body.event || body.hookEventName, body.payload || body);
        return sendJson(res, 200, out);
      }

      // ── 6. 跨平台会话/项目同步 API（供 DSH 进程内桥等轻量登记） ─────────
      if (method === "POST" && pathname === "/api/sync/project") {
        const body = await readJsonBody(req);
        if (body.projectRoot) registerKnownProject(body.projectRoot);
        if (body.conversationId) {
          recordSessionContext(body.conversationId, {
            cwd: body.projectRoot || body.cwd || null,
            workspacePaths: body.workspacePaths || [],
            platform: body.platform || "dsh",
          });
        }
        return sendJson(res, 200, { ok: true, knownProjects: listKnownProjects().length });
      }

      // ── 7. 统一总览 Bootstrap ──────────────────────────────────────────
      if (method === "GET" && pathname === "/api/bootstrap") {
        const projectRoot = urlObj.searchParams.get("projectRoot") || undefined;
        const board = getWorkbenchBootstrap({ projectRoot });
        const plugins = discoverAllLocalPlugins(options.discoverOpts || {});
        const ecosystem = getEcosystemInfo();
        const auditSummary = queryToolUsage({ limit: 20 });
        return sendJson(res, 200, {
          ok: true,
          daemon: {
            version: CORE_VERSION,
            pid: process.pid,
            port: boundPort,
            dataDir: getLedgerMemoryHome(),
            startedAt: formatLocalTime(startedAtMs, true),
            mcpEndpoint: `http://127.0.0.1:${boundPort}/mcp`,
            hookEndpoint: `http://127.0.0.1:${boundPort}/api/hooks/dispatch`,
          },
          board,
          plugins,
          ecosystem,
          platformProfiles: PLATFORM_SETTING_PROFILES,
          auditStats: auditSummary.stats,
        });
      }

      // ── 8. 统一 Board HTTP API (/api/board/*) ──────────────────────────
      if (method === "GET" && pathname === "/api/board/items") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const kind = urlObj.searchParams.get("kind") || "active";
        const query = urlObj.searchParams.get("query") || "";
        return sendJson(res, 200, listCoreMemoryItems(projectRoot, kind, query));
      }

      if (method === "GET" && pathname === "/api/board/item") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const kind = urlObj.searchParams.get("kind") || "active";
        const key = urlObj.searchParams.get("key") || null;
        return sendJson(res, 200, getMemoryItemDetail(projectRoot, kind, key));
      }

      if (method === "POST" && pathname === "/api/board/save") {
        const body = await readJsonBody(req);
        const resSave = saveOrPreviewMemoryItem(body.projectRoot, body);
        return sendJson(res, resSave.ok ? 200 : 400, resSave);
      }

      if (method === "GET" && pathname === "/api/board/archives") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        return sendJson(res, 200, boardArchiveInventory(projectRoot));
      }

      if (method === "GET" && pathname === "/api/board/capsules") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        return sendJson(res, 200, boardCapsulesAndHandoffsList(projectRoot));
      }

      if (method === "GET" && pathname === "/api/board/readonly-file") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const relPath = urlObj.searchParams.get("relPath") || "";
        return sendJson(res, 200, boardReadOnlyFile(projectRoot, relPath));
      }

      if (method === "GET" && pathname === "/api/board/logs") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const view = urlObj.searchParams.get("view") || "audit";
        const limit = Number(urlObj.searchParams.get("limit")) || 50;
        const cursor = Number(urlObj.searchParams.get("cursor")) || 0;
        const query = urlObj.searchParams.get("query") || "";
        return sendJson(res, 200, boardActivityLogs(projectRoot, { view, limit, cursor, query }));
      }

      if (method === "GET" && pathname === "/api/board/shadowed") {
        const conversationId = urlObj.searchParams.get("conversationId") || null;
        return sendJson(res, 200, boardShadowedIndex(conversationId));
      }

      if (method === "POST" && pathname === "/api/board/extension") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, manageExtensionFromBoard(body.projectRoot, body));
      }

      if (method === "POST" && pathname === "/api/board/migrate") {
        const body = await readJsonBody(req);
        return sendJson(
          res,
          200,
          migrateProjectLedger(body.projectRoot, {
            op: body.op || "v4",
            dryRun: body.dryRun !== false,
          })
        );
      }

      // ── 8b. 单项目大记忆地图与共用意见暂存 (/api/map/*, /api/opinions/*) ────
      if (method === "GET" && pathname === "/api/map/overview") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        return sendJson(res, 200, getProjectMemoryMapOverview(projectRoot));
      }

      if (method === "GET" && pathname === "/api/map/expand") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const ref = urlObj.searchParams.get("ref") || "";
        const address = urlObj.searchParams.get("address") || "";
        const scope = urlObj.searchParams.get("scope") || "";
        const version = urlObj.searchParams.get("version") || "";
        const line = Number(urlObj.searchParams.get("line")) || 0;
        const startLine = Number(urlObj.searchParams.get("startLine")) || 1;
        const endLine = Number(urlObj.searchParams.get("endLine")) || 0;
        const beforeLines = Number(urlObj.searchParams.get("beforeLines")) || 0;
        const afterLines = Number(urlObj.searchParams.get("afterLines")) || 0;
        return sendJson(
          res,
          200,
          expandProjectMapFile(projectRoot, { ref, address, scope, version, line, startLine, endLine, beforeLines, afterLines })
        );
      }

      if (method === "GET" && pathname === "/api/map/query") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const query = urlObj.searchParams.get("query") ?? urlObj.searchParams.get("q") ?? "";
        const asOf = urlObj.searchParams.get("asOf") || "";
        const purpose = urlObj.searchParams.get("purpose") || "";
        const threadId = urlObj.searchParams.get("threadId") || "";
        const limit = Number(urlObj.searchParams.get("limit")) || 20;
        const scopes = (urlObj.searchParams.get("scopes") || "").split(",").map((s) => s.trim()).filter(Boolean);
        return sendJson(res, 200, queryProjectMemoryMap(projectRoot, { query, asOf, purpose, threadId, scopes, limit }));
      }

      if (method === "GET" && pathname === "/api/map/diff") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const fromDate = urlObj.searchParams.get("fromDate") || "";
        const toDate = urlObj.searchParams.get("toDate") || "";
        const threadId = urlObj.searchParams.get("threadId") || "";
        const out = diffProjectMemoryMap(projectRoot, { fromDate, toDate, threadId });
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (method === "GET" && pathname === "/api/map/occurrences") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const query = urlObj.searchParams.get("query") ?? urlObj.searchParams.get("q") ?? "";
        const expandAll = urlObj.searchParams.get("expandAll") === "true";
        const out = collectProjectMapOccurrences(projectRoot, { query, expandAll });
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (method === "GET" && pathname === "/api/map/lock") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        return sendJson(res, 200, getProjectMapLockOwner(projectRoot));
      }

      if (method === "GET" && pathname === "/api/map/audit") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const limit = Number(urlObj.searchParams.get("limit")) || 40;
        return sendJson(res, 200, queryProjectMapAudit(projectRoot, { limit }));
      }

      if (method === "POST" && pathname === "/api/map/annotate") {
        return sendJson(res, 403, {
          ok: false,
          error: "大记忆地图严禁直接批注（M56）。请使用项目级意见暂存入口（/api/opinions）。",
        });
      }

      if (method === "POST" && pathname === "/api/map/relate") {
        const body = await readJsonBody(req);
        const out = relateProjectMap(body.projectRoot, { relation: body.relation, thread: body.thread });
        return sendJson(res, out?.ok === false ? 400 : 200, out);
      }

      if (method === "POST" && pathname === "/api/map/register-note") {
        const body = await readJsonBody(req);
        const out = registerProjectFreeNote(body.projectRoot, body);
        return sendJson(res, out?.ok === false ? 400 : 200, out);
      }

      if (method === "POST" && pathname === "/api/map/curate") {
        const body = await readJsonBody(req);
        const out = curateProjectMemoryMap(body.projectRoot, body, { sessionId: body.sessionId || "console" });
        return sendJson(res, out?.ok === false ? 400 : 200, out);
      }

      if (method === "POST" && pathname === "/api/map/origin") {
        const body = await readJsonBody(req);
        const out = resolveProjectMapOrigin(body.projectRoot, body.originMode);
        return sendJson(res, out?.ok === false ? 400 : 200, out);
      }

      if (method === "GET" && pathname === "/api/opinions") {
        const projectRoot = urlObj.searchParams.get("projectRoot");
        const status = urlObj.searchParams.get("status") || "all";
        return sendJson(res, 200, listProjectOpinions(projectRoot, { status }));
      }

      if (method === "POST" && pathname === "/api/opinions") {
        const body = await readJsonBody(req);
        const op = String(body.op || "add");
        if (op === "add") {
          const out = addProjectOpinion(body.projectRoot, { ...body, sourceSurface: body.sourceSurface || "ledger-core-console" });
          return sendJson(res, out.ok ? 200 : 400, out);
        }
        const out = updateProjectOpinion(body.projectRoot, {
          id: body.id,
          op,
          userReply: body.userReply,
          actionTaken: body.actionTaken,
          appliedTargets: body.appliedTargets,
          sessionId: body.sessionId,
        });
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      // ── 9. 原则审批物理隔离接口 (/api/principles/*) ─────────────────────
      if (method === "GET" && pathname === "/api/principles") {
        const projectRoot = urlObj.searchParams.get("projectRoot") || null;
        return sendJson(res, 200, {
          ok: true,
          proposals: listPrincipleProposals(projectRoot),
          authWindow: projectRoot ? getPrincipleAuthStatus(projectRoot) : { active: false },
        });
      }

      if (method === "POST" && pathname === "/api/principles/decide") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, decidePrincipleProposal(body.proposalId, Boolean(body.approve)));
      }

      if (method === "POST" && pathname === "/api/principles/grant") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, grantPrincipleAuthWindow(body.projectRoot, Number(body.minutes) || 10));
      }

      // ── 10. 按平台独立设置 API (/api/settings) ─────────────────────────
      if (method === "GET" && pathname === "/api/settings") {
        const platform = (urlObj.searchParams.get("platform") || "dsh").toLowerCase();
        return sendJson(res, 200, {
          ok: true,
          platform,
          profile: PLATFORM_SETTING_PROFILES[platform] || { id: platform, name: platform },
          specs: getSettingSpecsForPlatform(platform),
          values: loadPlatformSettings(platform),
          defaults: getDefaultSettings(platform),
          broadcast: getSettingsBroadcast(platform),
        });
      }

      if (method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const platform = body.platform ? String(body.platform).toLowerCase() : null;
        const saved = platform
          ? savePlatformSettings(platform, body.patch || body)
          : savePanelSettings(body.patch || body);
        return sendJson(res, 200, { ok: true, platform: platform || "global", values: saved, settings: saved });
      }

      if (method === "POST" && pathname === "/api/settings/reset") {
        const body = await readJsonBody(req);
        const platform = String(body.platform || "dsh").toLowerCase();
        const defaults = resetPlatformSettings(platform);
        return sendJson(res, 200, { ok: true, platform, values: defaults });
      }

      if (method === "POST" && pathname === "/api/settings/broadcast") {
        const body = await readJsonBody(req).catch(() => ({}));
        const platform = body?.platform ? String(body.platform).toLowerCase() : null;
        const out = broadcastSettingsToAll([], true, platform);
        return sendJson(res, 200, { ok: true, platform: platform || "global", broadcast: out });
      }

      // ── 11. 本地插件自动发现与管理中心 (/api/plugins/*) ─────────────────
      if (method === "GET" && pathname === "/api/plugins/discover") {
        return sendJson(res, 200, discoverAllLocalPlugins(options.discoverOpts || {}));
      }

      if (method === "POST" && pathname === "/api/plugins/adopt") {
        const body = await readJsonBody(req);
        if (body.all) {
          return sendJson(res, 200, autoAdoptPreExistingPlugins(options.discoverOpts || {}));
        }
        return sendJson(
          res,
          200,
          adoptDiscoveredPlugin(body.platform, {
            sourceDir: body.sourceDir || null,
            discoverOpts: options.discoverOpts || {},
          })
        );
      }

      if (method === "POST" && pathname === "/api/plugins/sync") {
        const body = await readJsonBody(req);
        if (body.platform === "antigravity") {
          return sendJson(
            res,
            200,
            syncAntigravityPluginFromSource({
              sourceDir: body.sourceDir,
              targetDir: body.targetDir,
            })
          );
        }
        return sendJson(res, 400, {
          ok: false,
          error: `平台 ${body.platform} 请通过其对应独立仓库或包管理器更新（DSH 遵循不擅改 cordis.patch.yml 红线）。`,
        });
      }

      if (method === "POST" && pathname === "/api/plugins/rollback") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, rollbackPluginConfig(body.platform, body.backupId || null));
      }

      if (method === "POST" && pathname === "/api/plugins/toggle") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, togglePlatformService(body.platform, body.enabled, options.discoverOpts || {}));
      }

      // ── 11b. 工具使用流水与实时审计中心 (/api/audit/*) ─────────────────
      if (method === "GET" && pathname === "/api/audit/tools") {
        return sendJson(
          res,
          200,
          queryToolUsage({
            platform: urlObj.searchParams.get("platform") || "",
            projectRoot: urlObj.searchParams.get("projectRoot") || "",
            query: urlObj.searchParams.get("query") || "",
            onlyBlocked: urlObj.searchParams.get("onlyBlocked") === "1",
            limit: Number(urlObj.searchParams.get("limit")) || 120,
          })
        );
      }

      if (method === "POST" && pathname === "/api/audit/record") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, record: recordToolUsage(body) });
      }

      if (method === "GET" && pathname === "/api/audit/export") {
        const csv = exportToolUsageCsv({
          platform: urlObj.searchParams.get("platform") || "",
          projectRoot: urlObj.searchParams.get("projectRoot") || "",
          query: urlObj.searchParams.get("query") || "",
        });
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="ledger-tool-usage.csv"',
        });
        res.end("\uFEFF" + csv);
        return;
      }

      // ── 11c. 生态产品与多源检查更新 (/api/ecosystem/*) ────────────────
      if (method === "GET" && pathname === "/api/ecosystem") {
        return sendJson(res, 200, getEcosystemInfo());
      }

      if (method === "POST" && pathname === "/api/ecosystem/check-update") {
        const body = await readJsonBody(req);
        const out = await checkUpdates({ mirror: body.mirror || "npmmirror" });
        return sendJson(res, 200, out);
      }

      // ── 12. 优雅停机接口 ───────────────────────────────────────────────
      if (method === "POST" && pathname === "/api/daemon/shutdown") {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => stop(), 80);
        return;
      }

      return sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  });

  const boundPort = await listenOnAvailablePort(server, preferredPort, 30);

  const statePayload = {
    schemaVersion: 1,
    service: "ledger-memory-daemon",
    version: CORE_VERSION,
    pid: process.pid,
    host: "127.0.0.1",
    port: boundPort,
    token,
    startedAt: formatLocalTime(startedAtMs, true),
    startedAtMs,
    endpoints: {
      health: `http://127.0.0.1:${boundPort}/health`,
      mcp: `http://127.0.0.1:${boundPort}/mcp`,
      hooks: `http://127.0.0.1:${boundPort}/api/hooks/dispatch`,
      webUi: `http://127.0.0.1:${boundPort}/`,
    },
  };
  writeJsonAtomic(daemonStateFilePath(), statePayload, { mode: 0o600 });

  // 可选空闲自动退出定时器
  let idleTimer = null;
  if (idleExitMinutes > 0) {
    const idleMs = idleExitMinutes * 60 * 1000;
    idleTimer = setInterval(() => {
      if (Date.now() - lastActivityAt >= idleMs) {
        stop();
      }
    }, Math.min(30000, Math.max(5000, Math.floor(idleMs / 4))));
    idleTimer.unref?.();
  }

  async function stop() {
    if (closed) return;
    closed = true;
    if (idleTimer) clearInterval(idleTimer);
    await new Promise((resolve) => server.close(() => resolve()));
    // 仅当 daemon.json 仍属于本进程时才清理，防止误删新实例记录
    try {
      const cur = JSON.parse(fs.readFileSync(daemonStateFilePath(), "utf8"));
      if (cur?.pid === process.pid) {
        fs.unlinkSync(daemonStateFilePath());
      }
    } catch {
      // 忽略
    }
  }

  return {
    server,
    port: boundPort,
    token,
    state: statePayload,
    initialDiscovery,
    stop,
  };
}
