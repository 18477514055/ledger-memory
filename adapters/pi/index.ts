/**
 * pi-ledger-memory v3.0.0 — Pi Coding Agent 原生 TypeScript 扩展
 *
 * 特性（严格遵循纯解耦设计）：
 * 1. 直接引用共享 @ledger-memory/core，无论「记忆枢纽」桌面端或独立 Daemon 是否运行，100% 离线可靠工作；
 * 2. 读取 ~/.pi/agent/ledger-memory.json 的 enabled 开关，支持在「记忆枢纽」面板一键启停；
 * 3. 原生注册核心台账工具（ledger_status / ledger_read / ledger_write / ledger_init / ledger_log_write / ledger_search / ledger_migrate / ledger_propose_principle）与 /ledger 斜杠命令；
 * 4. 挂载 Pi 生命周期：session_start 同步项目上下文、tool_call 物理阻断擅改 PRINCIPLES.md、agent_end 刷新状态并记录工具审计流水。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { pathToFileURL } from "node:url";

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const CORE_ENTRY = "__LEDGER_CORE_ENTRY__";

let corePromise: Promise<any> | null = null;
function loadCore(): Promise<any> {
	if (!corePromise) {
		corePromise = import(pathToFileURL(CORE_ENTRY).href);
	}
	return corePromise;
}

function piConfigPath(): string {
	const env = process.env.PI_CODING_AGENT_DIR?.trim();
	const dir = env && env.length > 0 ? env : path.join(os.homedir(), ".pi", "agent");
	return path.join(dir, "ledger-memory.json");
}

function isEnabled(): boolean {
	try {
		const raw = fs.readFileSync(piConfigPath(), "utf8");
		const cfg = JSON.parse(raw);
		return cfg?.enabled !== false;
	} catch {
		return true;
	}
}

function notifyDaemonAsync(pathname: string, body: Record<string, unknown>): void {
	try {
		const home = process.env.LEDGER_MEMORY_HOME?.trim() || path.join(os.homedir(), ".ledger-memory");
		const daemonFile = path.join(home, "daemon.json");
		if (!fs.existsSync(daemonFile)) return;
		const st = JSON.parse(fs.readFileSync(daemonFile, "utf8"));
		if (!st?.port || !st?.token) return;
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port: st.port,
				path: pathname,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${st.port}`,
					Authorization: `Bearer ${st.token}`,
					"Content-Type": "application/json; charset=utf-8",
					"Content-Length": Buffer.byteLength(payload),
				},
				timeout: 300,
			},
			(res) => res.resume(),
		);
		req.on("error", () => {});
		req.on("timeout", () => req.destroy());
		req.write(payload);
		req.end();
		req.socket?.unref?.();
	} catch {
		// 绝对吞错
	}
}

function okText(data: unknown) {
	return {
		content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
		details: data,
	};
}

export default function ledgerMemoryPiExtension(pi: ExtensionAPI) {
	let currentSid = "pi-default";

	async function targetRoot(explicitRoot?: string): Promise<string> {
		const core = await loadCore();
		return core.resolveProjectRoot({
			projectRoot: explicitRoot,
			cwd: process.cwd(),
			conversationId: currentSid,
			platform: "pi",
		}).projectRoot;
	}

	// ── 原生工具注册 ───────────────────────────────────────────────────
	pi.registerTool(
		defineTool({
			name: "ledger_status",
			label: "项目台账状态",
			description: "只读查看当前项目台账初始化状态、协议代次（V4/V3/V2）、行数、修订号与卡片统计。",
			parameters: Type.Object({
				projectRoot: Type.Optional(Type.String({ description: "可选项目根目录" })),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				const out = core.getProjectStatus(root, currentSid);
				notifyDaemonAsync("/api/audit/record", { platform: "pi", source: "pi-tool", tool: "ledger_status", projectRoot: root, ok: true });
				return okText(out);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_read",
			label: "读取台账/卡片",
			description: "读取活跃台账(active)、回合流水(journal)、根本原则(principles)或卡片(decisions/goals/lessons)。",
			parameters: Type.Object({
				target: Type.Optional(Type.String({ description: "active | journal | principles | decisions | goals | lessons" })),
				entry: Type.Optional(Type.String({ description: "卡片编号，如 D1 / g1 / L1" })),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				const t = params.target || "active";
				let out: unknown;
				if (t === "active" || t === "journal" || t === "principles") {
					out = core.readCoreDocument(root, t);
				} else if (params.entry) {
					out = core.readCard(root, t, params.entry);
				} else {
					out = core.listCards(root, t);
				}
				notifyDaemonAsync("/api/audit/record", { platform: "pi", source: "pi-tool", tool: "ledger_read", projectRoot: root, ok: true, summary: t });
				return okText(out);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_write",
			label: "写入台账/卡片",
			description: "写入活跃台账(active，默认 append)、回合流水(journal)或卡片(decisions/goals/lessons)。严禁直接写 principles。",
			parameters: Type.Object({
				target: Type.Optional(Type.String({ description: "active | journal | decisions | goals | lessons" })),
				mode: Type.Optional(Type.String({ description: "append | replace" })),
				content: Type.Optional(Type.String()),
				summary: Type.Optional(Type.String()),
				entry: Type.Optional(Type.String()),
				title: Type.Optional(Type.String()),
				body: Type.Optional(Type.String()),
				ifRevision: Type.Optional(Type.Number()),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				const t = params.target || "active";
				let out: any;
				if (t === "active") {
					out = core.writeActiveLedger(root, {
						mode: params.mode || "append",
						content: params.content ?? params.body ?? "",
						summary: params.summary || "",
						ifRevision: params.ifRevision,
						conversationId: currentSid,
					});
				} else if (t === "journal") {
					out = core.appendJournalEntry(root, { content: params.content ?? params.body ?? "", conversationId: currentSid });
				} else if (t === "principles") {
					out = core.writePrinciplesWithAuth(root, { content: params.content ?? params.body ?? "", conversationId: currentSid });
				} else {
					out = core.writeCard(root, t, params.entry, { title: params.title, body: params.body, content: params.content });
				}
				notifyDaemonAsync("/api/audit/record", { platform: "pi", source: "pi-tool", tool: "ledger_write", projectRoot: root, ok: Boolean(out?.ok), summary: params.summary || t });
				return okText(out);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_init",
			label: "初始化项目台账",
			description: "初始化项目台账（默认 V4 中立协议 .ledger-memory.json + <项目名>-ledger-memory/）。",
			parameters: Type.Object({
				protocol: Type.Optional(Type.String({ description: "v4 | v3" })),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				const out = core.initProjectLedger(root, { protocol: params.protocol });
				notifyDaemonAsync("/api/sync/project", { platform: "pi", conversationId: currentSid, projectRoot: root });
				return okText(out);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_log_write",
			label: "记录 L1 回合小结",
			description: "追加一条带时间戳的 L1 回合工作小结。",
			parameters: Type.Object({
				summary: Type.String(),
				nextStep: Type.Optional(Type.String()),
				files: Type.Optional(Type.Array(Type.String())),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				const out = core.writeTurnSummaryL1(root, {
					summary: params.summary,
					nextStep: params.nextStep || "",
					files: params.files || [],
					conversationId: currentSid,
				});
				return okText(out);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_search",
			label: "全记忆面检索",
			description: "零 AI 全记忆面关键词检索（覆盖活跃台账、决策、目标、教训、流水与扩展）。",
			parameters: Type.Object({
				query: Type.String(),
				limit: Type.Optional(Type.Number()),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				return okText(core.searchMemory(root, { query: params.query, limit: params.limit || 20 }));
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_migrate",
			label: "协议渐进升级 (V4/V3)",
			description: "将旧版 V3/V2 项目升级至 V4 中立协议（op='v4'，零目录搬家），默认 dryRun=true 干跑。",
			parameters: Type.Object({
				op: Type.Optional(Type.String({ description: "v4 | v3 | split" })),
				dryRun: Type.Optional(Type.Boolean()),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				return okText(core.migrateProjectLedger(root, { op: params.op || "v4", dryRun: params.dryRun !== false }));
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "ledger_propose_principle",
			label: "提议原则变更",
			description: "向使用者提交根本原则（PRINCIPLES.md）变更提案，等待在「记忆枢纽」桌面端审批。",
			parameters: Type.Object({
				proposedText: Type.String(),
				reason: Type.String(),
				projectRoot: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const core = await loadCore();
				const root = await targetRoot(params.projectRoot);
				return okText(core.proposePrinciple(root, { proposedText: params.proposedText, reason: params.reason, conversationId: currentSid }));
			},
		}),
	);

	// ── 生命周期钩子与 PRINCIPLES.md 物理防线 ─────────────────────────
	pi.on("session_start", async (_ev: any, ctx: ExtensionContext) => {
		currentSid = ctx.sessionManager.getSessionId() ?? "pi-default";
		if (!isEnabled()) return;
		try {
			const core = await loadCore();
			const cwd = process.cwd();
			core.recordSessionContext(currentSid, { cwd, workspacePaths: [cwd], platform: "pi" });
			notifyDaemonAsync("/api/sync/project", { platform: "pi", conversationId: currentSid, projectRoot: cwd });
		} catch {
			// 忽略初始化异常
		}
	});

	pi.on("tool_call", async (event: any) => {
		if (!isEnabled()) return;
		const name = String(event?.toolName ?? "").toLowerCase();
		const input = event?.input ?? event?.args ?? {};
		const targetPath = String(input?.path ?? input?.filePath ?? input?.Path ?? "");
		const isMut = name === "write" || name === "edit" || name.includes("write_file") || name.includes("edit_file");
		const touchesPrinciples =
			(isMut && path.basename(targetPath).toUpperCase() === "PRINCIPLES.MD") ||
			(name === "ledger_write" && String(input?.target || "").toLowerCase() === "principles");

		if (touchesPrinciples) {
			notifyDaemonAsync("/api/audit/record", {
				platform: "pi",
				source: "pi:tool_call",
				tool: name,
				conversationId: currentSid,
				projectRoot: process.cwd(),
				ok: true,
				blocked: true,
				summary: "Pi 原则物理防线拦截：禁止直接修改 PRINCIPLES.md",
			});
			return {
				block: true,
				reason: "【项目台账安全防线】检测到尝试修改根本原则（PRINCIPLES.md），已物理阻断。请改用 ledger_propose_principle 提交提案，由使用者在「记忆枢纽」桌面端亲自审批。",
			};
		}
	});

	// ── 原生 /ledger 命令 ──────────────────────────────────────────────
	pi.registerCommand("ledger", {
		description: "项目台账（Ledger Memory）：查看状态 / V4 迁移提示 / 记忆枢纽桌面端引导",
		handler: async (args: string, ctx: any) => {
			const core = await loadCore();
			const root = await targetRoot();
			const st = core.getProjectStatus(root, currentSid);
			const lines = [
				`记忆枢纽 · Pi 台账扩展（当前开关：${isEnabled() ? "已开启" : "已暂停"}）`,
				`项目目录：${root}`,
				st.initialized
					? `协议版本：V${st.protocolVersion} (${st.manifestFile}) · rev ${st.revision} · 活跃行数 ${st.activeLines}/${st.maxActiveLines}`
					: `未初始化台账：${st.message}`,
				"",
				"桌面可视化管理与各平台独立配置：双击桌面「记忆枢纽」图标，或通过以下渠道获取最新版：",
				"  记忆枢纽桌面端 (GitHub Releases)：https://github.com/18477514055/ledger-memory/releases",
				"  本插件国内镜像更新：npm install -g pi-ledger-memory --registry=https://registry.npmmirror.com",
				"  本插件官方 npm 更新：npm install -g pi-ledger-memory",
				"  跨平台主仓库：https://github.com/18477514055/ledger-memory",
			];
			const text = lines.join("\n");
			if (ctx?.hasUI) ctx.ui.notify(text, "info");
			else console.log(text);
		},
	});
}
