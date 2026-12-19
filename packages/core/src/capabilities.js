/**
 * 能力清单与可选协议升级提示。协议支持上限不改变既有项目的写回格式。
 *
 * - 幂等落盘 ~/.ledger-memory/capabilities.json（绝不污染工作区）
 * - SessionStart 首轮检查未启用能力（goals / lessons / extensions）或旧代次协议（V2 / V3）
 * - 若清单含 protocolDeclined: true 或 upgradeDeclined: true，永久静默
 */
import fs from "node:fs";
import path from "node:path";
import { formatLocalTime, getPluginDataDir, readJsonSafe, writeJsonAtomic } from "./utils.js";
import { CORE_VERSION, PROTOCOL_V4, PROTOCOL_V5, protocolVersionOf } from "./protocol.js";
import { resolveProjectPaths } from "./project.js";

export const PLUGIN_VERSION = CORE_VERSION;

export const CAPABILITY_ITEMS = [
  "active",
  "decisions",
  "journal",
  "goals",
  "lessons",
  "principles",
  "extensions",
  "logs-L0-L4",
  "audit-L0-split",
  "capsule-v3",
  "protocol-v4-neutral",
  "protocol-v5",
  "v5-state",
  "v5-memory-map-2",
  "v5-dynamic-recall",
  "v5-output-cooling",
  "post-compact-recovery",
  "recall-two-stage",
  "shadowed-index",
  "epilogue-hook",
  "block-weight-0-100",
  "file-anchor-6d",
  "manifest-mirror-d303",
  "memory-role-guard",
  "backup-hot-bak",
  "workbench-readonly-views",
  "tail-focus-optional",
  "daemon-multi-agent",
];

export function capabilitiesFilePath() {
  return path.join(getPluginDataDir(), "capabilities.json");
}

/** 幂等写入全局能力清单 capabilities.json */
export function writeCapabilityManifest({ toolCount = 23, settingCount = 0, plugin = "ledger-memory" } = {}) {
  const filePath = capabilitiesFilePath();
  const payload = {
    schemaVersion: 2,
    plugin,
    version: PLUGIN_VERSION,
    dshAlignedVersion: "1.9.0",
    protocolVersion: PROTOCOL_V5,
    supportedProtocols: [2, 3, 4, PROTOCOL_V5],
    toolCount,
    settingCount,
    capabilities: CAPABILITY_ITEMS,
  };
  const existing = readJsonSafe(filePath, null);
  if (existing && Object.keys(payload).every((k) => JSON.stringify(existing[k]) === JSON.stringify(payload[k]))) {
    return { ok: true, updated: false, path: filePath, manifest: existing };
  }
  const full = {
    ...payload,
    updatedAt: formatLocalTime(new Date(), true),
  };
  writeJsonAtomic(filePath, full);
  return { ok: true, updated: true, path: filePath, manifest: full };
}

/** 读取已落盘的能力清单 */
export function readCapabilityManifest() {
  return readJsonSafe(capabilitiesFilePath(), null);
}

/**
 * 检查当前项目未启用的可选能力或旧版协议，生成 SessionStart 首轮温和提示
 * 尊重清单中的 protocolDeclined / upgradeDeclined 永久静默字段
 */
export function renderUnenabledCapabilitiesAndUpgrade(projectRoot, manifest) {
  if (!manifest) return "";
  if (manifest.protocolDeclined === true || manifest.upgradeDeclined === true) {
    return "";
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  const protoVer = protocolVersionOf(manifest, paths.manifestFile);
  const tips = [];

  if (!paths.isV3) {
    tips.push(
      `当前项目为 V${protoVer} 扁平布局；如需源码与记忆完全隔离，可向使用者确认后干跑 \`ledger_migrate({op:"v3", dryRun:true})\`。`
    );
  } else if (protoVer < PROTOCOL_V4) {
    tips.push(
      "当前项目使用旧版 V3 协议（`.dsh-ledger.json` + `dsh-fp-*`）；如需升级为跨平台中立的 **V4 协议**（`.ledger-memory.json` + `ledger-fp-*`，记忆目录零搬家），可向使用者确认后干跑 `ledger_migrate({op:\"v4\", dryRun:true})`。"
    );
  }

  if (paths.isV3 && protoVer < PROTOCOL_V5) {
    tips.push(`V${protoVer} 可继续原地使用，不自动迁移。仅经使用者确认升级后，再用 \`ledger_migrate({op:"v5"})\` 分批补齐 11 态抬头（无待补卡时直接升级）。`);
  }

  const unenabled = [];
  if (!paths.goalsDir || !fs.existsSync(paths.goalsDir)) {
    unenabled.push("目标树（`goals/`，可调 `ledger_goals` 启用）");
  }
  if (!paths.lessonsDir || !fs.existsSync(paths.lessonsDir)) {
    unenabled.push("经验教训库（`lessons/`，可调 `ledger_lessons` 启用）");
  }
  const extReg = path.join(paths.extensionsDir, "registry.json");
  if (!fs.existsSync(extReg)) {
    unenabled.push("自定义扩展记忆（`extensions/`，可调 `ledger_extension` 挂载 6 种模式）");
  }

  if (unenabled.length > 0) {
    tips.push(`当前项目尚未启用的可选能力：${unenabled.join(" · ")}。`);
  }

  if (tips.length === 0) return "";
  return [
    "### 可选能力与协议提示（首轮温和提醒）",
    ...tips.map((t) => `- ${t}`),
    `- 如无需此类提示，可在 \`${paths.manifestFile}\` 写入 \`"protocolDeclined": true\` 永久静默。`,
  ].join("\n");
}
