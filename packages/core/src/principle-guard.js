/**
 * 统一根本原则（PRINCIPLES.md / manifest 自定义原则文件）防误改守卫
 *
 * 定位（实用主义零打扰防手滑）：
 * - 覆盖文件写工具、apply_patch 补丁头、Shell 写命令三大修改通道；
 * - 动态读取当前项目 manifest 声明的 principles 文件名（兼顾默认 PRINCIPLES.md）；
 * - 仅防模型未经授权直接覆盖原则文件；绝不修改 OS 只读属性，绝不干扰人类本人手工编辑，放行 Shell 只读查看。
 */
import path from "node:path";
import { readManifest, resolveProjectPaths } from "./project.js";
import { normalizePathKey } from "./utils.js";

const FILE_MUTATION_TOOL_RE =
  /(write|edit|replace|create|modify|save|delete|remove|rename|move|append|prepend|insert|upsert|patch_file)/i;
const PATCH_TOOL_RE = /(apply_patch|apply_diff|patch)/i;
const SHELL_TOOL_RE = /(^|_)(bash|sh|zsh|shell|run_command|exec|execute_command|terminal|powershell|pwsh|cmd)($|_)/i;

// 仅匹配真正会修改/覆写/删除/移动目标文件的 Shell 操作符或命令，放行 cat / grep / head / tail / Get-Content 等只读命令
const SHELL_MUTATION_OP_RE =
  /(>>?|<<|\btee\b|\bsed\s+-i\b|\bawk\b.*-i|\brm\b|\bdel\b|\berase\b|\bRemove-Item\b|\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|\bmv\b|\bMove-Item\b|\bcp\b|\bCopy-Item\b|\btruncate\b|\bpython3?\b|\bnode\b|\bperl\b|\bruby\b)/i;

function resolveProtectedTargets(projectRoot, cwd = "") {
  const baseNames = new Set(["PRINCIPLES.MD"]);
  const absKeys = new Set();
  const root = projectRoot || cwd || "";
  if (root) {
    try {
      const manifest = readManifest(root);
      if (manifest) {
        const paths = resolveProjectPaths(root, manifest);
        if (paths?.principlesPath) {
          absKeys.add(normalizePathKey(paths.principlesPath));
          const bn = path.basename(paths.principlesPath).toUpperCase();
          if (bn) baseNames.add(bn);
        }
        if (manifest.principles) {
          const bn = path.basename(String(manifest.principles)).toUpperCase();
          if (bn) baseNames.add(bn);
        }
      }
    } catch {
      // 清单读取异常时保守回退 PRINCIPLES.MD
    }
  }
  return { baseNames, absKeys, root };
}

function matchesTargetPath(rawPath, targets) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return null;
  const bn = path.basename(cleaned.replace(/\\/g, "/")).toUpperCase();
  if (targets.baseNames.has(bn)) return bn;
  if (targets.root && targets.absKeys.size > 0) {
    const resolved = path.isAbsolute(cleaned) ? cleaned : path.resolve(targets.root, cleaned);
    if (targets.absKeys.has(normalizePathKey(resolved))) return bn || "PRINCIPLES.MD";
  }
  return null;
}

function collectCandidatePaths(args = {}) {
  const list = [];
  if (!args || typeof args !== "object") return list;
  const singleKeys = [
    "path",
    "Path",
    "filePath",
    "file_path",
    "TargetFile",
    "targetFile",
    "target_file",
    "file",
    "filename",
    "destination",
    "dest",
    "target",
    "old_path",
    "new_path",
    "from",
    "to",
  ];
  for (const k of singleKeys) {
    if (typeof args[k] === "string" && args[k].trim()) list.push(args[k]);
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === "string" && p.trim()) list.push(p);
    }
  }
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (typeof f === "string" && f.trim()) list.push(f);
      else if (f && typeof f === "object" && typeof (f.path || f.filePath) === "string") {
        list.push(f.path || f.filePath);
      }
    }
  }
  return list;
}

function extractPatchTargets(args = {}) {
  const texts = [];
  for (const k of ["patch", "input", "diff", "content", "Patch", "patchText"]) {
    if (typeof args?.[k] === "string" && args[k].trim()) texts.push(args[k]);
  }
  const found = [];
  const headerRe = /^(?:\*{3}\s+(?:Update|Add|Delete)\s+File:\s*|\*{3}\s+Move\s+to:\s*|\+\+\+\s+(?:b\/)?|---\s+(?:a\/)?)(.+)$/gm;
  for (const text of texts) {
    let m;
    while ((m = headerRe.exec(text)) !== null) {
      const candidate = String(m[1] || "").trim().split(/\t/)[0];
      if (candidate && candidate !== "/dev/null") found.push(candidate);
    }
  }
  return found;
}

function extractShellCommand(args = {}) {
  if (typeof args === "string") return args;
  if (!args || typeof args !== "object") return "";
  for (const k of ["command", "CommandLine", "cmd", "script", "input"]) {
    if (typeof args[k] === "string" && args[k].trim()) return args[k];
  }
  if (Array.isArray(args.argv)) return args.argv.join(" ");
  if (Array.isArray(args.args)) return args.args.join(" ");
  return "";
}

/**
 * 检测某次工具调用是否企图修改项目根本原则文件
 * @returns {{ matched: boolean, channel?: "file"|"patch"|"shell", targetName?: string, reason?: string }}
 */
export function detectPrincipleMutation(projectRoot, toolName, args = {}, { cwd = "" } = {}) {
  const tName = String(toolName || "").trim();
  if (!tName) return { matched: false };

  // 台账自身的原则提议/授权入口绝不误拦
  if (/^ledger_(propose_principle|principles_access|status|read|search|index|recall|log)$/i.test(tName)) {
    return { matched: false };
  }

  const targets = resolveProtectedTargets(projectRoot, cwd);

  // 1. 补丁工具（apply_patch / apply_diff / patch）：优先检查 diff 头部路径
  if (PATCH_TOOL_RE.test(tName)) {
    const patchPaths = [...collectCandidatePaths(args), ...extractPatchTargets(args)];
    for (const p of patchPaths) {
      const hit = matchesTargetPath(p, targets);
      if (hit) {
        return {
          matched: true,
          channel: "patch",
          targetName: hit,
          reason: `检测到通过补丁工具（${tName}）尝试修改根本原则文件（${hit}），请改用 ledger_propose_principle 提议或先通过 ledger_principles_access 申请授权。`,
        };
      }
    }
  }

  // 2. Shell / 终端命令工具：仅当同时命中原则文件名 + 写入/删除/改写操作符时拦截（放行只读命令）
  if (SHELL_TOOL_RE.test(tName)) {
    const cmdText = extractShellCommand(args);
    if (cmdText && SHELL_MUTATION_OP_RE.test(cmdText)) {
      const upperCmd = cmdText.toUpperCase();
      for (const bn of targets.baseNames) {
        if (upperCmd.includes(bn)) {
          return {
            matched: true,
            channel: "shell",
            targetName: bn,
            reason: `检测到通过终端命令（${tName}）尝试改写根本原则文件（${bn}），请改用 ledger_propose_principle 提议或先通过 ledger_principles_access 申请授权。`,
          };
        }
      }
    }
    return { matched: false };
  }

  // 3. 常规文件写/改/删工具
  if (FILE_MUTATION_TOOL_RE.test(tName)) {
    for (const p of collectCandidatePaths(args)) {
      const hit = matchesTargetPath(p, targets);
      if (hit) {
        return {
          matched: true,
          channel: "file",
          targetName: hit,
          reason: `检测到尝试直接修改根本原则文件（${hit}），请改用 ledger_propose_principle 提议或先通过 ledger_principles_access 申请限时授权。`,
        };
      }
    }
  }

  return { matched: false };
}
