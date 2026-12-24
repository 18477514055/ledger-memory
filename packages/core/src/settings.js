/**
 * 跨平台独立设置引擎（Per-Platform Settings Engine）
 *
 * 三条核心设计原则：
 * 1. 按平台独立落盘、独立生效：每个平台拥有自己的配置文件 ~/.ledger-memory/settings/<platform>.json
 *    （DSH / Antigravity / Codex / Pi / OpenCode / Daemon 互不串改）；
 * 2. 所有跨平台共有项的默认值 100% 严格对齐 DSH 原版 lib/part1.js settingDefaults() 真值；
 * 3. 明确区分「跨平台通用项（scope: "common"）」与「平台专属深度项（scope: "platform"）」，
 *    DSH 独占 Cordis 深度压缩与交互卡片项，Antigravity/Codex/Pi 各自拥有自己的 Hook/扩展专属项。
 */
import path from "node:path";
import { ensureDir, getPluginDataDir, readJsonSafe, writeJsonAtomic } from "./utils.js";

export const PRECEDENCE_PANEL = "panel";
export const PRECEDENCE_PROJECT = "project";
export const MODE_SURGICAL = "surgical";

export const PLATFORM_SETTING_PROFILES = {
  dsh: {
    id: "dsh",
    name: "DeepSeek Harness (DSH)",
    badge: "进程内深度 Cordis 改造",
    mechanism: "通过 Cordis 内核事件深度接入：支持原生分段增量压缩、长回合中途压缩、回合末抽起与交互卡片，无需黑盒压后防失忆补丁。",
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity (反重力)",
    badge: "5 大 Lifecycle Hooks + 外部压缩器",
    mechanism: "通过官方 Lifecycle Hooks（SessionStart / PreInvocation / PreToolUse / PostToolUse / Stop）与 MCP 注入上下文、拦截原则并配合外部高保真压缩器与末尾焦点保护。",
  },
  codex: {
    id: "codex",
    name: "OpenAI Codex CLI",
    badge: "MCP 桥接 + hooks.json 压缩与阻断",
    mechanism: "通过 config.toml 挂载本地 MCP 与 hooks.json 生命周期钩子。PreToolUse 退出码 2 阻断写原则，压前固化，压后在下一个可注入事件恢复。",
  },
  pi: {
    id: "pi",
    name: "Pi Coding Agent",
    badge: "原生 TypeScript Extension",
    mechanism: "通过进程内 TypeScript 扩展注册 23 个台账工具与 /ledger 命令，使用原生消息、压缩事件和收尾事件恢复记忆，拦截误改原则。",
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    badge: "原生 JS 插件钩子 + 25 工具 MCP",
    mechanism: "通过 opencode.json 挂载本地 MCP 桥（25 工具）与 .config/opencode/plugins JS 钩子（tool.execute.before 原则物理防线、tool.execute.after、system.transform、session.compacting 与 session 事件）。",
  },
  daemon: {
    id: "daemon",
    name: "记忆枢纽 · 本地 Daemon",
    badge: "本地公共基础设施",
    mechanism: "仅控制本地 Daemon 监听端口与空闲退出策略，不影响各 Coding Agent 平台自身的台账记忆参数。",
  },
};

/** 原 DSH v1.7.0 全部 44 项标准键名（供口径审计 1:1 校验） */
export const DSH_44_KEYS = [
  "settingPrecedence",
  "mode",
  "highFidelityCompact",
  "requireFlushBeforeCompact",
  "triageKeepMax",
  "triageOwedMaxAgeMs",
  "capsuleMaxChars",
  "recallMaxChars",
  "incrementalCompact",
  "autoCompact",
  "hardMaintenanceGate",
  "deltaTriggerPoints",
  "deltaRemovePoints",
  "minCompressPoints",
  "triageKeepTotalMax",
  "highFidelityCompactRatio",
  "nudgeMinRatio",
  "blockInjection",
  "fileAnchor",
  "epilogueHook",
  "weightMustInject",
  "weightPrincipleScore",
  "weightDoneCap",
  "shadowedIndexMax",
  "maxReadChars",
  "maxActiveLines",
  "changeRegisterMax",
  "maxArchiveList",
  "turnEndOffer",
  "logLevels",
  "logDefaultLimit",
  "logBriefChars",
  "userMsgMaxChars",
  "capsuleUserMsgMax",
  "capsuleUserMsgChars",
  "capsuleErrorMax",
  "capsuleErrorChars",
  "capsuleArtifactMax",
  "capsuleStoreSessions",
  "blockHistoryMax",
  "pressureTiers",
  "turnEndPull",
  "midTurnCompact",
  "diagFile",
];

/** 历史 v1.x 旧键名向 DSH 标准键名的自动迁移映射 */
export const LEGACY_KEY_ALIASES = {
  compactThresholdRatio: "highFidelityCompactRatio",
  capsuleMaxUserQuotes: "capsuleUserMsgMax",
  capsuleMaxErrors: "capsuleErrorMax",
  triageKeepCumulativeMax: "triageKeepTotalMax",
  enableDeltaCompact: "incrementalCompact",
};

/** 受「配置来源优先级（谁说了算）」管辖的 6 项 */
export const PROJECT_SCOPED_KEYS = new Set([
  "mode",
  "blockInjection",
  "fileAnchor",
  "maxActiveLines",
  "changeRegisterMax",
  "logLevels",
]);

const ALL_AGENT_PLATFORMS = ["dsh", "antigravity", "codex", "pi", "opencode"];

/**
 * 完整设置声明：
 * - platforms: 适用的平台数组
 * - exclusive: true 表示平台专属能力（在面板中以「平台专属」独立高亮分组）
 * - 默认值 100% 严格对齐 DSH lib/part1.js settingDefaults() 真值！
 */
/**
 * 各平台相对共有基准的平台专属默认覆写（按本机实际运行现行值对齐）
 * - 共有基准已对齐本机 DSH 现行配置：mode="surgical" / maxActiveLines=400 / nudgeMinRatio=0.7 / blockInjection=true / fileAnchor=true / diagFile=true / highFidelityCompactRatio=0.7
 * - Antigravity 保留其适配官方 100% 压缩线的现行警戒线 0.9 与 [0.3, 0.5, 0.9]
 */
export const PLATFORM_DEFAULT_OVERRIDES = {
  antigravity: {
    highFidelityCompactRatio: 0.9,
    pressureTiers: [0.3, 0.5, 0.9],
  },
};

export const SETTING_SPECS = [
  // ══════════════════════════════════════════════════════════════════════
  // 一、跨平台通用核心项（默认值 100% 对齐 DSH settingDefaults()）
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "settingPrecedence",
    page: "general",
    group: "priority",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "choice",
    label: "配置来源的优先级",
    default: PRECEDENCE_PANEL,
    options: [
      { value: PRECEDENCE_PANEL, label: "以设置面板为准（默认）" },
      { value: PRECEDENCE_PROJECT, label: "以项目清单为准" },
    ],
    hint: "仅影响 6 项（压缩方式、区块级注入、文件锚定、活跃台账行数上限、变更登记条数、日志各档）；其余项恒以面板为准。",
  },
  {
    key: "mode",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "choice",
    label: "压缩方式",
    default: MODE_SURGICAL,
    options: [
      { value: MODE_SURGICAL, label: "分流后压缩（唯一方式）" },
      { value: "steady", label: "稳态兼容值 (steady)" },
    ],
    hint: "分流为每次压缩的标准步骤；保留 steady 兼容既有 DSH 项目清单。",
  },
  {
    key: "highFidelityCompact",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "高保真压缩与逐字胶囊",
    default: true,
    hint: "DSH 默认开启：在压缩前固化逐字胶囊成品（用户原话/报错/变更文件），压缩或新会话时注回。",
  },
  {
    key: "requireFlushBeforeCompact",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "压缩前必须先记台账",
    default: true,
    hint: "DSH 默认开启：铁律「先记台账再压缩」，防止未落盘进展丢失。",
  },
  {
    key: "hardMaintenanceGate",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "收尾维护硬门（不落盘则不压缩）",
    default: true,
    hint: "DSH 默认开启：未完成台账落盘与分流时拒绝执行高保真压缩。",
  },
  {
    key: "autoCompact",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "允许插件自动压缩 / 水位达标预固化",
    default: true,
    hint: "DSH 默认开启：DSH 下自动排队高保真压缩；Hook 平台下在达警戒水位时提醒落盘并预固化保险胶囊。",
  },
  {
    key: "highFidelityCompactRatio",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "全量压缩触发 / 警戒水位",
    default: 0.7,
    min: 0.2,
    max: 0.98,
    step: 0.05,
    hint: "DSH 默认 0.70（70%）。各平台可按自身模型窗口独立调整（如 Antigravity 可按需调高到 0.90）。",
  },
  {
    key: "nudgeMinRatio",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "水位轻推提醒最低门槛",
    default: 0.7,
    min: 0.05,
    max: 0.9,
    step: 0.05,
    hint: "当前现行默认 0.70（70%）：上下文水位低于该比例时不触发任何水位轻推提醒。",
  },
  {
    key: "pressureTiers",
    page: "general",
    group: "compact",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "tiers",
    label: "水位提醒档位",
    default: [0.3, 0.5, 0.7],
    hint: "DSH 默认 0.3, 0.5, 0.7（30% / 50% / 70%）。逗号分隔小数或百分数。",
  },
  {
    key: "triageKeepMax",
    page: "general",
    group: "triage",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "单次分流保留上限",
    default: 12,
    min: 1,
    max: 100,
    step: 1,
    unit: "条",
    hint: "DSH 默认 12 条：单次 ledger_triage 的 keep 清单条目上限，超出强制截断。",
  },
  {
    key: "triageKeepTotalMax",
    page: "general",
    group: "triage",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "分流保留累积上限",
    default: 40,
    min: 5,
    max: 200,
    step: 5,
    unit: "条",
    hint: "DSH 默认 40 条：跨多轮累积保留在内存里的分流条目总上限。",
  },
  {
    key: "triageOwedMaxAgeMs",
    page: "general",
    group: "triage",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "分流义务有效期",
    default: 1200000,
    min: 60000,
    max: 86400000,
    step: 60000,
    unit: "毫秒",
    hint: "DSH 默认 1200000ms（20 分钟）：超出有效期后陈旧收尾提醒自动过期。",
  },
  {
    key: "maxActiveLines",
    page: "general",
    group: "ledger",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "活跃台账行数上限",
    default: 400,
    min: 80,
    max: 1500,
    step: 10,
    unit: "行",
    hint: "当前现行默认 400 行：超过该行数时提醒归档旧条目以保持活跃台账精炼。",
  },
  {
    key: "changeRegisterMax",
    page: "general",
    group: "ledger",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "变更登记保留条数",
    default: 12,
    min: 3,
    max: 100,
    step: 1,
    unit: "条",
    hint: "DSH 默认 12 条：活跃台账尾部变更登记区保留的最近条目数。",
  },
  {
    key: "maxArchiveList",
    page: "general",
    group: "ledger",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "归档列表条目上限",
    default: 200,
    min: 10,
    max: 2000,
    step: 10,
    unit: "条",
    hint: "DSH 默认 200 条：归档浏览列表返回的最大条目数。",
  },
  {
    key: "autoGitAdd",
    page: "general",
    group: "ledger",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "自动 git add 记忆变更",
    default: false,
    hint: "默认关闭（V3/V4 记忆目录隔离不入公开代码库）。",
  },
  {
    key: "autoStampFingerprint",
    page: "general",
    group: "ledger",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "自动写入三处文件指纹",
    default: true,
    hint: "开启后写入记忆目录文件时自动签名三处防丢失指纹（V4 ledger-fp-* / V3 dsh-fp-*）。",
  },
  {
    key: "principleAuthWindowMinutes",
    page: "general",
    group: "security",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "原则修改限时授权窗口",
    default: 10,
    min: 1,
    max: 60,
    step: 1,
    unit: "分钟",
    hint: "使用者亲自开启原则授权窗口后的默认有效时长。",
  },

  // ── 注入与权重（默认值 100% 对齐 DSH） ─────────────────────────────
  {
    key: "blockInjection",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "区块级注入（必注正文 + 目录）",
    default: true,
    hint: "当前现行默认开启：按 0–100 区块绝对分数模型输出高分正文与折叠 TOC。",
  },
  {
    key: "fileAnchor",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "文件锚定（记忆面材料地图与阅读顺序）",
    default: true,
    hint: "当前现行默认开启：以六维相对秩输出记忆面材料地图与推荐阅读顺序。",
  },
  {
    key: "epilogueHook",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "尾置自检钩子（仅命中高危回合出现）",
    default: true,
    hint: "DSH 默认开启：监听质疑/查历史/改架构/收尾信号，本回合未查过记忆才尾置 <=420 字提醒。",
  },
  {
    key: "weightMustInject",
    page: "injection",
    group: "weight",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "必注分阈值",
    default: 50,
    min: 0,
    max: 100,
    step: 5,
    unit: "分",
    hint: "DSH 默认 50 分：区块得分达到该阈值时直接注入正文，低于则折叠进目录。",
  },
  {
    key: "weightPrincipleScore",
    page: "injection",
    group: "weight",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "原则与底线的保底分",
    default: 95,
    min: 50,
    max: 100,
    step: 5,
    unit: "分",
    hint: "DSH 默认 95 分：总纲/红线/原则区块的最低保底权重。",
  },
  {
    key: "weightDoneCap",
    page: "injection",
    group: "weight",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "已完成条目的封顶分",
    default: 20,
    min: 0,
    max: 80,
    step: 5,
    unit: "分",
    hint: "DSH 默认 20 分：已勾选完成区块的得分上限，防止挤占当前进行中工作。",
  },
  {
    key: "shadowedIndexMax",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "被压缩段索引条目上限",
    default: 60,
    min: 3,
    max: 200,
    step: 5,
    unit: "条",
    hint: "DSH 默认 60 条：存储侧永久只追加，注入侧有界渲染并如实报告折叠段数。",
  },
  {
    key: "maxReadChars",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "单次注入台账字符上限",
    default: 60000,
    min: 4000,
    max: 200000,
    step: 2000,
    unit: "字符",
    hint: "DSH 默认 60000 字符：防止极端超大台账撑爆单次上下文注入。",
  },
  {
    key: "blockHistoryMax",
    page: "injection",
    group: "weight",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "区块变更史条目上限",
    default: 2000,
    min: 50,
    max: 10000,
    step: 50,
    unit: "条",
    hint: "DSH 默认 2000 条：用于区块活跃度与频次打分的历史变更窗口。",
  },
  {
    key: "injectRecentWorkOnCompact",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "压缩/开局自动注入「最近的工作」",
    default: true,
    hint: "从 L1 回合小结抽取最近工作进展随开局与压后重注推行给模型。",
  },
  {
    key: "recentWorkMaxItems",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "「最近的工作」注入条数",
    default: 6,
    min: 1,
    max: 30,
    step: 1,
    unit: "条",
    hint: "开局或压后重注时抽取的最近 L1 条数。",
  },
  {
    key: "injectSettingsSnapshot",
    page: "injection",
    group: "inject",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "注入当前生效设置快照（D208）",
    default: true,
    hint: "在开局和压后重注尾部附带一行生效设置摘要，避免模型按过时默认值误判。",
  },

  // ── 日志与胶囊（默认值 100% 对齐 DSH） ─────────────────────────────
  {
    key: "enableExtensions",
    page: "extensions",
    group: "extensions",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "启用自定义扩展记忆（6 种模式）",
    default: true,
    hint: "开启后支持 ledger_extension 挂载自定义项目记忆并纳入全记忆面检索。",
  },
  {
    key: "logLevels",
    page: "extensions",
    group: "logs",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "logLevels",
    label: "活动日志各档开关（L0–L4）",
    default: { L0: true, L1: true, L2: true, L3: false, L4: true },
    hint: "DSH 默认 L0/L1/L2/L4 开、L3 关。日志只追加永不自动注入上下文。",
  },
  {
    key: "logDefaultLimit",
    page: "extensions",
    group: "logs",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "日志查询默认条数",
    default: 200,
    min: 10,
    max: 500,
    step: 10,
    unit: "条",
    hint: "DSH 默认 200 条：ledger_log 未显式传 limit 时的默认返回条数。",
  },
  {
    key: "logBriefChars",
    page: "extensions",
    group: "logs",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "日志摘要单行截断长度",
    default: 50,
    min: 30,
    max: 500,
    step: 10,
    unit: "字符",
    hint: "DSH 默认 50 字符：日志单行摘要的截断阈值。",
  },
  {
    key: "userMsgMaxChars",
    page: "extensions",
    group: "logs",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "L4 单条用户原话上限",
    default: 20000,
    min: 200,
    max: 50000,
    step: 500,
    unit: "字符",
    hint: "DSH 默认 20000 字符：L4 逐字原话存档的单条最大长度。",
  },
  {
    key: "capsuleMaxChars",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "逐字胶囊长度上限",
    default: 16000,
    min: 2000,
    max: 60000,
    step: 1000,
    unit: "字符",
    hint: "DSH 默认 16000 字符：压后注回的高保真胶囊渲染字符上限。",
  },
  {
    key: "recallMaxChars",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "回读原文单次上限",
    default: 24000,
    min: 2000,
    max: 80000,
    step: 1000,
    unit: "字符",
    hint: "DSH 默认 24000 字符：ledger_recall 两段式回读原文的最大返回字符数。",
  },
  {
    key: "capsuleUserMsgMax",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊：用户原话条数",
    default: 40,
    min: 5,
    max: 120,
    step: 5,
    unit: "条",
    hint: "DSH 默认 40 条。",
  },
  {
    key: "capsuleUserMsgChars",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊：单条原话截断长度",
    default: 1200,
    min: 120,
    max: 4000,
    step: 100,
    unit: "字符",
    hint: "DSH 默认 1200 字符。",
  },
  {
    key: "capsuleErrorMax",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊：报错条数",
    default: 20,
    min: 3,
    max: 80,
    step: 2,
    unit: "条",
    hint: "DSH 默认 20 条。",
  },
  {
    key: "capsuleErrorChars",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊：单条报错截断长度",
    default: 300,
    min: 100,
    max: 2000,
    step: 50,
    unit: "字符",
    hint: "DSH 默认 300 字符。",
  },
  {
    key: "capsuleArtifactMax",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊：器物/变更文件条数",
    default: 60,
    min: 5,
    max: 200,
    step: 5,
    unit: "条",
    hint: "DSH 默认 60 条。",
  },
  {
    key: "capsuleStoreSessions",
    page: "extensions",
    group: "capsule",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "number",
    label: "胶囊落盘保留会话数",
    default: 60,
    min: 5,
    max: 200,
    step: 5,
    unit: "个",
    hint: "DSH 默认 60 个会话。",
  },
  {
    key: "diagFile",
    page: "advanced",
    group: "diag",
    platforms: ALL_AGENT_PLATFORMS,
    kind: "boolean",
    label: "输出诊断日志（排查用）",
    default: true,
    hint: "当前现行默认开启：记录压缩/钩子判定过程供排查。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 二、DSH 深度 Cordis 改造专属项（仅 DSH 平台可见并生效）
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "incrementalCompact",
    page: "exclusive",
    group: "dsh-compact",
    platforms: ["dsh"],
    exclusive: true,
    kind: "boolean",
    label: "增量（分段）压缩",
    default: false,
    hint: "【DSH 专属】Cordis 进程内分段增量压缩，每上涨若干点分层筛除旧消息（1M 用出 2M）。",
  },
  {
    key: "deltaTriggerPoints",
    page: "exclusive",
    group: "dsh-compact",
    platforms: ["dsh"],
    exclusive: true,
    kind: "number",
    label: "轻推：上涨多少点提醒一次",
    default: 20,
    min: 5,
    max: 50,
    step: 1,
    unit: "点",
    hint: "【DSH 专属】DSH 默认 20 点。",
  },
  {
    key: "deltaRemovePoints",
    page: "exclusive",
    group: "dsh-compact",
    platforms: ["dsh"],
    exclusive: true,
    kind: "number",
    label: "单次可压缩的点数上限",
    default: 30,
    min: 5,
    max: 60,
    step: 1,
    unit: "点",
    hint: "【DSH 专属】DSH 默认 30 点。",
  },
  {
    key: "minCompressPoints",
    page: "exclusive",
    group: "dsh-compact",
    platforms: ["dsh"],
    exclusive: true,
    kind: "number",
    label: "压缩的最小体量门槛",
    default: 1,
    min: 1,
    max: 30,
    step: 1,
    unit: "点",
    hint: "【DSH 专属】DSH 默认 1 点。",
  },
  {
    key: "midTurnCompact",
    page: "exclusive",
    group: "dsh-compact",
    platforms: ["dsh"],
    exclusive: true,
    kind: "boolean",
    label: "长回合中途自动压缩（回合内）",
    default: true,
    hint: "【DSH 专属】当前现行默认开启：长回合中途无需等待回合结束即可原地触发 Cordis 压缩。",
  },
  {
    key: "turnEndOffer",
    page: "exclusive",
    group: "dsh-ui",
    platforms: ["dsh"],
    exclusive: true,
    kind: "boolean",
    label: "回合末弹出四选一交互卡片",
    default: false,
    hint: "【DSH 专属】DSH 默认关闭：通过 Cordis 交互卡片在回合末弹出记台账/压缩/交接选项。",
  },
  {
    key: "turnEndPull",
    page: "exclusive",
    group: "dsh-ui",
    platforms: ["dsh"],
    exclusive: true,
    kind: "number",
    label: "回合末义务检查唤醒次数 (steer)",
    default: 1,
    min: 0,
    max: 5,
    step: 1,
    unit: "次",
    hint: "【DSH 专属】DSH 默认 1 次（0 = 不唤醒）：通过 Cordis steer 在回合末追回漏落盘台账。",
  },
  {
    key: "dshDaemonBridgeSync",
    page: "exclusive",
    group: "dsh-daemon",
    platforms: ["dsh"],
    exclusive: true,
    kind: "boolean",
    label: "异步同步活跃项目至本地 Daemon",
    default: true,
    hint: "【DSH 专属】节流（>=3s）异步同步项目注册表给记忆枢纽，离线静默降级、零阻塞。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 三、Antigravity（Hook 注入 + 外部压缩器）专属项
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "compactionLimitTokens",
    page: "exclusive",
    group: "agy-hook",
    platforms: ["antigravity"],
    exclusive: true,
    kind: "number",
    label: "客户端官方压缩线 Token 上限（0 = 自动探测）",
    default: 0,
    min: 0,
    max: 2000000,
    step: 10000,
    unit: "tok",
    hint: "【Antigravity 专属】0 表示自动从 transcript 实测压缩线与补丁清单动态探测；也可手动填固定值。",
  },
  {
    key: "estimatedContextChars",
    page: "exclusive",
    group: "agy-hook",
    platforms: ["antigravity"],
    exclusive: true,
    kind: "number",
    label: "兜底上下文估算字符基线",
    default: 400000,
    min: 50000,
    max: 4000000,
    step: 50000,
    unit: "字符",
    hint: "【Antigravity 专属】当会话日志尚无精确 Token 用量时，用于估算水位的字符基线。",
  },
  {
    key: "reinjectMaxChars",
    page: "exclusive",
    group: "agy-hook",
    platforms: ["antigravity"],
    exclusive: true,
    kind: "number",
    label: "压缩后重注总字符上限（0 = 按窗口自适应）",
    default: 0,
    min: 0,
    max: 60000,
    step: 1000,
    unit: "字符",
    hint: "【Antigravity 专属】0 时按压缩线自适应（256k 限 6k、512k 限 10k、734k 限 14k）。",
  },
  {
    key: "stopRecoveryGate",
    page: "exclusive",
    group: "agy-hook",
    platforms: ["antigravity", "codex", "pi", "opencode"],
    exclusive: true,
    kind: "boolean",
    label: "回合收尾防漏追回",
    default: true,
    hint: "本回合改过代码文件却未落盘台账时，使用宿主的 Stop 或 Pi 收尾事件提醒补记。",
  },
  {
    key: "enableTailFocus",
    page: "exclusive",
    group: "tail-focus",
    platforms: ["antigravity", "codex", "pi", "opencode"],
    exclusive: true,
    kind: "choice",
    label: "压后末尾焦点防失忆工具箱（tail-focus）",
    default: "on",
    options: [
      { value: "on", label: "开启（末尾 16% / 48% 黄金预留 + 四问不打断）" },
      { value: "auto", label: "按平台自动" },
      { value: "off", label: "关闭" },
    ],
    hint: "【黑盒压缩宿主专属】专治宿主黑盒摘要导致的压后焦点偏移与失忆；DSH 原生不需要此项。",
  },
  {
    key: "agyExternalCompactor",
    page: "exclusive",
    group: "agy-hook",
    platforms: ["antigravity"],
    exclusive: true,
    kind: "boolean",
    label: "启用外部高保真接力压缩器",
    default: true,
    hint: "【Antigravity 专属】支持通过官方 ConversationService 跨会话无损接力或 /compact 伴生聚焦。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 四、Codex CLI 专属项
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "codexBlockPrinciplesExit2",
    page: "exclusive",
    group: "codex-hook",
    platforms: ["codex"],
    exclusive: true,
    kind: "boolean",
    label: "PreToolUse 物理阻断写 PRINCIPLES.md (exit code 2)",
    default: true,
    hint: "【Codex 专属】检测到改写 PRINCIPLES.md 时输出 stderr 并以退出码 2 强制阻断。",
  },
  {
    key: "codexPreCompactSolidify",
    page: "exclusive",
    group: "codex-hook",
    platforms: ["codex"],
    exclusive: true,
    kind: "boolean",
    label: "PreCompact 压缩前自动固化逐字胶囊",
    default: true,
    hint: "【Codex 专属】在 Codex 触发压缩前预存逐字胶囊；只有确认压缩完成后才推进周期。",
  },
  {
    key: "codexPostCompactReinject",
    page: "exclusive",
    group: "codex-hook",
    platforms: ["codex"],
    exclusive: true,
    kind: "boolean",
    label: "PostCompact 压缩后自动高保真重注",
    default: true,
    hint: "【Codex 专属】PostCompact 只登记待恢复；在 SessionStart(compact) 或后续可注入事件重注台账与可用胶囊。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 五、Pi Coding Agent 专属项
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "piBlockPrinciplesToolCall",
    page: "exclusive",
    group: "pi-ext",
    platforms: ["pi"],
    exclusive: true,
    kind: "boolean",
    label: "tool_call 物理阻断写 PRINCIPLES.md",
    default: true,
    hint: "【Pi 专属】在 Pi 进程内扩展拦截 write/edit/ledger_write 篡改根本原则。",
  },
  {
    key: "piSyncSessionOnStart",
    page: "exclusive",
    group: "pi-ext",
    platforms: ["pi"],
    exclusive: true,
    kind: "boolean",
    label: "session_start 自动同步项目到记忆枢纽",
    default: true,
    hint: "【Pi 专属】开局自动同步当前项目目录到 ~/.ledger-memory/ 并通知本地 Daemon。",
  },
  {
    key: "piRegisterSlashLedger",
    page: "exclusive",
    group: "pi-ext",
    platforms: ["pi"],
    exclusive: true,
    kind: "boolean",
    label: "注册原生 /ledger 斜杠命令",
    default: true,
    hint: "【Pi 专属】在 Pi TUI 中提供 /ledger 状态速览与记忆枢纽引导命令。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 六、OpenCode 专属项（Phase 2 预留）
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "opencodeToolExecuteGuard",
    page: "exclusive",
    group: "opencode-ext",
    platforms: ["opencode"],
    exclusive: true,
    kind: "boolean",
    label: "tool.execute.before 原则物理防线",
    default: true,
    hint: "【OpenCode 专属】在 JS 插件钩子中拦截写 PRINCIPLES.md。",
  },

  // ══════════════════════════════════════════════════════════════════════
  // 七、记忆枢纽 · 本地 Daemon 公共基础设施项
  // ══════════════════════════════════════════════════════════════════════
  {
    key: "daemonPort",
    page: "exclusive",
    group: "daemon",
    platforms: ["daemon"],
    exclusive: true,
    kind: "number",
    label: "本地 Daemon 优先监听端口",
    default: 39471,
    min: 1024,
    max: 65500,
    step: 1,
    hint: "仅绑定 127.0.0.1，冲突自动顺延并写入 ~/.ledger-memory/daemon.json。",
  },
  {
    key: "daemonIdleExitMinutes",
    page: "exclusive",
    group: "daemon",
    platforms: ["daemon"],
    exclusive: true,
    kind: "number",
    label: "Daemon 空闲自动退出时长",
    default: 0,
    min: 0,
    max: 1440,
    step: 5,
    unit: "分钟",
    hint: "0 表示后台常驻不自动退出；大于 0 时无请求满指定分钟自动退出。",
  },
];

function settingsDirPath() {
  const dir = path.join(getPluginDataDir(), "settings");
  ensureDir(dir);
  return dir;
}

function legacyGlobalSettingsPath() {
  return path.join(getPluginDataDir(), "panel-settings.json");
}

export function platformSettingsFilePath(platform = "antigravity") {
  const safe = String(platform || "antigravity").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return path.join(settingsDirPath(), `${safe || "antigravity"}.json`);
}

function getBroadcastPath(platform = null) {
  if (!platform) return path.join(getPluginDataDir(), "settings-broadcast.json");
  const safe = String(platform).toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return path.join(settingsDirPath(), `broadcast-${safe}.json`);
}

/** 获取指定平台可见且生效的设置规范清单 */
export function getSettingSpecsForPlatform(platform = "dsh") {
  const p = String(platform || "dsh").toLowerCase();
  return SETTING_SPECS.filter((s) => Array.isArray(s.platforms) && s.platforms.includes(p));
}

/** 归一化水位档位数组（兼容数组或逗号分隔字符串，默认对齐 DSH [0.3, 0.5, 0.7]） */
export function normalizePressureTiers(rawVal, fallback = [0.3, 0.5, 0.7]) {
  let list = [];
  if (Array.isArray(rawVal)) {
    list = rawVal.map((x) => Number(x));
  } else if (typeof rawVal === "string") {
    list = rawVal
      .split(/[,，\s/]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.endsWith("%") ? Number(s.slice(0, -1)) / 100 : Number(s)));
  } else {
    return [...fallback];
  }
  const clean = Array.from(
    new Set(
      list
        .filter((n) => Number.isFinite(n) && n > 0 && n <= 0.98)
        .map((n) => (n > 1 && n <= 98 ? Number((n / 100).toFixed(2)) : Number(n.toFixed(2))))
    )
  ).sort((a, b) => a - b);
  return clean.length > 0 ? clean.slice(0, 6) : [...fallback];
}

function defaultValueOf(spec, platform = null) {
  const p = platform ? String(platform).toLowerCase() : null;
  const ov = p && PLATFORM_DEFAULT_OVERRIDES[p] && spec.key in PLATFORM_DEFAULT_OVERRIDES[p]
    ? PLATFORM_DEFAULT_OVERRIDES[p][spec.key]
    : spec.default;
  if (Array.isArray(ov)) return [...ov];
  if (typeof ov === "object" && ov !== null) return { ...ov };
  return ov;
}

/** 返回默认设置对象（100% 对齐当前本机 DSH / Antigravity 现行生效设置） */
export function getDefaultSettings(platform = null) {
  const specs = platform ? getSettingSpecsForPlatform(platform) : SETTING_SPECS;
  const out = {};
  for (const spec of specs) {
    out[spec.key] = defaultValueOf(spec, platform);
  }
  return out;
}

/** 将历史 v1.x 旧键名无损迁移到 DSH 标准键名 */
export function migrateLegacySettingsInput(raw = {}) {
  const src = raw && typeof raw === "object" ? { ...raw } : {};
  for (const [oldKey, newKey] of Object.entries(LEGACY_KEY_ALIASES)) {
    if (oldKey in src && !(newKey in src)) {
      src[newKey] = src[oldKey];
    }
  }
  if (!("pressureTiers" in src) && ("pressureTier1" in src || "pressureTier2" in src || "pressureTier3" in src)) {
    const arr = [src.pressureTier1, src.pressureTier2, src.pressureTier3].filter((v) => v !== undefined && v !== null);
    if (arr.length > 0) src.pressureTiers = arr;
  }
  if (typeof src.turnEndPull === "boolean") {
    src.turnEndPull = src.turnEndPull ? 1 : 0;
  }
  return src;
}

/** 归一化并按上下界钳制设置值 */
export function normalizeSettings(raw = {}, platform = null) {
  const specs = platform ? getSettingSpecsForPlatform(platform) : SETTING_SPECS;
  const src = migrateLegacySettingsInput(raw);
  const out = {};
  for (const spec of specs) {
    const val = src[spec.key];
    const defVal = defaultValueOf(spec, platform);
    if (val === undefined || val === null) {
      out[spec.key] = defVal;
      continue;
    }
    if (spec.kind === "boolean") {
      out[spec.key] = Boolean(val);
    } else if (spec.kind === "number") {
      const n = Number(val);
      if (!Number.isFinite(n)) {
        out[spec.key] = defVal;
      } else {
        const min = Number.isFinite(spec.min) ? spec.min : -Infinity;
        const max = Number.isFinite(spec.max) ? spec.max : Infinity;
        out[spec.key] = Math.min(max, Math.max(min, n));
      }
    } else if (spec.kind === "choice") {
      const allowed = (spec.options || []).map((o) => o.value);
      out[spec.key] = allowed.includes(val) ? val : defVal;
    } else if (spec.kind === "tiers") {
      out[spec.key] = normalizePressureTiers(val, defVal);
    } else if (spec.kind === "logLevels") {
      const base = { ...defVal };
      if (val && typeof val === "object") {
        for (const lv of ["L0", "L1", "L2", "L3", "L4"]) {
          if (lv in val) base[lv] = Boolean(val[lv]);
        }
      }
      out[spec.key] = base;
    } else {
      out[spec.key] = val;
    }
  }
  return out;
}

function formatSettingValue(spec, value) {
  if (spec.kind === "boolean") return value ? "开启" : "关闭";
  if (spec.kind === "choice" && Array.isArray(spec.options)) {
    return spec.options.find((o) => o.value === value)?.label || String(value);
  }
  if (spec.kind === "logLevels" && value && typeof value === "object") {
    return Object.entries(value).filter(([, on]) => Boolean(on)).map(([k]) => k).join("/") || "全关";
  }
  if (spec.kind === "tiers" && Array.isArray(value)) {
    return value.map((v) => `${Math.round(Number(v) * 100)}%`).join(" / ");
  }
  return spec.unit ? `${value}${spec.unit}` : String(value);
}

/** 计算两份设置对象之间的真实差异 */
export function diffSettings(prev, next, platform = null) {
  const specs = platform ? getSettingSpecsForPlatform(platform) : SETTING_SPECS;
  const changes = [];
  for (const spec of specs) {
    const a = prev?.[spec.key];
    const b = next?.[spec.key];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      changes.push({
        key: spec.key,
        label: spec.label,
        from: formatSettingValue(spec, a),
        to: formatSettingValue(spec, b),
      });
    }
  }
  return changes;
}

/** 读取指定平台（或默认）设置广播序号 */
export function getSettingsBroadcast(platform = null) {
  return readJsonSafe(getBroadcastPath(platform), {
    seq: 0,
    platform: platform || "global",
    updatedAt: null,
    changes: [],
    forced: false,
  });
}

/** 手动触发推送设置到活跃对话 */
export function broadcastSettingsToAll(changes = [], forced = true, platform = null) {
  const cur = getSettingsBroadcast(platform);
  const next = {
    seq: (Number(cur.seq) || 0) + 1,
    platform: platform || "global",
    updatedAt: new Date().toISOString(),
    changes: Array.isArray(changes) ? changes : [],
    forced: Boolean(forced),
  };
  writeJsonAtomic(getBroadcastPath(platform), next);
  return next;
}

/** 读取指定平台的独立持久化设置（若该平台尚未自定义，返回 100% 对齐 DSH 的默认值） */
export function loadPlatformSettings(platform = "antigravity") {
  const p = String(platform || "antigravity").toLowerCase();
  const perFile = platformSettingsFilePath(p);
  const saved = readJsonSafe(perFile, null);
  if (saved) return normalizeSettings(saved, p);
  // 向后兼容：若只有历史单文件 panel-settings.json，读取其对应平台键
  const legacy = readJsonSafe(legacyGlobalSettingsPath(), {});
  return normalizeSettings(legacy, p);
}

/** 仅保存指定平台的独立设置，绝不污染其他平台 */
export function savePlatformSettings(platform = "antigravity", patch = {}) {
  const p = String(platform || "antigravity").toLowerCase();
  const current = loadPlatformSettings(p);
  const migratedPatch = migrateLegacySettingsInput(patch);
  const merged = normalizeSettings({ ...current, ...migratedPatch }, p);
  const changes = diffSettings(current, merged, p);
  writeJsonAtomic(platformSettingsFilePath(p), {
    ...merged,
    _platform: p,
    _updatedAt: new Date().toISOString(),
  });
  if (changes.length > 0) {
    broadcastSettingsToAll(changes, false, p);
  }
  return merged;
}

/** 将指定平台设置恢复为 DSH 对齐默认值 */
export function resetPlatformSettings(platform = "antigravity") {
  const p = String(platform || "antigravity").toLowerCase();
  const defaults = getDefaultSettings(p);
  writeJsonAtomic(platformSettingsFilePath(p), {
    ...defaults,
    _platform: p,
    _updatedAt: new Date().toISOString(),
  });
  broadcastSettingsToAll([], true, p);
  return defaults;
}

/** 向后兼容旧 API：读取面板设置（支持可选 platform 参数） */
export function loadPanelSettings(platform = null) {
  if (platform) return loadPlatformSettings(platform);
  const daemonSaved = readJsonSafe(platformSettingsFilePath("daemon"), {});
  const agySaved = readJsonSafe(platformSettingsFilePath("antigravity"), null);
  const legacy = readJsonSafe(legacyGlobalSettingsPath(), {});
  return normalizeSettings({ ...legacy, ...(agySaved || {}), ...daemonSaved });
}

/** 向后兼容旧 API：保存面板设置（带 platform 时写独立平台文件） */
export function savePanelSettings(patch = {}, platform = null) {
  if (platform) return savePlatformSettings(platform, patch);
  const current = loadPanelSettings();
  const migratedPatch = migrateLegacySettingsInput(patch);
  const merged = normalizeSettings({ ...current, ...migratedPatch });
  const changes = diffSettings(current, merged);
  writeJsonAtomic(legacyGlobalSettingsPath(), {
    ...merged,
    _updatedAt: new Date().toISOString(),
  });
  if (changes.length > 0) {
    broadcastSettingsToAll(changes, false);
  }
  return merged;
}

/**
 * 结合指定平台的独立设置与项目清单，按 settingPrecedence 计算最终生效配置
 */
export function resolveEffectiveSettings(manifest = null, panelSettings = null, platform = null) {
  const panel = panelSettings
    ? normalizeSettings(panelSettings, platform)
    : platform
      ? loadPlatformSettings(platform)
      : loadPanelSettings();
  if (!manifest || panel.settingPrecedence === PRECEDENCE_PANEL) {
    return panel;
  }
  const effective = { ...panel };
  for (const key of PROJECT_SCOPED_KEYS) {
    if (key in manifest && manifest[key] !== undefined) {
      effective[key] = manifest[key];
    }
  }
  return normalizeSettings(effective, platform);
}
