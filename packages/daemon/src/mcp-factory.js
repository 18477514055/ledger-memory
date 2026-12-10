/**
 * Antigravity 项目台账 MCP Server（agy-ledger-memory）
 *
 * 暴露：
 * - 23 个标准模型工具（与 DSH dsh-ledger-memory v1.7.0 口径 100% 对应）
 * - 1 个统一「台账工作台」MCP App 入口工具（aux_pane 侧边栏 + global 左侧全局）
 * - 10 个 app-only 前端专属工具（visibility: ["app"]，模型不可见/不可调用，构筑原则审批物理防线）
 * - 1 个 ui://ledger/workbench.html 单文件 HTML 资源
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  CORE_VERSION,
  SETTING_SPECS,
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
  getWorkbenchBootstrap,
  grantPrincipleAuthWindow,
  initProjectLedger,
  listCards,
  listCoreMemoryItems,
  listExtensions,
  listPrincipleProposals,
  loadCycleState,
  manageExtensionFromBoard,
  markLedgerProgress,
  migrateProjectLedger,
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
  runHighFidelityCompaction,
  saveOrPreviewMemoryItem,
  savePanelSettings,
  searchMemory,
  setSessionLock,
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

/** 23 个标准模型工具清单（供离线自检口径对账） */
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

function resolveTargetRoot(args = {}) {
  return resolveProjectRoot({
    projectRoot: args.projectRoot,
    cwd: args.cwd || process.cwd(),
    conversationId: args.conversationId || process.env.AGY_CONVERSATION_ID,
  }).projectRoot;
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
      description: "只读报告当前项目的台账状态（V3/V2、修订号、行数上限、卡片数量、日志开关与锁定状态）。",
      inputSchema: {
        projectRoot: z.string().optional().describe("可选，显式指定项目根目录"),
        conversationId: z.string().optional().describe("可选，会话 ID"),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
          return okResult({ ok: true, card });
        }
        const cards = listCards(root, target).map((c) => ({
          key: c.key,
          title: c.title,
          stars: c.stars,
          isDeprecated: c.isDeprecated,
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
      description: "写回活跃台账(active)、决策卡(decisions)、回合流水(journal)或经授权的根本原则(principles)。支持 ifRevision/ifMatch 冲突保护与 preview 预览。",
      inputSchema: {
        target: z.enum(["active", "ledger", "journal", "decisions", "goals", "lessons", "principles"]).default("active"),
        mode: z.enum(["append", "replace"]).default("append"),
        entry: z.string().optional().describe("卡片编号（target 为卡片类时使用，如 D1）"),
        title: z.string().optional(),
        fields: z.record(z.string(), z.any()).optional(),
        body: z.string().optional(),
        content: z.string().optional(),
        summary: z.string().optional().describe("本次变更摘要（写入变更登记与 L0 日志）"),
        ifRevision: z.number().optional().describe("活跃台账期望修订号"),
        ifMatch: z.string().optional().describe("期望 ETag（CAS 冲突保护）"),
        preview: z.boolean().optional().describe("仅生成协议格式预览，不落盘"),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        const target = args.target === "ledger" ? "active" : args.target;
        let res;
        if (target === "active") {
          res = writeActiveLedger(root, {
            mode: args.mode,
            content: args.content ?? args.body ?? "",
            summary: args.summary || "更新台账",
            ifRevision: args.ifRevision,
            ifMatch: args.ifMatch,
            conversationId: args.conversationId,
            preview: args.preview,
          });
        } else if (target === "journal") {
          res = appendJournalEntry(root, {
            content: args.content ?? args.body ?? "",
            conversationId: args.conversationId,
          });
        } else if (target === "principles") {
          res = writePrinciplesWithAuth(root, {
            content: args.content ?? args.body ?? "",
            conversationId: args.conversationId,
          });
        } else {
          res = writeCard(root, target, args.entry, {
            title: args.title,
            fields: args.fields,
            body: args.body,
            content: args.content,
            ifMatch: args.ifMatch,
            preview: args.preview,
          });
        }
        if (res?.ok && !args.preview && args.conversationId) {
          markLedgerProgress(args.conversationId, {
            kind: "write",
            receipt: `写入 ${target}${args.entry ? `/${args.entry}` : ""}${args.summary ? `：${args.summary}` : ""}`,
          });
        }
        return res?.ok ? okResult(res) : errResult(res?.error || "写入失败", res);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
      description: "将最旧的已完成条目移入只追加归档目录 _ledger-archive/YYYY-MM/weekN（只追加不删除；支持 verifySource 守卫校验连续原文）。",
      inputSchema: {
        entriesText: z.string().describe("要移入归档的已完成条目正文"),
        remainingActiveText: z.string().optional().describe("可选，精简后的剩余活跃台账全文"),
        reason: z.string().optional(),
        verifySource: z.boolean().optional().default(false).describe("是否严格校验 entriesText 逐字连续存在于原活跃台账"),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        const res = archiveActiveEntries(root, args);
        return res.ok ? okResult(res) : errResult(res.error || "归档失败", res);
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
      description: "检查既有项目台账是否符合 V3/V2 预期与指纹健康度；支持清单丢失时通过指纹反查重建，以及 stampAll=true 仅在记忆目录内补铺三处指纹。",
      inputSchema: {
        fix: z.boolean().optional().default(false),
        stampAll: z.boolean().optional().default(false).describe("配合 fix=true 为记忆目录内未签指纹的文件补铺三处指纹"),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
      description: "检测旧代次协议并执行：V3/V2→V4 中立协议升级(op='v4'，零目录搬家)、V2→V3 隔离目录迁移(op='v3')、或拆分卡片(op='split')，默认 dryRun=true 干跑预览。",
      inputSchema: {
        op: z.enum(["v4", "v3", "split"]).default("v4"),
        dryRun: z.boolean().optional().default(true),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        return okResult(migrateProjectLedger(root, { op: args.op, dryRun: args.dryRun }));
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
        projectRoot: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        return okResult(queryActivityLogs(root, args));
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
      description: "追加一条带秒级时间戳的 L1 回合工作小结与下一步；压缩或新会话时会自动抽取为「最近的工作」。",
      inputSchema: {
        summary: z.string().describe("本回合完成了什么（一句话核心产出）"),
        nextStep: z.string().optional().describe("下一步建议"),
        files: z.array(z.string()).optional().describe("涉及的变更文件"),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        const res = writeTurnSummaryL1(root, args);
        if (res.ok && args.conversationId) {
          markLedgerProgress(args.conversationId, { kind: "write" });
        }
        return okResult(res);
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
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const cid = args.conversationId || process.env.AGY_CONVERSATION_ID || "default";
        const root = resolveTargetRoot(args);
        const manifest = readManifest(root);
        const settings = resolveEffectiveSettings(manifest);
        const res = recallTranscript(cid, {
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        const cycleCount = args.conversationId ? loadCycleState(args.conversationId).cycleCount || 0 : 0;
        const res = executeTriage(root, { ...args, cycleCount });
        if (res.ok && args.conversationId) {
          markLedgerProgress(args.conversationId, { kind: "triage" });
        }
        return okResult(res);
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
        conversationId: z.string().optional(),
        cwd: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const cid = args.conversationId || process.env.AGY_CONVERSATION_ID || "default";
        if (!args.target) {
          const resolved = resolveProjectRoot({ cwd: args.cwd || process.cwd(), conversationId: cid });
          return okResult({ ok: true, conversationId: cid, ...resolved });
        }
        const res = setSessionLock(cid, args.target, args.cwd || process.cwd());
        return okResult({ ok: true, conversationId: cid, ...res });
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
        key: z.string().optional().describe("目标编号，如 g1"),
        title: z.string().optional(),
        parent: z.string().optional().describe("父目标编号"),
        status: z.string().optional().describe("进行中 / 已完成 / 阻塞 / 作废"),
        body: z.string().optional(),
        ifMatch: z.string().optional(),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        if (args.op === "tree" || args.op === "list") {
          return okResult({ ok: true, ...renderGoalTree(root) });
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
      description: "列出/读取/写入经验教训卡（经验需注明出处，教训需注明根因）。",
      inputSchema: {
        op: z.enum(["list", "read", "write"]).default("list"),
        key: z.string().optional().describe("卡片编号，如 L1"),
        title: z.string().optional(),
        category: z.enum(["经验", "教训"]).optional().default("教训"),
        sourceOrRootCause: z.string().optional().describe("出处（经验）或根因（教训）"),
        body: z.string().optional(),
        ifMatch: z.string().optional(),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        if (args.op === "list") {
          return okResult({ ok: true, cards: listCards(root, "lessons") });
        }
        if (args.op === "read") {
          const card = readCard(root, "lessons", args.key);
          return card ? okResult({ ok: true, card }) : errResult(`未找到经验教训卡 ${args.key}`);
        }
        const fields = { "类型": args.category };
        if (args.sourceOrRootCause) {
          fields[args.category === "经验" ? "出处" : "根因"] = args.sourceOrRootCause;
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
        writeCache: z.boolean().optional().default(true),
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
        const cid = args.conversationId || process.env.AGY_CONVERSATION_ID || "default";
        const res = runHighFidelityCompaction({
          projectRoot: root,
          conversationId: cid,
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
        projectRoot: z.string().optional(),
        conversationId: z.string().optional(),
      },
      _meta: {
        ui: { resourceUri: WORKBENCH_APP_URI },
      },
    },
    async (args) => {
      try {
        const root = resolveTargetRoot(args);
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

