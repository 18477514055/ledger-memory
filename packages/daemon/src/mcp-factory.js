/**
 * Antigravity 项目台账 MCP Server（agy-ledger-memory）
 *
 * 暴露：
 * - 23 个标准模型工具（DSH 1.9.0 V5，兼容旧 MCP 参数）
 * - 1 个统一「台账工作台」MCP App 入口工具（aux_pane 侧边栏 + global 左侧全局）
 * - 17 个 app-only 前端专属工具（visibility: ["app"]）
 * - 1 个 ui://ledger/workbench.html 单文件 HTML 资源
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v3";

import {
  CORE_VERSION,
  SETTING_SPECS,
  V5_CONFIDENCE_LIST,
  V5_STATUS_LIST,
  annotateCardReadWithMap,
  appendJournalEntry,
  archiveActiveEntries,
  boardActivityLogs,
  boardArchiveInventory,
  boardCapsulesAndHandoffsList,
  boardReadOnlyFile,
  boardShadowedIndex,
  broadcastSettingsToAll,
  buildCardIndex,
  conformProjectLedger,
  decidePrincipleProposal,
  executeTriage,
  getMemoryItemDetail,
  getPrincipleAuthStatus,
  getProjectStatus,
  getSessionContext,
  getWorkbenchBootstrap,
  grantPrincipleAuthWindow,
  initProjectLedger,
  isPluginInstallDir,
  listCards,
  listCoreMemoryItems,
  listExtensions,
  listPrincipleProposals,
  loadCycleState,
  manageExtensionFromBoard,
  markLedgerProgress,
  migrateProjectLedger,
  normalizeSessionKey,
  proposePrinciple,
  queryActivityLogs,
  readCard,
  readCoreDocument,
  readExtension,
  readManifest,
  recallTranscript,
  recordCapsuleMatter,
  registerExtension,
  removeExtension,
  renderCapsuleText,
  renderGoalTree,
  resolveEffectiveSettings,
  resolveProjectRoot,
  resolveRealSafe,
  runHighFidelityCompaction,
  runLedgerMapTool,
  runLedgerOpinionsTool,
  runV5Tool,
  saveOrPreviewMemoryItem,
  savePanelSettings,
  saveV5HotState,
  searchMemory,
  setSessionLock,
  shaHex,
  writeActiveLedger,
  writeCapabilityManifest,
  writeCard,
  writeExtension,
  writeHandoff,
  writePrinciplesWithAuth,
  writeProblemNote,
  writeTurnSummaryL1,
} from "@ledger-memory/core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKBENCH_APP_URI = "ui://ledger/workbench.html";

/** 25 个标准模型工具清单（对齐 DSH 1.10.0 Phase 1–3，供离线自检口径对账） */
export const MODEL_TOOL_NAMES = [
  "ledger_status",
  "ledger_read",
  "ledger_write",
  "ledger_init",
  "ledger_archive",
  "ledger_conform",
  "ledger_migrate",
  "ledger_note",
  "ledger_log",
  "ledger_log_write",
  "ledger_recall",
  "ledger_handoff",
  "ledger_triage",
  "ledger_lock",
  "ledger_goals",
  "ledger_lessons",
  "ledger_index",
  "ledger_search",
  "ledger_extension",
  "ledger_propose_principle",
  "ledger_principles_access",
  "ledger_compact",
  "ledger_checkpoint",
  "ledger_map",
  "ledger_opinions",
];

function okResult(data, textSummary = null) {
  return {
    content: [
      {
        type: "text",
        text: textSummary || JSON.stringify(data, null, 2),
      },
    ],
    structuredContent: data,
  };
}

function errResult(message, extra = {}) {
  const payload = { ok: false, error: message, ...extra };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

const sessionInput = {
  conversationId: z.string().trim().min(1).optional().describe("宿主会话 ID，与 Hook 使用同一值"),
  sessionId: z.string().trim().min(1).optional().describe("conversationId 的别名"),
  platform: z.string().trim().regex(/^[\w-]+$/).optional().describe("宿主平台，如 antigravity、codex、pi；会话按平台隔离"),
  cwd: z.string().min(1).optional().describe("调用方工作目录，作为相对路径的基准"),
};
const projectInput = {
  ...sessionInput,
  projectRoot: z.string().min(1).optional().describe("显式项目根，可相对 cwd"),
  root: z.string().min(1).optional().describe("DSH 兼容：projectRoot 的别名"),
};
const statusSchema = z.enum(V5_STATUS_LIST);
const headerFields = {
  status: statusSchema.optional(),
  customLabel: z.string().optional().describe("status=custom 时必填"),
  confidence: z.enum(V5_CONFIDENCE_LIST).optional(),
  scope: z.array(z.string()).optional(),
  triggers: z.array(z.string()).optional(),
  files: z.array(z.string()).optional(),
  supersedes: z.array(z.string()).optional(),
  summary: z.string().optional(),
  progress: z.string().optional(),
  rationale: z.string().optional(),
};
const hotStateSchema = z.object({
  cursor: z.string().optional(),
  nextAction: z.string().optional(),
  deadEnds: z.array(z.string()).optional(),
  tempRules: z.array(z.string()).optional(),
}).strict().optional().describe("V5：写入成功时同步刷新 STATE.md 当前会话的热现场；预览不刷新");

// 发行版 Codex 桥独占此文件名；通用 stdio/HTTP 仍以宿主提供的平台为准。
const defaultPlatform = process.env.LEDGER_PLATFORM || (path.basename(process.argv[1] || "") === "mcp-bridge.mjs" ? "codex" : null);

function resolveRequest(input) {
  const platform = (input.platform || defaultPlatform ||
    (process.env.AGY_CONVERSATION_ID && "antigravity") || (process.env.CODEX_THREAD_ID && "codex") || "generic").toLowerCase();
  const rawId = input.conversationId || input.sessionId || process.env.LEDGER_SESSION_ID ||
    (platform === "antigravity" && process.env.AGY_CONVERSATION_ID) || (platform === "codex" && process.env.CODEX_THREAD_ID);
  // 与 hook-lifecycle.identity 相同：宿主原始 ID 中可含冒号，且已限定平台时不重复加前缀。
  const prefix = `${platform}:`;
  const id = rawId || `anonymous-${shaHex(input.cwd || process.cwd())}`;
  let sessionId = normalizeSessionKey(id.startsWith(prefix) ? id : prefix + id, platform);
  // 无 ID 的老版 AGY 仅在插件目录启动且无显式路径时，允许沿用同平台 Hook 的最近会话。
  const implicit = !rawId && !input.cwd && !input.projectRoot && !input.root &&
    platform === "antigravity" && isPluginInstallDir(process.cwd());
  const ctx = getSessionContext(implicit ? null : sessionId, platform);
  if (implicit && ctx?.platform === platform && ctx.sessionKey?.startsWith(prefix)) sessionId = ctx.sessionKey;
  const exact = ctx?.sessionKey === sessionId;
  const cwd = input.cwd || (exact && ctx.cwd) || process.cwd();
  const projectRoot = input.projectRoot || input.root;
  if (isPluginInstallDir(cwd) && !path.isAbsolute(projectRoot || "")) {
    throw new Error("未定位到当前会话工作目录，请显式传 cwd 或绝对 projectRoot。");
  }
  const resolved = resolveProjectRoot({ projectRoot, cwd, conversationId: sessionId, platform });
  if (resolved.source.startsWith("hook-context") && (input.cwd || !exact)) {
    resolved.projectRoot = resolveRealSafe(cwd);
    resolved.source = "cwd-uninitialized";
  }
  const args = { ...input, cwd, platform, conversationId: sessionId, sessionId, projectRoot: resolved.projectRoot };
  const context = { projectRoot: resolved.projectRoot, sessionId, platform };
  return { root: resolved.projectRoot, args, resolved, context };
}

function toolResult(res, fallback) {
  return res?.ok ? okResult(res) : errResult(res?.error || res?.reason || res?.skipped || fallback, res);
}

function noteProgress(args, res, kind, receipt) {
  if (!res?.ok || res.skipped || res.preview || args.preview) return;
  try {
    // 调用方可显式操作别的项目，但不能因此清掉 Hook 所在项目的欠账。
    const { sessionId, platform, projectRoot } = args;
    const ctx = getSessionContext(sessionId, platform);
    if (ctx?.cwd && ctx.sessionKey === sessionId) {
      const own = resolveProjectRoot({ conversationId: sessionId, platform, cwd: ctx.cwd });
      if (path.relative(own.projectRoot, projectRoot)) return;
    }
    markLedgerProgress(sessionId, { kind, receipt });
  } catch (e) {
    res.progressWarning = e.message;
  }
}

function noteWrite(args, res, receipt) {
  if (!res?.ok || args.preview || res.preview || res.skipped) return;
  if (args.hotState) {
    try {
      const state = saveV5HotState(args.projectRoot, args.sessionId, args.hotState, args.platform);
      if (state?.ok === false) res.hotStateWarning = state.error || state.reason || "热现场更新失败";
    } catch (e) {
      // 主写入已完成，不能报整体失败导致调用方重放流水。
      res.hotStateWarning = e.message;
    }
  }
  // 卡片、流水和 L1 仅算压缩周期已落盘，不抵台账正文欠账。
  const kind = args.target === "active" || args.target === "ledger" ? "write" : "log";
  noteProgress(args, res, kind, receipt);
}

function loadWorkbenchHtml() {
  const envHtml = process.env.AGY_LEDGER_APP_HTML;
  const candidates = [
    envHtml,
    path.resolve(__dirname, "../app/workbench.html"),
    path.resolve(__dirname, "../../dist/workbench.html"),
    path.resolve(__dirname, "./workbench.html"),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return "<!doctype html><html><body><h3>台账工作台尚未构建，请运行 npm.cmd run build</h3></body></html>";
}

export function createLedgerMcpServer({
  serverName = "ledger-memory",
  version = CORE_VERSION,
  workbenchHtmlPath = null,
  includeAppTools = true,
} = {}) {
  // G6：启动时幂等落盘能力清单 ~/.ledger-memory/capabilities.json（绝不污染工作区）
  try {
    writeCapabilityManifest({
      toolCount: MODEL_TOOL_NAMES.length,
      settingCount: SETTING_SPECS.length,
      plugin: serverName,
    });
  } catch {
    // 忽略能力清单写入异常
  }

  const server = new McpServer({
    name: serverName,
    version,
  });

  // ── UI 资源注册（仅支持 MCP Apps 的宿主注册工作台资源与 app_* 按钮工具） ──
  if (includeAppTools) {
    server.registerResource(
      "ledger-workbench-app",
      WORKBENCH_APP_URI,
      {
        mimeType: "text/html;profile=mcp-app",
        _meta: { ui: { prefersBorder: false } },
      },
      async () => ({
        contents: [
          {
            uri: WORKBENCH_APP_URI,
            mimeType: "text/html;profile=mcp-app",
            text: workbenchHtmlPath && fs.existsSync(workbenchHtmlPath)
              ? fs.readFileSync(workbenchHtmlPath, "utf8")
              : loadWorkbenchHtml(),
          },
        ],
      })
    );
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 23 个标准模型工具
  // ═════════════════════════════════════════════════════════════════════════

  // 1. ledger_status
  server.registerTool(
    "ledger_status",
    {
      title: "查询项目台账状态",
      description: "只读报告当前项目的台账状态（协议代次、修订号、行数上限、卡片数量、日志开关与锁定状态）。",
      inputSchema: {
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const res = getProjectStatus(root, args.conversationId);
        return okResult(res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 2. ledger_read
  server.registerTool(
    "ledger_read",
    {
      title: "读取台账与记忆卡片",
      description: "读取活跃台账(active)、回合流水(journal)、根本原则(principles)或卡片(decisions/goals/lessons)。editable=true 时返回 ETag 供安全编辑。",
      inputSchema: {
        target: z.enum(["active", "ledger", "journal", "principles", "decisions", "goals", "lessons"]).default("active"),
        entry: z.string().optional().describe("卡片编号（如 D1 / g1 / L1），不传则列出该类卡片目录"),
        editable: z.boolean().optional().describe("是否返回完整结构化字段与 ETag"),
        includeRetired: z.boolean().optional().describe("列卡时同时返回已替代/已废弃的历史卡"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const target = args.target === "ledger" ? "active" : args.target;
        if (target === "active" || target === "journal" || target === "principles") {
          const doc = readCoreDocument(root, target);
          const settings = resolveEffectiveSettings(readManifest(root));
          const maxRead = Number(settings.maxReadChars) || 32000;
          const truncated = !args.editable && doc.content.length > maxRead;
          const content = truncated ? `${doc.content.slice(0, maxRead)}\n\n…（已按 maxReadChars=${maxRead} 截断，editable=true 可取原文）` : doc.content;
          return okResult({ ok: true, ...doc, content, truncated });
        }
        if (args.entry) {
          const card = readCard(root, target, args.entry);
          if (!card) return errResult(`未找到卡片 ${target}/${args.entry}`);
          return okResult(annotateCardReadWithMap(root, target, args.entry, { ok: true, card }));
        }
        const cards = listCards(root, target, args).map((c) => ({
          key: c.key,
          title: c.title,
          stars: c.stars,
          isDeprecated: c.isDeprecated,
          v5Status: c.v5Status,
          replacedBy: c.replacedBy,
          updatedAt: c.updatedAt,
          etag: c.etag,
        }));
        return okResult({ ok: true, target, count: cards.length, cards });
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 3. ledger_write
  server.registerTool(
    "ledger_write",
    {
      title: "写入台账、决策卡、流水或原则",
      description: "活跃台账支持 ifRevision，卡片支持 ifMatch 与 preview。决策卡可传 v5 设置 11 态抬头、触发词与替代关系。流水只追加，原则须先授权。成功写入可带 hotState 刷新本会话的 STATE.md。",
      inputSchema: {
        target: z.enum(["active", "ledger", "journal", "decisions", "goals", "lessons", "principles"]).default("active"),
        mode: z.enum(["append", "replace"]).optional().describe("写入模式（常规写入默认 append；使用 workItem 时勿传）"),
        entry: z.string().optional().describe("卡片编号（target 为卡片类时使用，如 D1）"),
        title: z.string().optional(),
        fields: z.record(z.string(), z.any()).optional(),
        body: z.string().optional(),
        content: z.string().optional(),
        summary: z.string().optional().describe("本次变更摘要（写入变更登记与 L0 日志）"),
        ifRevision: z.number().optional().describe("活跃台账期望修订号"),
        ifMatch: z.string().optional().describe("期望 ETag（CAS 冲突保护）"),
        preview: z.boolean().optional().describe("仅生成协议格式预览，不落盘"),
        v5: z.object(headerFields).strict().optional().describe("仅 target=decisions：V5 决策卡抬头"),
        hotState: hotStateSchema,
        workItem: z.record(z.string(), z.any()).optional().describe("仅 target=active：Phase 1 稳定事项完整快照（id/goal/progress/gap/next/evidence/status，可选 process/reason/conditions/decisionId/dependencies/receipt/cancelledByUser/pinned）"),
        workAction: z.enum(["list", "read", "merge", "restore", "maintain"]).optional().describe("仅 target=active：查看/合并/恢复/维护稳定事项待处理区与历史版本"),
        workRef: z.string().optional().describe("workAction=read/merge/restore 时的事项版本引用"),
        activeHash: z.string().optional().describe("人工合并事项时，read 返回的当前活跃台账哈希"),
        newActive: z.string().optional().describe("人工合并事项时审阅后的完整活跃台账正文"),
        cursor: z.number().int().min(0).optional().describe("workAction=list/read 时的分页偏移"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args, context } = resolveRequest(input);
        const target = args.target === "ledger" ? "active" : args.target;
        if (args.preview && (target === "journal" || target === "principles")) {
          return errResult(`${target} 不支持预览，未写入。`);
        }
        let res = runV5Tool("ledger_write", args, context);
        if (res === undefined && target === "active") {
          res = writeActiveLedger(root, {
            mode: args.mode || "append",
            content: args.content ?? args.body ?? "",
            summary: args.summary || "更新台账",
            ifRevision: args.ifRevision,
            ifMatch: args.ifMatch,
            conversationId: args.conversationId,
            preview: args.preview,
          });
        } else if (res === undefined && target === "journal") {
          res = appendJournalEntry(root, {
            content: args.content ?? args.body ?? "",
            conversationId: args.conversationId,
          });
        } else if (res === undefined && target === "principles") {
          res = writePrinciplesWithAuth(root, {
            content: args.content ?? args.body ?? "",
            conversationId: args.conversationId,
          });
        } else if (res === undefined) {
          res = writeCard(root, target, args.entry, {
            title: args.title,
            fields: args.fields,
            body: args.body,
            content: args.content,
            ifMatch: args.ifMatch,
            preview: args.preview,
          });
        }
        noteWrite(args, res, `写入 ${target}${args.entry ? `/${args.entry}` : ""}${args.summary ? `：${args.summary}` : ""}`);
        return toolResult(res, "写入失败");
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 4. ledger_init
  server.registerTool(
    "ledger_init",
    {
      title: "初始化项目台账",
      description: "登记并初始化项目台账结构（新建默认 V4 中立协议 .ledger-memory.json + <项目名>-ledger-memory/；支持 protocol='v3' 或 layout='flat'）。需先征得使用者确认。",
      inputSchema: {
        layout: z.enum(["v4", "v3", "flat"]).optional(),
        protocol: z.enum(["v4", "v3"]).optional(),
        memoryRoot: z.string().optional(),
        maxActiveLines: z.number().optional(),
        initialActiveContent: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const res = initProjectLedger(root, args);
        return okResult(res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 5. ledger_archive
  server.registerTool(
    "ledger_archive",
    {
      title: "归档旧台账条目",
      description: "V5：先 plan=true 只读列出区块与冷却候选，再以 blocks 和本次 ifRevision 选块归档；每批后重新规划，编号会变。也可传连续原文 entries 与精简后全文 newActive，兼容 entriesText/remainingActiveText。",
      inputSchema: {
        plan: z.boolean().optional().describe("只读列出区块、修订号与冷却建议"),
        taskContext: z.string().optional().describe("当前任务关键词，保护高相关区块"),
        blocks: z.array(z.string()).min(1).optional().describe("如 B2 或唯一二级标题片段；未匹配或有歧义则整批取消"),
        tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("1 原位摘要，2 末尾指针（默认），3 纯归档"),
        summary: z.string().optional().describe("tier=1 的折叠摘要"),
        pointer: z.string().optional().describe("tier=2 的单行指针"),
        ifRevision: z.number().int().optional().describe("取自最近一次 plan 的 revision"),
        force: z.boolean().optional().describe("仅在已确认需要强制归档时开启"),
        entries: z.string().optional().describe("活跃台账中的逐字连续原文"),
        newActive: z.string().optional(),
        label: z.string().optional(),
        entriesText: z.string().optional().describe("旧版参数：要移入归档的正文"),
        remainingActiveText: z.string().optional().describe("可选，精简后的剩余活跃台账全文"),
        reason: z.string().optional(),
        verifySource: z.boolean().optional().default(false).describe("是否严格校验 entriesText 逐字连续存在于原活跃台账"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args, context } = resolveRequest(input);
        const v5 = runV5Tool("ledger_archive", args, context);
        if (v5 !== undefined) return toolResult(v5, "区块归档失败");
        if (args.ifRevision !== undefined && args.ifRevision !== (readManifest(root)?.revision || 1)) {
          return errResult("修订号已变化，请重新读取台账。", { conflict: true, nothingWritten: true });
        }
        const res = archiveActiveEntries(root, {
          ...args,
          entriesText: args.entries ?? args.entriesText,
          remainingActiveText: args.newActive ?? args.remainingActiveText,
          reason: args.label ?? args.reason,
          verifySource: args.entries !== undefined || args.verifySource,
        });
        return toolResult(res, "归档失败");
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 6. ledger_conform
  server.registerTool(
    "ledger_conform",
    {
      title: "检查台账合规性",
      description: "检查台账结构与指纹健康度；支持清单丢失时通过指纹反查重建，以及 stampAll=true 仅在记忆目录内补铺三处指纹。",
      inputSchema: {
        fix: z.boolean().optional().default(false),
        stampAll: z.boolean().optional().default(false).describe("配合 fix=true 为记忆目录内未签指纹的文件补铺三处指纹"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(conformProjectLedger(root, { fix: args.fix, stampAll: args.stampAll }));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 7. ledger_migrate
  server.registerTool(
    "ledger_migrate",
    {
      title: "协议与架构迁移工具",
      description: "op=v5 读取待补抬头的下一批卡片；v5_commit 提交 updates，补齐后升至 V5。rebind_project 预览旧项目号重签，须 apply=true 才生效。保留旧 v4/v3/split，默认只预览。",
      inputSchema: {
        op: z.enum(["detect", "v4", "v3", "split", "v5", "v5_commit", "rebind_project"]).default("v4"),
        dryRun: z.boolean().optional().describe("旧 v4/v3/split 操作默认 true"),
        apply: z.boolean().optional().describe("迁移或重签时明确确认执行，默认 false；v5_commit 本身即提交"),
        fromProjectId: z.string().regex(/^[a-fA-F0-9]{16}$/).optional().describe("需重签的历史项目号，16 位十六进制"),
        allowStaleSeal: z.boolean().optional().describe("人工复核后才允许重签正文已变化的历史卡片"),
        batchSize: z.number().int().min(1).max(30).optional().describe("v5 每批卡数，默认 20，最多 30"),
        updates: z.array(z.object({
          ...headerFields,
          status: statusSchema,
          relPath: z.string().optional(),
          kind: z.enum(["decisions", "lessons", "goals"]).optional(),
          key: z.string().optional(),
          title: z.string().optional(),
          replacedBy: z.string().optional(),
        }).strict()).optional().describe("v5_commit：当前批次卡片定位信息与 V5 抬头"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args, context } = resolveRequest(input);
        if (args.dryRun && (args.apply || args.op === "v5_commit")) return errResult("dryRun=true 与提交操作冲突，未写入。");
        const v5 = runV5Tool("ledger_migrate", args, context);
        if (v5 !== undefined) return toolResult(v5, "V5 迁移失败");
        const detect = args.op === "detect";
        return toolResult(migrateProjectLedger(root, {
          op: detect ? "v4" : args.op,
          dryRun: detect || (args.dryRun ?? !args.apply),
        }), "迁移失败");
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 8. ledger_note
  server.registerTool(
    "ledger_note",
    {
      title: "记录一次性问题排查",
      description: "针对非项目场景的一次性排查，生成结构化问题记录（现象 → 根因 → 结论 → 处理过程），不建立台账。",
      inputSchema: {
        title: z.string(),
        symptom: z.string(),
        rootCause: z.string(),
        conclusion: z.string(),
        processSteps: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(writeProblemNote(root, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 9. ledger_log
  server.registerTool(
    "ledger_log",
    {
      title: "查询五档活动日志",
      description: "按需查询 L0–L4 只追加活动日志（支持语义视图 audit/milestones/turns/files/tools/users 与游标分页 cursor；日志永不自动注入上下文）。",
      inputSchema: {
        level: z.enum(["all", "L0", "L1", "L2", "L3", "L4"]).optional().default("all"),
        view: z.enum(["audit", "milestones", "turns", "files", "tools", "users"]).optional().describe("可选语义视图（优先于 level）：audit=L0台账变更审计 / turns=L1 / files=L2 / tools=L3 / users=L4"),
        limit: z.number().optional().describe("单页条数（默认取设置 logDefaultLimit）"),
        cursor: z.number().optional().default(0).describe("分页偏移游标"),
        query: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(queryActivityLogs(root, {
          ...args, conversationId: input.conversationId || input.sessionId ? args.sessionId : null,
        }));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 10. ledger_log_write
  server.registerTool(
    "ledger_log_write",
    {
      title: "写入回合小结（L1）",
      description: "只追加一条 L1 回合小结；传 title 与目标/结果/阻塞/下一步，兼容旧 summary/nextStep。成功后可同时用 hotState 刷新当前会话的 STATE.md。",
      inputSchema: {
        title: z.string().optional().describe("本回合主题，和旧版 summary 至少传一项"),
        goal: z.string().optional(),
        did: z.string().optional(),
        issues: z.string().optional(),
        next: z.string().optional(),
        hotState: hotStateSchema,
        summary: z.string().optional().describe("旧版：本回合完成了什么"),
        nextStep: z.string().optional().describe("下一步建议"),
        files: z.union([z.string(), z.array(z.string())]).optional().describe("涉及的变更文件，可用文本或旧版路径数组"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const title = args.title?.trim() || args.summary?.trim();
        if (!title) return errResult("请提供 title 或 summary。");
        const res = writeTurnSummaryL1(root, {
          conversationId: args.sessionId,
          summary: [title, args.goal && `目标：${args.goal}`, args.did && `完成：${args.did}`,
            args.issues && `阻塞：${args.issues}`].filter(Boolean).join("；"),
          nextStep: args.next ?? args.nextStep,
          files: typeof args.files === "string" ? [args.files] : args.files,
        });
        noteWrite(args, res, `追加 L1：${title}`);
        return toolResult(res, "L1 写入失败");
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 11. ledger_recall
  server.registerTool(
    "ledger_recall",
    {
      title: "两段式回查被压缩历史原文",
      description: "从官方会话轨迹 transcript.jsonl 读回逐字原文（含推理过程）。推荐先 mode='index' 看事件索引，再 mode='events' + seqs 精准读回。",
      inputSchema: {
        mode: z.enum(["index", "events", "range"]).default("index"),
        seqs: z.array(z.number()).optional(),
        fromSeq: z.number().optional(),
        toSeq: z.number().optional(),
        transcriptPath: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const manifest = readManifest(root);
        const settings = resolveEffectiveSettings(manifest);
        const res = recallTranscript(args.sessionId, {
          ...args,
          maxChars: settings.recallMaxChars,
        });
        return res.ok ? okResult(res) : errResult(res.error, res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 12. ledger_handoff
  server.registerTool(
    "ledger_handoff",
    {
      title: "生成跨会话交接单",
      description: "写入 _handoff/ 交接单，并自动把指针推送到下一次新会话的首轮注入中。",
      inputSchema: {
        title: z.string().optional(),
        summary: z.string(),
        completed: z.array(z.string()).optional(),
        pending: z.array(z.string()).optional(),
        risks: z.array(z.string()).optional(),
        nextSteps: z.array(z.string()).optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(writeHandoff(root, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 13. ledger_triage
  server.registerTool(
    "ledger_triage",
    {
      title: "分流阶段性产出（留/落/丢）",
      description: "将阶段性上下文划分为 keep（短期焦点）、longKeep（长期约束/底线，不衰减）、done（已完成退场，可逆落 _stash/）、stash（落入 _stash/ 永不注入）与 drop（丢弃）。",
      inputSchema: {
        keep: z.array(z.string()).optional().default([]).describe("短期任务焦点条目（超过2个压缩周期或6小时自动落 _stash/ 退场）"),
        longKeep: z.array(z.string()).optional().default([]).describe("长期底线/约束条目（不参与周期自动衰减）"),
        done: z.array(z.string()).optional().default([]).describe("标记已完成并安全退出 keep 池的条目（自动落 _stash/ + L0 审计）"),
        stash: z.array(z.union([z.string(), z.object({ title: z.string().optional(), content: z.string() })])).optional().default([]),
        drop: z.array(z.string()).optional().default([]),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const cycleCount = args.conversationId ? loadCycleState(args.conversationId).cycleCount || 0 : 0;
        const res = executeTriage(root, { ...args, cycleCount });
        noteProgress(args, res, "triage");
        return toolResult(res, "分流失败");
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 14. ledger_lock
  server.registerTool(
    "ledger_lock",
    {
      title: "锁定当前对话到子项目",
      description: "将本场对话持久化锁定到指定子项目目录（保存在 PLUGIN_DATA，不污染工作区）；传 target='off' 解除锁定。",
      inputSchema: {
        target: z.string().optional().describe("子项目路径或 'off' 解除锁定；不传则查看当前状态"),
        ...sessionInput,
      },
    },
    async (input) => {
      try {
        const { args, resolved } = resolveRequest(input);
        const res = args.target ? setSessionLock(args.sessionId, args.target, args.cwd) : resolved;
        return okResult({ ok: true, conversationId: args.sessionId, ...res });
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 15. ledger_goals
  server.registerTool(
    "ledger_goals",
    {
      title: "维护目标树卡片",
      description: "读取目标树(op='tree'/list)或新建/更新目标卡片(op='write')。",
      inputSchema: {
        op: z.enum(["tree", "list", "read", "write"]).default("tree"),
        includeRetired: z.boolean().optional(),
        key: z.string().optional().describe("目标编号，如 g1"),
        title: z.string().optional(),
        parent: z.string().optional().describe("父目标编号"),
        status: z.string().optional().describe("进行中 / 已完成 / 阻塞 / 作废"),
        body: z.string().optional(),
        ifMatch: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        if (args.op === "tree" || args.op === "list") {
          return okResult({ ok: true, ...renderGoalTree(root, args) });
        }
        if (args.op === "read") {
          const card = readCard(root, "goals", args.key);
          return card ? okResult({ ok: true, card }) : errResult(`未找到目标卡 ${args.key}`);
        }
        const fields = {};
        if (args.parent) fields["父目标"] = args.parent;
        if (args.status) fields["状态"] = args.status;
        const res = writeCard(root, "goals", args.key, {
          title: args.title,
          fields,
          body: args.body,
          ifMatch: args.ifMatch,
        });
        return res.ok ? okResult(res) : errResult(res.error, res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 16. ledger_lessons
  server.registerTool(
    "ledger_lessons",
    {
      title: "维护经验与教训卡片",
      description: "V5 经验/教训卡：add 新增，revise 纠偏留痕，supersede 新条替代旧条，retire 退役。rm 要求 id，逻辑退役而非物理删除。list 默认隐藏退役卡，includeRetired=true 查看历史。兼容旧 read/write。",
      inputSchema: {
        op: z.enum(["list", "add", "rm", "revise", "supersede", "retire", "read", "write"]).default("list"),
        id: z.string().optional().describe("revise/supersede/retire/rm 的目标编号，如 L7 或 E2"),
        type: z.enum(["经验", "教训"]).optional().describe("新增默认教训，list 可按类型过滤"),
        kind: z.string().optional().describe("教训：尺子错/夹具错/守卫错/假设错/记录错/其他；经验：机制/入口/约定/速查/其他"),
        symptom: z.string().optional(),
        cause: z.string().optional().describe("新增教训必填根因"),
        source: z.string().optional().describe("新增经验必填出处：文件行号、探针或实测命令"),
        fix: z.string().optional(),
        scope: z.string().optional(),
        files: headerFields.files,
        triggers: headerFields.triggers,
        summary: z.string().optional().describe("不超过 60 字的独立结论，用于动态唤醒"),
        status: statusSchema.optional().describe("默认 active；退役默认 deprecated"),
        customLabel: headerFields.customLabel,
        supersedes: headerFields.supersedes,
        reason: z.string().optional().describe("说明纠偏、替代或退役原因"),
        includeRetired: z.boolean().optional(),
        preview: z.boolean().optional().describe("仅预览格式，不落盘"),
        key: z.string().optional().describe("卡片编号，如 L1"),
        title: z.string().optional(),
        category: z.enum(["经验", "教训"]).optional(),
        sourceOrRootCause: z.string().optional().describe("出处（经验）或根因（教训）"),
        body: z.string().optional(),
        ifMatch: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args, context } = resolveRequest(input);
        const v5 = runV5Tool("ledger_lessons", args, context);
        if (v5 !== undefined) return toolResult(v5, "经验教训操作失败");
        if (args.op === "list") return okResult({ ok: true, cards: listCards(root, "lessons") });
        if (args.op === "read") {
          const card = readCard(root, "lessons", args.key || args.id);
          return card ? okResult({ ok: true, card }) : errResult(`未找到经验教训卡 ${args.key || args.id}`);
        }
        if (args.op !== "write") return errResult(`不支持的经验教训操作：${args.op}`);
        const category = args.category || args.type || "教训";
        const fields = { "类型": category };
        if (args.sourceOrRootCause) {
          fields[category === "经验" ? "出处" : "根因"] = args.sourceOrRootCause;
        }
        const res = writeCard(root, "lessons", args.key, {
          title: args.title,
          fields,
          body: args.body,
          ifMatch: args.ifMatch,
        });
        return res.ok ? okResult(res) : errResult(res.error, res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 17. ledger_index
  server.registerTool(
    "ledger_index",
    {
      title: "生成卡片多维索引表",
      description: "为 decisions/goals/lessons 生成融合模型判断(3.0)、新近度(1.5)、稳定性(0.8)与星级(1.0)的多维排序索引表，自动降权作废卡。",
      inputSchema: {
        kind: z.enum(["decisions", "goals", "lessons"]).default("decisions"),
        modelScores: z.record(z.string(), z.number()).optional(),
        includeRetired: z.boolean().optional(),
        writeCache: z.boolean().optional().default(true),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(buildCardIndex(root, args.kind, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 18. ledger_search
  server.registerTool(
    "ledger_search",
    {
      title: "全记忆面确定性检索",
      description: "零 AI、只读、确定性按词检索全记忆面（核心六类 + 归档 + 分流碎片 + 扩展记忆）。返回 ref + 分数 + 命中词 + 单行片段。",
      inputSchema: {
        query: z.string().describe("检索关键词"),
        scopes: z.array(z.string()).optional(),
        page: z.number().optional().default(1),
        pageSize: z.number().optional().default(20),
        unified: z.boolean().optional().describe("是否启用 Phase 2 统一 13 面检索（含覆盖率与精确行号）"),
        evidence: z.boolean().optional().describe("是否附带跨面证据组合与冲突提示"),
        external: z.boolean().optional().describe("是否在统一检索中纳入项目源码与文档范围"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(searchMemory(root, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 19. ledger_extension
  server.registerTool(
    "ledger_extension",
    {
      title: "管理自定义扩展记忆",
      description: "列出/注册/读写/移除 6 种模式的自定义扩展记忆（decisions/active/journal/goals/lessons/plain）。",
      inputSchema: {
        op: z.enum(["list", "register", "read", "write", "remove"]).default("list"),
        id: z.string().optional(),
        name: z.string().optional(),
        mode: z.enum(["decisions", "active", "journal", "goals", "lessons", "plain"]).optional(),
        description: z.string().optional(),
        injectSummary: z.boolean().optional(),
        key: z.string().optional(),
        content: z.string().optional(),
        writeMode: z.enum(["append", "replace"]).optional().default("append"),
        deleteFiles: z.boolean().optional().default(false),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        if (args.op === "list") return okResult({ ok: true, items: listExtensions(root) });
        if (args.op === "register") return okResult(registerExtension(root, args));
        if (args.op === "read") return okResult(readExtension(root, { id: args.id, key: args.key }));
        if (args.op === "write") return okResult(writeExtension(root, { id: args.id, key: args.key, content: args.content, mode: args.writeMode }));
        if (args.op === "remove") return okResult(removeExtension(root, args.id, { deleteFiles: args.deleteFiles }));
        return errResult(`不支持的扩展操作: ${args.op}`);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 20. ledger_propose_principle
  server.registerTool(
    "ledger_propose_principle",
    {
      title: "提议根本原则（仅提议）",
      description: "向使用者提议一条新的根本原则。模型无权直接生效，需使用者在「台账工作台 → 原则审批」中亲自批准。",
      inputSchema: {
        title: z.string(),
        content: z.string(),
        rationale: z.string().optional(),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        return okResult(proposePrinciple(root, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 21. ledger_principles_access
  server.registerTool(
    "ledger_principles_access",
    {
      title: "查询或请求原则修改授权窗口",
      description: "检查当前项目是否存在使用者开启的限时授权窗口；若未开启，返回引导说明请使用者在工作台开启。",
      inputSchema: {
        reason: z.string().optional().describe("申请修改根本原则的理由"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const status = getPrincipleAuthStatus(root);
        return okResult({
          ok: true,
          ...status,
          instruction: status.active
            ? "当前授权窗口有效，可调用 ledger_write({target:'principles', ...}) 执行单次修改（将触发弹窗二次确认）。"
            : "当前无有效授权窗口。请使用者打开右侧或左侧「台账工作台 → 原则审批」标签页亲自点击「开启限时授权窗口」。",
          reason: args.reason || "",
        });
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 22. ledger_compact
  server.registerTool(
    "ledger_compact",
    {
      title: "高保真压缩编排与逐字胶囊固化",
      description: "遵循「先记台账与分流，再压缩」周期硬门：校验本周期落盘与分流后，将逐字胶囊成品落盘至 _ledger-log/YYYY-MM/weekN/capsules/，追加被压段索引（shadowed.json），并生成可供 /compact 使用的高保真保留重点。",
      inputSchema: {
        note: z.string().optional().describe("压缩前补充备注"),
        force: z.boolean().optional().default(false).describe("紧急绕过收尾硬门（默认 false，常规严禁绕过）"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const res = runHighFidelityCompaction({
          projectRoot: root,
          conversationId: args.sessionId,
          source: "manual",
          note: args.note || "",
          force: Boolean(args.force),
        });
        return res.ok ? okResult(res) : errResult(res.error || "高保真压缩被收尾硬门拦截", res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 23. ledger_checkpoint（带对话内联 UI 卡片）
  server.registerTool(
    "ledger_checkpoint",
    {
      title: "阶段检查点选择卡",
      description: "向使用者呈现四选一检查点（记录台账 / 记录并压缩 / 记录并交接 / 跳过），支持内联工作台交互。",
      inputSchema: {
        summary: z.string().optional(),
        ...projectInput,
      },
      _meta: {
        ui: { resourceUri: WORKBENCH_APP_URI },
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const status = getProjectStatus(root, args.conversationId);
        return okResult({
          ok: true,
          viewMode: "checkpoint",
          summary: args.summary || "当前阶段已完成，请选择下一步动作。",
          options: [
            { id: "record", label: "记录台账（ledger_write + L1）" },
            { id: "compact", label: "记录并高保真压缩（固化胶囊 + /compact）" },
            { id: "handoff", label: "记录并生成交接单（ledger_handoff）" },
            { id: "skip", label: "跳过，继续当前工作" },
          ],
          status,
        });
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 24. ledger_map（Phase 3 大记忆地图）
  server.registerTool(
    "ledger_map",
    {
      title: "大记忆地图导航、沿革查询、原文翻页与整理事务",
      description:
        "大记忆地图（Big Memory Map）：全记忆面导航与覆盖率（overview）、多维/历史日期/当前态检索（query）、连续原文前后翻页（expand）、逐字出现频次（occurrences）、双日期对比（diff）、主线与关系登记（relate）、自由笔记登记（register_note）、评估/分批整理/合并/撤销与离线总图（curate）、跨目录同源冲突处理（origin）、非递归审计回查（audit）。只管记忆，不替使用者定工作流。",
      inputSchema: {
        op: z.enum(["overview", "query", "expand", "occurrences", "diff", "relate", "register_note", "curate", "origin", "audit"]),
        query: z.string().optional().describe("检索词、卡号、对象/别称或逐字引用"),
        scopes: z.array(z.string()).optional().describe("可选范围过滤"),
        status: z.string().optional().describe("可选卡片状态过滤"),
        asOf: z.string().optional().describe("YYYY-MM-DD 历史视角日期"),
        fromDate: z.string().optional().describe("op=diff 起始日期 YYYY-MM-DD"),
        toDate: z.string().optional().describe("op=diff 结束日期 YYYY-MM-DD"),
        threadId: z.string().optional().describe("可选主线 ID 过滤"),
        purpose: z.enum(["current", "history"]).optional().describe("已合并旧编号的查询意图"),
        excludeRefs: z.array(z.string()).optional().describe("仅本轮排除的引用路径"),
        limit: z.number().optional().describe("返回条数上限"),
        expandAll: z.boolean().optional().describe("op=occurrences 时是否展开全部时间线命中"),
        address: z.string().optional().describe("op=expand 事件地址 ev:<scope>:<ref>@<ver>#L<start>-L<end>"),
        scope: z.string().optional().describe("op=expand 时的范围"),
        ref: z.string().optional().describe("op=expand 或 op=audit 时的相对文件路径"),
        version: z.string().optional().describe("op=expand 时的期望版本前缀"),
        line: z.number().optional().describe("op=expand 时的中心行号"),
        startLine: z.number().optional().describe("显式起始行号"),
        endLine: z.number().optional().describe("显式结束行号"),
        beforeLines: z.number().optional().describe("向前扩展行数"),
        afterLines: z.number().optional().describe("向后扩展行数"),
        relation: z.record(z.string(), z.any()).optional().describe("op=relate 时的关系对象"),
        thread: z.record(z.string(), z.any()).optional().describe("op=relate 时的主线对象"),
        relPath: z.string().optional().describe("op=register_note 时的相对路径"),
        title: z.string().optional().describe("op=register_note 时的标题"),
        management: z.enum(["readonly", "managed", "extract"]).optional().describe("自由笔记托管模式"),
        outsideMemory: z.boolean().optional().describe("自由笔记是否位于记忆目录外"),
        note: z.string().optional().describe("简短说明或审计备注"),
        curateAction: z.enum(["plan", "batch", "undo_batch", "merge", "undo_merge", "render_offline"]).optional().describe("op=curate 子动作"),
        batchSize: z.number().optional().describe("整理批大小"),
        dryRun: z.boolean().optional().describe("仅预览整理，不写文件"),
        keys: z.array(z.string()).optional().describe("指定整理的卡片编号"),
        reviews: z.array(z.object({
          key: z.string(),
          version: z.string(),
          summary: z.string(),
        }).strict()).optional().describe("curateAction=batch 时的语义核实记录"),
        allowHighImpact: z.boolean().optional().describe("确认高影响范围整理"),
        batchId: z.string().optional().describe("undo_batch 时的批次 ID"),
        canonicalKey: z.string().optional().describe("merge 时的目标主卡号"),
        mergeKeys: z.array(z.string()).optional().describe("merge 时的被合并卡号列表"),
        sources: z.array(z.record(z.string(), z.any())).optional().describe("merge 时的来源角色说明"),
        mergeId: z.string().optional().describe("undo_merge 时的合并 ID"),
        reason: z.string().optional().describe("合并/撤销/同源冲突解决理由"),
        originMode: z.enum(["branch", "independent_copy", "moved"]).optional().describe("op=origin 处理方式"),
        auditAction: z.enum(["query", "record_outcome"]).optional().describe("op=audit 子动作"),
        auditId: z.string().optional().describe("record_outcome 时的目标审计 ID"),
        continuationOk: z.boolean().optional().describe("模型实际接续是否成功"),
        adoption: z.enum(["unknown", "fetched", "cited", "verified"]).optional().describe("观察到的采用证据"),
        stage: z.string().optional().describe("审计阶段过滤或更新"),
        onlyDeliveryMismatch: z.boolean().optional().describe("仅筛选送达与接续不一致的审计记录"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const res = runLedgerMapTool(root, args, { sessionId: args.conversationId });
        return res?.ok === false ? errResult(res.reason || res.error || "ledger_map 执行失败", res) : okResult(res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // 25. ledger_opinions（Phase 3 项目共用意见暂存）
  server.registerTool(
    "ledger_opinions",
    {
      title: "项目级共用意见暂存（仅在用户询问或点名处理时使用）",
      description:
        "读写插件页与记忆枢纽控制台共用的项目级意见暂存（list/add/resolve/dismiss/delete）。遵循 M63/M67：用户未主动询问或点名处理前，不得主动发问或擅自改写记忆。",
      inputSchema: {
        op: z.enum(["list", "add", "resolve", "dismiss", "delete"]),
        status: z.enum(["all", "open", "resolved", "dismissed"]).optional().describe("op=list 过滤状态"),
        id: z.string().optional().describe("意见 ID（resolve/dismiss/delete）"),
        text: z.string().optional().describe("意见正文（add）"),
        targetRef: z.string().optional().describe("可选目标文件相对路径"),
        targetCard: z.string().optional().describe("可选目标卡号（如 D314）"),
        selectedText: z.string().optional().describe("可选摘录片段"),
        page: z.string().optional().describe("可选来源页面"),
        returnLocation: z.string().optional().describe("可选返回定位"),
        sourceSurface: z.string().optional().describe("来源界面标识"),
        userReply: z.string().optional().describe("用户明确答复（resolve）"),
        actionTaken: z.string().optional().describe("用户确认后的处理摘要"),
        appliedTargets: z.array(z.string()).optional().describe("已修改的相对路径列表"),
        ...projectInput,
      },
    },
    async (input) => {
      try {
        const { root, args } = resolveRequest(input);
        const res = runLedgerOpinionsTool(root, args, { sessionId: args.conversationId });
        return res?.ok === false ? errResult(res.reason || res.error || "ledger_opinions 执行失败", res) : okResult(res);
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  // ═════════════════════════════════════════════════════════════════════════
  // 统一「台账工作台」MCP App 入口（aux_pane 侧边栏 + global 左侧全局）
  // ═════════════════════════════════════════════════════════════════════════
  if (!includeAppTools) {
    return server;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 统一工作台入口（MCP Apps 宿主：Antigravity 等）
  // ═════════════════════════════════════════════════════════════════════════
  server.registerTool(
    "open_ledger_workbench",
    {
      title: "打开项目台账工作台",
      description: "在侧边栏或全局页面打开项目台账工作台（集成项目台账看板、原则审批与四页设置面板）。",
      inputSchema: {
        projectRoot: z.string().optional(),
        tab: z.enum(["board", "principles", "settings"]).optional(),
      },
      _meta: {
        ui: { resourceUri: WORKBENCH_APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "项目台账" },
            { type: "global", title: "项目台账" },
          ],
        },
      },
    },
    async (args = {}) => {
      const boot = getWorkbenchBootstrap({
        projectRoot: args.projectRoot,
        workspacePaths: [process.cwd()],
      });
      return okResult({
        ...boot,
        viewMode: "workbench",
        initialTab: args.tab || "board",
      });
    }
  );

  // ═════════════════════════════════════════════════════════════════════════
  // App-Only 前端专属工具（visibility: ["app"]，模型不可见、不可调用）
  // ═════════════════════════════════════════════════════════════════════════
  const APP_ONLY_META = { ui: { visibility: ["app"] } };

  server.registerTool(
    "app_workbench_bootstrap",
    {
      title: "工作台初始化数据",
      inputSchema: { projectRoot: z.string().optional(), conversationId: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => okResult(getWorkbenchBootstrap({ ...args, workspacePaths: [process.cwd()] }))
  );

  server.registerTool(
    "app_workbench_list",
    {
      title: "列出六类核心记忆",
      inputSchema: { projectRoot: z.string(), kind: z.string().optional(), filter: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(listCoreMemoryItems(args.projectRoot, args.kind || "all", args.filter || ""))
  );

  server.registerTool(
    "app_workbench_search",
    {
      title: "工作台全项目分页搜索",
      inputSchema: {
        projectRoot: z.string(),
        query: z.string(),
        page: z.number().optional(),
        pageSize: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) =>
      okResult(
        searchMemory(args.projectRoot, {
          query: args.query,
          scopes: ["active", "journal", "decisions", "goals", "lessons", "principles"],
          page: args.page || 1,
          pageSize: args.pageSize || 20,
        })
      )
  );

  server.registerTool(
    "app_workbench_get_item",
    {
      title: "读取单条记忆详情",
      inputSchema: {
        projectRoot: z.string(),
        kind: z.string(),
        key: z.string(),
        sectionKey: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(getMemoryItemDetail(args.projectRoot, args.kind, args.key, args.sectionKey || null))
  );

  server.registerTool(
    "app_workbench_save_item",
    {
      title: "预览或保存记忆编辑",
      inputSchema: {
        projectRoot: z.string(),
        kind: z.string(),
        key: z.string().optional(),
        expectedKey: z.string().optional(),
        sectionKey: z.string().optional(),
        title: z.string().optional(),
        fields: z.record(z.string(), z.any()).optional(),
        body: z.string().optional(),
        content: z.string().optional(),
        ifMatch: z.string().optional(),
        preview: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(saveOrPreviewMemoryItem(args.projectRoot, args))
  );

  server.registerTool(
    "app_workbench_lock_project",
    {
      title: "看板锁定会话项目",
      inputSchema: { conversationId: z.string(), target: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult({ ok: true, ...setSessionLock(args.conversationId, args.target) })
  );

  server.registerTool(
    "app_workbench_save_settings",
    {
      title: "保存面板设置",
      inputSchema: { patch: z.record(z.string(), z.any()) },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult({ ok: true, settings: savePanelSettings(args.patch || {}) })
  );

  server.registerTool(
    "app_workbench_broadcast_settings",
    {
      title: "推送当前设置到所有活跃对话",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => okResult({ ok: true, broadcast: broadcastSettingsToAll([], true) })
  );

  server.registerTool(
    "app_workbench_extension_op",
    {
      title: "看板管理扩展记忆",
      inputSchema: {
        projectRoot: z.string(),
        op: z.enum(["list", "register", "remove"]).default("list"),
        id: z.string().optional(),
        name: z.string().optional(),
        mode: z.enum(["decisions", "active", "journal", "goals", "lessons", "plain"]).optional(),
        description: z.string().optional(),
        injectSummary: z.boolean().optional(),
        deleteFiles: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(manageExtensionFromBoard(args.projectRoot, args));
      } catch (e) {
        return errResult(e.message);
      }
    }
  );

  server.registerTool(
    "app_principles_list",
    {
      title: "列出原则提案与授权状态",
      inputSchema: { projectRoot: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args = {}) =>
      okResult({
        ok: true,
        proposals: listPrincipleProposals(args.projectRoot || null),
        authWindow: args.projectRoot ? getPrincipleAuthStatus(args.projectRoot) : { active: false },
      })
  );

  server.registerTool(
    "app_principles_decide",
    {
      title: "使用者亲自批准或拒绝原则提案",
      inputSchema: { proposalId: z.string(), approve: z.boolean() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(decidePrincipleProposal(args.proposalId, args.approve))
  );

  server.registerTool(
    "app_principles_grant_window",
    {
      title: "使用者亲自开启原则限时授权窗口",
      inputSchema: { projectRoot: z.string(), minutes: z.number().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(grantPrincipleAuthWindow(args.projectRoot, args.minutes || 10))
  );

  // G4 四大只读回溯视图（全带 APP_ONLY_META 物理隔离，受 8 MiB / 2000 项硬顶约束）
  server.registerTool(
    "app_workbench_archive_list",
    {
      title: "列出归档目录只读清单",
      inputSchema: { projectRoot: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(boardArchiveInventory(args.projectRoot))
  );

  server.registerTool(
    "app_workbench_capsules_list",
    {
      title: "列出逐字胶囊与交接单只读清单",
      inputSchema: { projectRoot: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(boardCapsulesAndHandoffsList(args.projectRoot))
  );

  server.registerTool(
    "app_workbench_read_file",
    {
      title: "只读查看归档/胶囊/交接单原件（8MiB 硬顶）",
      inputSchema: { projectRoot: z.string(), relPath: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(boardReadOnlyFile(args.projectRoot, args.relPath))
  );

  server.registerTool(
    "app_workbench_activity_logs",
    {
      title: "工作台五视图查看活动日志（带游标分页）",
      inputSchema: {
        projectRoot: z.string(),
        view: z.enum(["audit", "milestones", "turns", "files", "tools", "users"]).optional().default("audit"),
        limit: z.number().optional(),
        cursor: z.number().optional().default(0),
        query: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult(boardActivityLogs(args.projectRoot, args))
  );

  server.registerTool(
    "app_workbench_shadowed_index",
    {
      title: "工作台查看被压段永久路标索引（shadowed.json）",
      inputSchema: { conversationId: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => okResult(boardShadowedIndex(args.conversationId || null))
  );

  return server;
}
