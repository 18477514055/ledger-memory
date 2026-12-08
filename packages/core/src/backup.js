/**
 * 热文件固定备份模块（完全对齐原 DSH lib/backup.js）
 *
 * - 热文件（LEDGER.md / JOURNAL.md / PRINCIPLES.md）固定覆盖写单一 .bak（如 _backup/LEDGER.md.bak）
 *   避免 _backup/ 无限堆积时间戳碎片文件。
 * - 卡片文件按 <kind>-<key>.md.bak 固定覆盖写。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, isUnderReal, readTextSafe, writeFileAtomic } from "./utils.js";

export const BACKUP_DIR = "_backup";
export const HOT_FILES = new Set(["LEDGER.md", "JOURNAL.md", "PRINCIPLES.md"]);

export function isHotFile(filePath) {
  return HOT_FILES.has(path.basename(String(filePath || "")));
}

export function backupPathOf(memoryRoot, targetFilePath, kindLabel = "") {
  const baseName = path.basename(String(targetFilePath || ""));
  const bakName = isHotFile(baseName)
    ? `${baseName}.bak`
    : `${kindLabel ? `${kindLabel}-` : ""}${baseName}.bak`;
  const dir = path.join(memoryRoot, BACKUP_DIR);
  const abs = path.join(dir, bakName);
  if (!isUnderReal(memoryRoot, abs)) {
    throw new Error(`安全拒绝：备份路径越界 (${abs})`);
  }
  return abs;
}

/**
 * 写入前执行安全备份（固定 .bak 覆盖，零碎片膨胀；目标不存在时自动跳过）
 */
export function backupBeforeWrite(memoryRoot, targetFilePath, kindLabel = "") {
  try {
    if (!targetFilePath || !fs.existsSync(targetFilePath)) {
      return { ok: true, skipped: true };
    }
    const prev = fs.readFileSync(targetFilePath, "utf8");
    const bakPath = backupPathOf(memoryRoot, targetFilePath, kindLabel);
    ensureDir(path.dirname(bakPath));
    writeFileAtomic(bakPath, prev);
    return { ok: true, skipped: false, backupPath: bakPath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 读取对应热文件/卡片的最新备份 */
export function readBackup(memoryRoot, targetFilePath, kindLabel = "") {
  const bakPath = backupPathOf(memoryRoot, targetFilePath, kindLabel);
  return readTextSafe(bakPath);
}
