/** Pi 原生单文件扩展。安装器只替换 Core 入口；生命周期与工具均在本进程离线执行。 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

const CORE_ENTRY = "__LEDGER_CORE_ENTRY__";
const platform = "pi";
let corePromise: Promise<any> | undefined;
function loadCore() {
	return corePromise ??= import(pathToFileURL(CORE_ENTRY).href);
}
function home() {
	return process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory");
}
function config(file: string) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}
function isEnabled() {
	const dir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
	return config(path.join(dir, "ledger-memory.json"))?.enabled !== false &&
		config(path.join(home(), "platform-state.json"))?.enabled?.pi !== false;
}

// Daemon 只收同步/审计通知，绝不负责工具执行；不转发对话或工具正文。
function notify(pathname: string, body: Record<string, unknown>) {
	if (process.env.LEDGER_NO_DAEMON_BRIDGE === "1") return;
	try {
		const st = config(path.join(home(), "daemon.json"));
		if (!st?.port || !st?.token) return;
		const req = http.request({
			hostname: "127.0.0.1", port: st.port, path: pathname, method: "POST", timeout: 300,
			headers: { Authorization: `Bearer ${st.token}`, "Content-Type": "application/json; charset=utf-8" },
		}, res => res.resume());
		req.on("error", () => {}).on("timeout", () => req.destroy()).on("socket", socket => socket.unref());
		req.end(JSON.stringify(body));
	} catch { /* Daemon 未运行不影响本地能力 */ }
}
const audit = (entry: Record<string, unknown>) => notify("/api/audit/record", entry);
function result(data: unknown) {
	return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data ?? null, null, 2) }], details: data };
}
function identity(ctx: ExtensionContext) {
	const cwd = ctx.cwd;
	const conversationId = ctx.sessionManager.getSessionId();
	return { platform, conversationId, cwd, workspacePaths: [cwd], transcriptPath: ctx.sessionManager.getSessionFile() ?? null };
}
function target(core: any, ctx: ExtensionContext, projectRoot?: string) {
	const input = identity(ctx);
	const sessionId = core.normalizeSessionKey(input.conversationId, platform);
	const root = core.resolveProjectRoot({ ...input, conversationId: sessionId, projectRoot }).projectRoot;
	return { root, sessionId, input };
}

// Pi 1.7 以 JSON Schema 校验参数；不依赖 Pi 的运行时重导出或仓库 node_modules。
const str = { type: "string" }, num = { type: "integer" }, bool = { type: "boolean" };
const choices = (...values: string[]) => ({ type: "string", enum: values });
const array = (items: object) => ({ type: "array", items });
const strings = array(str);
const object = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const anyObj = { type: "object", additionalProperties: true };
const hotState = object({ cursor: str, nextAction: str, deadEnds: strings, tempRules: strings });
const v5Fields = {
	status: str, customLabel: str, confidence: str, scope: strings, triggers: strings, files: strings,
	supersedes: strings, replacedBy: str, summary: str, progress: str, rationale: str,
};
const cardKind = choices("decisions", "goals", "lessons");
const docKind = choices("active", "ledger", "journal", "principles", "decisions", "goals", "lessons");
const cardArgs = { key: str, title: str, body: str, ifMatch: str };
const tools: [string, string, Record<string, object>, string[]?][] = [
	["ledger_status", "只读查看项目协议、修订号、行数及卡片统计。", {}],
	["ledger_init", "初始化项目台账，默认 V4；仅在使用者同意后执行。", { protocol: choices("v4", "v3"), maxActiveLines: num }],
	["ledger_read", "读取台账、清单或卡片；entry 如 D1/g1/L1，留空列卡。", {
		target: choices(...docKind.enum, "manifest"), entry: str, includeRetired: bool,
	}],
	["ledger_write", "写台账（默认追加）、稳定事项、流水或单卡；原则需工作台限时授权。决策支持 v5 元数据。", {
		target: docKind, mode: choices("append", "replace"), content: str, summary: str, entry: str, title: str, body: str,
		ifRevision: num, ifMatch: str, preview: bool, v5: object(v5Fields), hotState,
		workItem: anyObj, workAction: choices("list", "read", "merge", "restore", "maintain"),
		workRef: str, activeHash: str, newActive: str, cursor: num,
	}],
	["ledger_archive", "按连续原文 entriesText 归档，或 plan=true 后带 ifRevision 和 blocks 分层归档。", {
		entriesText: str, remainingActiveText: str, reason: str, verifySource: bool, entries: str, newActive: str, label: str, ifMatch: str,
		plan: bool, blocks: strings, ifRevision: num, tier: { type: "integer", enum: [1, 2, 3] }, pointer: str, summary: str, taskContext: str,
	}],
	["ledger_conform", "只读检查台账，显式 fix=true 才修复。", { fix: bool, stampAll: bool }],
	["ledger_migrate", "协议升级。v4/v3/split 默认预览；v5 取批次，v5_commit 提交。", {
		op: choices("v4", "v3", "split", "v5", "v5_commit", "rebind_project"), dryRun: bool, apply: bool, batchSize: num,
		fromProjectId: str, allowStaleSeal: bool, updates: array(object({ ...v5Fields, relPath: str, kind: cardKind, key: str, title: str }, ["status"])),
	}],
	["ledger_note", "一次性排查记录，不创建台账。", { title: str, symptom: str, rootCause: str, conclusion: str, processSteps: str }, ["title", "symptom", "rootCause", "conclusion"]],
	["ledger_log", "分页查询项目 L0–L4 活动日志。", {
		level: choices("all", "L0", "L1", "L2", "L3", "L4"), view: choices("audit", "milestones", "turns", "files", "tools", "users"), limit: num, cursor: num, query: str,
	}],
	["ledger_log_write", "追加 L1 回合小结及下一步，可同时更新热状态。", { summary: str, nextStep: str, files: strings, hotState }, ["summary"]],
	["ledger_recall", "只读当前 Pi 分支的可见文字，先 index 再 events + seqs；序号按分支条目从 0 起。", {
		mode: choices("index", "events", "range"), seqs: array(num), fromSeq: num, toSeq: num,
	}],
	["ledger_handoff", "生成交接单，下次开局提供指针。", { title: str, summary: str, completed: strings, pending: strings, risks: strings, nextSteps: strings }, ["summary"]],
	["ledger_triage", "分流为短期焦点、长期约束、已完成、存档、丢弃。", {
		keep: strings, longKeep: strings, done: strings, stash: array({ anyOf: [str, object({ title: str, content: str }, ["content"])] }), drop: strings,
	}],
	["ledger_lock", "target 为子项目目录；off 解除，省略时查询。", { target: str, release: bool }],
	["ledger_goals", "查看目标树、读取或写入目标卡。", { ...cardArgs, op: choices("tree", "list", "read", "write"), parent: str, status: str }],
	["ledger_lessons", "经验须有出处，教训须有根因；支持修订、替代与逻辑退役。", {
		...cardArgs, op: choices("list", "read", "write", "add", "revise", "supersede", "retire", "rm"), id: str,
		category: choices("经验", "教训"), type: choices("经验", "教训"), sourceOrRootCause: str, kind: str, symptom: str,
		cause: str, source: str, fix: str, scope: str, files: strings, triggers: strings, summary: str, status: str, customLabel: str,
		supersedes: strings, reason: str, includeRetired: bool, preview: bool,
	}],
	["ledger_index", "生成卡片索引，默认只读。", { kind: cardKind, modelScores: { type: "object", additionalProperties: { type: "number" } }, writeCache: bool }],
	["ledger_search", "全记忆面关键词检索，支持 13 面统一检索与跨面证据；limit 是 pageSize 的兼容别名。", {
		query: str, scopes: strings, limit: num, page: num, pageSize: num, unified: bool, evidence: bool, external: bool,
	}, ["query"]],
	["ledger_extension", "列出、注册、读写、移除自定义记忆。", {
		op: choices("list", "register", "read", "write", "remove"), id: str, name: str, mode: choices("decisions", "goals", "lessons", "plain", "active", "journal"),
		description: str, injectSummary: bool, key: str, content: str, writeMode: choices("append", "replace"), deleteFiles: bool,
	}],
	["ledger_propose_principle", "向使用者提议根本原则变更，仅提交待审提案。", { title: str, content: str, rationale: str }, ["title", "content"]],
	["ledger_principles_access", "查询原则授权窗口；只能由使用者在工作台开启。", { reason: str }],
	["ledger_compact", "通过本周期落盘与分流检查后，请求 Pi 原生异步压缩。", { note: str }],
	["ledger_checkpoint", "阶段检查点：请求使用者选择记录、压缩、交接或跳过；不会自行执行。", { summary: str }],
	["ledger_map", "大记忆地图：全记忆面总览、多维/历史日期检索、连续原文翻页、逐字出现频次、双日期对比、关系/自由笔记登记、整理与撤销事务、同源冲突与非递归审计。", {
		op: choices("overview", "query", "expand", "occurrences", "diff", "relate", "register_note", "curate", "origin", "audit"),
		query: str, scopes: strings, status: str, asOf: str, fromDate: str, toDate: str, threadId: str,
		purpose: choices("current", "history"), excludeRefs: strings, limit: num, expandAll: bool,
		address: str, scope: str, ref: str, version: str, line: num, startLine: num, endLine: num, beforeLines: num, afterLines: num,
		relation: anyObj, thread: anyObj, relPath: str, title: str,
		management: choices("readonly", "managed", "extract"), outsideMemory: bool, note: str,
		curateAction: choices("plan", "batch", "undo_batch", "merge", "undo_merge", "render_offline"),
		batchSize: num, dryRun: bool, keys: strings,
		reviews: array(object({ key: str, version: str, summary: str }, ["key", "version", "summary"])),
		allowHighImpact: bool, batchId: str, canonicalKey: str, mergeKeys: strings, sources: array(anyObj),
		mergeId: str, reason: str, originMode: choices("branch", "independent_copy", "moved"),
		auditAction: choices("query", "record_outcome"), auditId: str, continuationOk: bool,
		adoption: choices("unknown", "fetched", "cited", "verified"), stage: str, onlyDeliveryMismatch: bool,
	}, ["op"]],
	["ledger_opinions", "项目级共用意见暂存（list/add/resolve/dismiss/delete），仅在用户主动询问或点名处理时使用。", {
		op: choices("list", "add", "resolve", "dismiss", "delete"),
		status: choices("all", "open", "resolved", "dismissed"), id: str, text: str,
		targetRef: str, targetCard: str, selectedText: str, page: str, returnLocation: str,
		sourceSurface: str, userReply: str, actionTaken: str, appliedTargets: strings,
	}, ["op"]],
];

type Args = Record<string, any>;
function recall(ctx: ExtensionContext, args: Args, budget: number) {
	const mode = args.mode || "index";
	if (mode === "events" && !args.seqs?.length) return { ok: false, error: "events 需要 seqs。" };
	const branch = ctx.sessionManager.getBranch();
	const items = [];
	let used = 0, truncated = false;
	for (const [seq, entry] of branch.entries()) {
		if (mode === "events" ? !args.seqs.includes(seq) : seq < (args.fromSeq ?? 0) || seq > (args.toSeq ?? Infinity)) continue;
		if (entry.type !== "message" && entry.type !== "compaction") continue;
		const msg = entry.type === "message" ? entry.message : { role: "compaction", content: entry.summary };
		if (!("content" in msg)) continue;
		const { role, content: body } = msg;
		const text = typeof body === "string" ? body : body.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
		const row = { seq, type: role, time: entry.timestamp, chars: text.length };
		const remaining = budget - used - JSON.stringify(row).length - 20;
		if (remaining <= 0) { truncated = true; break; }
		const item = mode === "index" ? { ...row, summary: text.slice(0, 120) } : { ...row, content: text.slice(0, remaining) };
		items.push(item);
		used += JSON.stringify(item).length;
		if (mode !== "index" && text.length > remaining) { truncated = true; break; }
	}
	return { ok: true, mode, truncated, ...(mode === "index" ? { items } : { events: items }) };
}

async function runTool(core: any, ctx: ExtensionContext, name: string, args: Args) {
	const { root, sessionId, input } = target(core, ctx, args.projectRoot ?? args.root);
	const a = { ...args, conversationId: sessionId } as Args;
	const settings = () => core.resolveEffectiveSettings(core.readManifest(root), null, platform);
	const v5 = core.runV5Tool(name, args, { projectRoot: root, sessionId, platform });
	if (v5 !== undefined) return v5;
	const t = args.target === "ledger" ? "active" : args.target || "active";
	const content = args.content ?? args.body ?? "";
	switch (name) {
		case "ledger_status": return core.getProjectStatus(root, sessionId);
		case "ledger_init": {
			const out = core.initProjectLedger(root, { protocol: args.protocol, maxActiveLines: args.maxActiveLines });
			if (out?.ok !== false) notify("/api/sync/project", { platform, conversationId: input.conversationId, projectRoot: root });
			return out;
		}
		case "ledger_read": {
			if (t === "manifest") return core.readManifest(root);
			if (!cardKind.enum.includes(t)) return core.readCoreDocument(root, t);
			if (args.entry) {
				const card = core.readCard(root, t, args.entry);
				return card ? core.annotateCardReadWithMap(root, t, args.entry, card) : card;
			}
			return core.listCards(root, t, { includeRetired: args.includeRetired });
		}
		case "ledger_write":
			if (t === "active") return core.writeActiveLedger(root, { ...a, content });
			if (t === "journal" || t === "principles") {
				if (args.preview || args.ifMatch) return { ok: false, error: "该目标不支持 preview / ifMatch，未写入。" };
				const write = t === "journal" ? core.appendJournalEntry : core.writePrinciplesWithAuth;
				return write(root, { content, conversationId: sessionId });
			}
			return core.writeCard(root, t, args.entry, a);
		case "ledger_archive": {
			if (args.ifRevision !== undefined && args.ifRevision !== core.getProjectStatus(root, sessionId).revision) {
				return { ok: false, conflict: true, error: "修订号已变更，请重新读取台账。" };
			}
			return core.archiveActiveEntries(root, { ...a, entriesText: args.entriesText ?? args.entries,
				remainingActiveText: args.remainingActiveText ?? args.newActive, reason: args.reason ?? args.label, verifySource: args.verifySource !== false });
		}
		case "ledger_conform": return core.conformProjectLedger(root, args);
		case "ledger_migrate": return core.migrateProjectLedger(root, { op: args.op || "v4", dryRun: args.dryRun !== false });
		case "ledger_note": return core.writeProblemNote(root, args);
		case "ledger_log": return core.queryActivityLogs(root, args);
		case "ledger_log_write": return core.writeTurnSummaryL1(root, a);
		case "ledger_recall": return recall(ctx, args, settings().recallMaxChars || 24000);
		case "ledger_handoff": return core.writeHandoff(root, a);
		case "ledger_triage": return core.executeTriage(root, { ...a, cycleCount: core.loadCycleState(sessionId).cycleCount || 0 });
		case "ledger_lock": {
			const dest = args.release ? "off" : args.target ?? args.root ?? args.projectRoot;
			return dest ? core.setSessionLock(sessionId, dest, ctx.cwd) : { ok: true, projectRoot: root, lock: core.getSessionLock(sessionId) };
		}
		case "ledger_goals": {
			if (!args.op || ["tree", "list"].includes(args.op)) return core.renderGoalTree(root);
			if (args.op === "read") return core.readCard(root, "goals", args.key);
			const fields: Args = {};
			if (args.parent) fields["父目标"] = args.parent;
			if (args.status) fields["状态"] = args.status;
			return core.writeCard(root, "goals", args.key, { ...a, fields });
		}
		case "ledger_index": return core.buildCardIndex(root, args.kind, { ...args, writeCache: args.writeCache === true });
		case "ledger_search": return core.searchMemory(root, { ...args, pageSize: args.pageSize ?? args.limit });
		case "ledger_extension":
			if (!args.op || args.op === "list") return { ok: true, items: core.listExtensions(root) };
			if (args.op === "register") return core.registerExtension(root, args);
			if (args.op === "read") return core.readExtension(root, args);
			if (args.op === "write") return core.writeExtension(root, { ...args, mode: args.writeMode });
			if (args.op === "remove") return core.removeExtension(root, args.id, { deleteFiles: args.deleteFiles });
			break;
		case "ledger_propose_principle": return core.proposePrinciple(root, a);
		case "ledger_principles_access": return { ok: true, ...core.getPrincipleAuthStatus(root), instruction: "仅使用者可在工作台开启限时授权。" };
		case "ledger_compact": {
			if (!core.readManifest(root) || root !== target(core, ctx).root) return { ok: false, error: "请先锁定已建台账的当前项目。" };
			const gate = core.evaluateCompactionGate(sessionId, settings());
			if (!gate.allowed) return { ok: false, error: gate.reason, gate };
			ctx.compact({ customInstructions: args.note });
			return { ok: true, requested: true, message: "已请求 Pi 压缩，实际结果以宿主事件为准。" };
		}
		case "ledger_checkpoint": {
			const options = ["记录台账", "记录并压缩", "记录并交接", "跳过"];
			const choice = ctx.hasUI ? await ctx.ui.select(args.summary || "阶段检查点", options) : undefined;
			return { ok: true, options, choice: choice ?? null, needsUserChoice: !ctx.hasUI };
		}
		case "ledger_map": return core.runLedgerMapTool(root, args, { sessionId });
		case "ledger_opinions": return core.runLedgerOpinionsTool(root, args, { sessionId });
	}
	return { ok: false, error: `不支持的操作：${name} ${args.op || ""}` };
}

export default function ledgerMemoryPiExtension(pi: ExtensionAPI) {
	for (const [name, description, properties, required] of tools) {
		pi.registerTool({
			name, label: name, description, executionMode: "sequential",
			parameters: object({ ...properties, projectRoot: str, root: str }, required) as TSchema,
			async execute(_id, params, _signal, _update, ctx) {
				if (!isEnabled()) return result({ ok: false, disabled: true, notice: "Pi 台账已暂停。" });
				const core = await loadCore();
				const args = params as Args;
				const out = await runTool(core, ctx, name, args);
				if ((name === "ledger_write" || name === "ledger_log_write") && args.hotState && out?.ok && !out.skipped && !out.preview && !args.preview) {
					try {
						const { root, sessionId } = target(core, ctx, args.projectRoot ?? args.root);
						core.saveV5HotState(root, sessionId, args.hotState, platform);
					} catch { /* 热状态失败不把已成功的主写入误报为失败 */ }
				}
				return result(out);
			},
		});
	}

	// 按 Pi 上下文区分项目/会话，不把 process.cwd 或上一个已退出的会话带进新会话。
	const states = new Map<string, { opening?: string; post?: string; turn: number }>();
	function state(ctx: ExtensionContext) {
		const id = ctx.sessionManager.getSessionId();
		if (!states.has(id)) states.set(id, { turn: 0 });
		return states.get(id)!;
	}
	async function hook(event: string, ctx: ExtensionContext, extra: Args = {}) {
		if (!isEnabled()) return;
		const core = await loadCore();
		return core.dispatchHookLifecycle(event, { ...identity(ctx), ...extra }, { audit });
	}
	pi.on("session_start", async (_event, ctx) => {
		states.delete(ctx.sessionManager.getSessionId());
		if (!isEnabled()) return;
		const core = await loadCore();
		if (core.loadPlatformSettings(platform).piSyncSessionOnStart === false) return;
		const { root, input } = target(core, ctx);
		state(ctx).opening = (await hook("SessionStart", ctx))?.injectText;
		notify("/api/sync/project", { platform, conversationId: input.conversationId, projectRoot: root });
	});
	pi.on("session_shutdown", (_event, ctx) => { states.delete(ctx.sessionManager.getSessionId()); });
	pi.on("before_agent_start", async (event, ctx) => {
		if (!isEnabled()) return;
		const s = state(ctx);
		const userMessage = event.messageType === "custom" ? "" : event.prompt;
		const data = await hook("BeforeTurn", ctx, { userMessage, turnId: ++s.turn });
		const content = [s.opening, data?.injectText].filter(Boolean).join("\n\n");
		s.opening = undefined;
		if (content) return { message: { customType: "ledger-memory", content, display: false } };
	});
	pi.on("tool_call", async (event, ctx) => {
		// piBlockPrinciplesToolCall 与授权窗口由统一 BeforeTool 检查。
		const data = await hook("BeforeTool", ctx, { toolName: event.toolName, toolArgs: event.input });
		if (data?.blocked) return { block: true, reason: data.reason };
	});
	pi.on("tool_result", async (event, ctx) => {
		await hook("AfterTool", ctx, { toolName: event.toolName, toolArgs: event.input, toolResult: event,
			preview: Boolean((event.details as Args)?.skipped || (event.details as Args)?.preview) });
	});
	pi.on("turn_end", async (event, ctx) => {
		if (event.message.role !== "assistant" || event.outcome !== "completed") return;
		const outputTokens = event.message.usage?.output;
		if (outputTokens > 0) await hook("PostModelRequest", ctx, { outputTokens });
	});
	pi.on("session_before_compact", async (event, ctx) => {
		if (event.signal.aborted) return;
		const data = await hook("BeforeCompact", ctx, { tokensBefore: event.preparation.tokensBefore, reason: event.reason });
		// 不能因手动维护门阻塞 Pi 的溢出恢复或阈值压缩。
		if (event.reason === "manual" && data?.gate?.allowed === false) {
			if (ctx.hasUI) ctx.ui.notify(data.gate.reason, "warning");
			return { cancel: true };
		}
	});
	pi.on("session_compact", async (event, ctx) => {
		const data = await hook("AfterCompact", ctx, { reason: event.reason, tokensBefore: event.compactionEntry.tokensBefore });
		if (!data?.injectText) return;
		const s = state(ctx);
		s.opening = undefined;
		s.post = data.injectText;
		pi.sendMessage({ customType: "ledger-post-compact", content: data.injectText, display: false }, { triggerTurn: false });
	});
	// 流式溢出重试不会再走 before_agent_start，Pi 还可能把 sendMessage 延迟到下一次 turn_end。
	pi.on("context", (event, ctx) => {
		const s = state(ctx);
		if (!s.post || !isEnabled()) return;
		if (event.messages.some(m => m.role === "custom" && m.customType === "ledger-post-compact" && m.content === s.post)) {
			s.post = undefined;
			return;
		}
		return { messages: [...event.messages, { role: "custom", customType: "ledger-post-compact", content: s.post, display: false, timestamp: Date.now() }] };
	});
	pi.on("agent_end", async (_event, ctx) => {
		if (!isEnabled()) return;
		const { root, input } = target(await loadCore(), ctx);
		audit({ platform, source: "pi:agent_end", tool: "agent_end", conversationId: input.conversationId, projectRoot: root, ok: true });
	});
	// agent_end 之后仍可能自动重试；最终可行动边界才追回，保留早先扩展的草稿。
	pi.on("agent_before_settle", async (event, ctx) => {
		// 此时最后一条通常是 assistant，只有追加 custom_message 之后 canContinue 才会变为 true。
		if (event.outcome !== "completed" || event.continue || ctx.hasPendingMessages()) return;
		const data = await hook("TurnStop", ctx);
		if (data?.decision === "continue") return {
			entries: [...event.entries, { type: "custom_message", customType: "ledger-recovery", content: data.reason, display: true }],
			continue: true,
		};
	});

	const prefs = config(path.join(home(), "settings", "pi.json"));
	if ((prefs?.values ?? prefs)?.piRegisterSlashLedger !== false) pi.registerCommand("ledger", {
		description: "项目台账：查看当前项目状态与协议版本",
		async handler(_args, ctx) {
			let text = "Pi 台账已暂停。";
			if (isEnabled()) {
				const core = await loadCore();
				const { root, sessionId } = target(core, ctx);
				const st = core.getProjectStatus(root, sessionId);
				text = `Pi 台账 · ${root}\n` + (st.initialized
					? `V${st.protocolVersion} (${st.manifestFile}) · rev ${st.revision} · 活跃行数 ${st.activeLines}/${st.maxActiveLines}`
					: `未初始化：${st.message}`) + "\n记忆枢纽：https://github.com/18477514055/ledger-memory/releases";
			}
			if (ctx.hasUI) ctx.ui.notify(text, "info");
			else console.error(text);
		},
	});
}
