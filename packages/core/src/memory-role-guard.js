/**
 * 跨记忆类别角色防混用守卫（完全对齐原 DSH lib/memory-role-guard.js）
 *
 * 防止手工编辑或旧版清单导致：
 * 1. 两个不同核心记忆类别（active/decisions/journal/goals/lessons/principles）指向同一物理文件；
 * 2. 某类目标落入另一类的卡片目录；
 * 3. 普通记忆类别误指向磁盘上已存在但未登记的 PRINCIPLES.md。
 */
import fs from "node:fs";
import path from "node:path";
import { isUnderReal, normalizePathKey, resolveRealSafe } from "./utils.js";

const CORE_ROLES = ["active", "decisions", "journal", "goals", "lessons", "principles"];

function roleTargetsOf(memoryRoot, manifest) {
  return {
    active: { file: manifest?.active || "LEDGER.md", dir: null },
    journal: { file: manifest?.journal || "JOURNAL.md", dir: null },
    principles: { file: manifest?.principles || "PRINCIPLES.md", dir: null },
    decisions: { file: manifest?.decisions || null, dir: manifest?.decisionsDir || "decisions" },
    goals: { file: manifest?.goals || null, dir: manifest?.goalsDir || "goals" },
    lessons: { file: manifest?.lessons || null, dir: manifest?.lessonsDir || "lessons" },
  };
}

/**
 * 校验对 (targetKind, targetAbs) 的读写是否存在跨角色路径碰撞
 * @returns {{ ok: boolean, reason?: string, status?: number }}
 */
export function refuseMemoryRoleCollision(memoryRoot, manifest, targetKind, targetAbs, { writing = false } = {}) {
  if (!isUnderReal(memoryRoot, targetAbs)) {
    return { ok: false, status: 403, reason: "安全拒绝：目标超出记忆目录边界。" };
  }
  // 禁止符号链接直接读写（直接 lstatSync，避免 existsSync 漏检指向不存在目标的悬空软链）
  try {
    if (fs.lstatSync(targetAbs).isSymbolicLink()) {
      return { ok: false, status: 403, reason: "安全拒绝：不允许通过符号链接读写记忆文件。" };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return { ok: false, status: 403, reason: `安全拒绝：无法校验目标路径类型（${err?.code || "ERR"}）。` };
    }
  }

  const targetKey = normalizePathKey(targetAbs);
  const targets = roleTargetsOf(memoryRoot, manifest);

  for (const role of CORE_ROLES) {
    if (role === targetKind) continue;
    const spec = targets[role];
    if (spec.dir) {
      const otherDirAbs = resolveRealSafe(path.join(memoryRoot, spec.dir));
      if (isUnderReal(otherDirAbs, targetAbs) && normalizePathKey(otherDirAbs) !== normalizePathKey(memoryRoot)) {
        return {
          ok: false,
          status: 409,
          reason: `角色防混用拒绝：目标落入另一记忆类别 ${role} 的卡片目录 (${spec.dir})。`,
        };
      }
    }
    if (spec.file) {
      const otherFileAbs = resolveRealSafe(path.join(memoryRoot, spec.file));
      if (normalizePathKey(otherFileAbs) === targetKey) {
        return {
          ok: false,
          status: 409,
          reason: `角色防混用拒绝：目标文件同时登记为 ${targetKind} 与 ${role}。`,
        };
      }
    }
  }

  // 即使未在清单显式登记，常规 PRINCIPLES.md（含悬空软链）仍受保护
  const conventionalPrinciples = path.join(memoryRoot, "PRINCIPLES.md");
  let principlesPresent = false;
  try {
    fs.lstatSync(conventionalPrinciples);
    principlesPresent = true;
  } catch {
    principlesPresent = false;
  }
  if (
    targetKind !== "principles" &&
    (principlesPresent || writing) &&
    normalizePathKey(conventionalPrinciples) === targetKey
  ) {
    return { ok: false, status: 403, reason: "安全拒绝：根本原则文件 PRINCIPLES.md 不能作为普通记忆编辑。" };
  }

  if (writing && targetKind === "principles") {
    return { ok: false, status: 403, reason: "保护边界：根本原则在通用编辑路径中只读，请走提案审批或限时授权流程。" };
  }

  return { ok: true };
}
