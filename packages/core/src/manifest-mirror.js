/**
 * 清单双份同步镜像模块（对齐 D303 五条硬纪律，支持 V4 .ledger-memory.json 与 V3 .dsh-ledger.json）
 *
 * 五条硬纪律：
 * 1. 项目根清单是唯一权威源（只读根，绝不读镜像）。
 * 2. 记忆子目录 <memoryRoot>/<manifestFileName> 为只写镜像，供人或外部工具查阅。
 * 3. 写序不可颠倒：先原子写根，成功后再写镜像（根写失败绝不碰镜像）。
 * 4. 镜像写失败不回滚根，但必须如实返回 mirrorFailed（绝不静默吞错）。
 * 5. 同一份序列化文本写两处，确保逐字节完全一致。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, isUnderReal, readTextSafe, resolveRealSafe, writeFileAtomic } from "./utils.js";
import { MANIFEST_FILE_V4, manifestFileNameOf } from "./protocol.js";

export const MANIFEST_MIRROR_NAME = MANIFEST_FILE_V4;

function cleanManifestForDisk(manifest) {
  const copy = { ...manifest };
  delete copy._manifestFile;
  return copy;
}

export function manifestMirrorPath(projectRoot, manifest) {
  if (!manifest?.memoryRoot) return null;
  const root = resolveRealSafe(projectRoot);
  const memDir = path.join(root, manifest.memoryRoot);
  if (!isUnderReal(root, memDir)) return null;
  const fileName = manifestFileNameOf(manifest, root);
  const mirrorAbs = path.join(memDir, fileName);
  if (!isUnderReal(memDir, mirrorAbs)) return null;
  return mirrorAbs;
}

/** 同步写入根清单与记忆子目录镜像（同一份文本逐字节相同） */
export function writeManifestSynced(projectRoot, manifest) {
  const root = resolveRealSafe(projectRoot);
  const fileName = manifestFileNameOf(manifest, root);
  const rootPath = path.join(root, fileName);
  const serialized = JSON.stringify(cleanManifestForDisk(manifest), null, 2) + "\n";

  // 步骤 1：先原子写项目根（唯一权威）
  writeFileAtomic(rootPath, serialized);

  // 步骤 2：若有 memoryRoot，逐字节同步写入记忆子目录镜像
  const mirrorPath = manifestMirrorPath(root, { ...manifest, _manifestFile: fileName });
  if (!mirrorPath || mirrorPath === rootPath) {
    return { ok: true, fileName, rootPath, mirrorPath: null, mirrorSynced: false, mirrorSkipped: true };
  }

  try {
    ensureDir(path.dirname(mirrorPath));
    writeFileAtomic(mirrorPath, serialized);
    return { ok: true, fileName, rootPath, mirrorPath, mirrorSynced: true, mirrorFailed: false };
  } catch (err) {
    return {
      ok: true,
      fileName,
      rootPath,
      mirrorPath,
      mirrorSynced: false,
      mirrorFailed: true,
      mirrorError: String(err?.message || err),
    };
  }
}

/** 校验根清单与记忆子目录镜像是否逐字节同步 */
export function verifyManifestMirror(projectRoot, manifest) {
  const root = resolveRealSafe(projectRoot);
  const fileName = manifestFileNameOf(manifest, root);
  const rootPath = path.join(root, fileName);
  const mirrorPath = manifestMirrorPath(root, { ...manifest, _manifestFile: fileName });
  if (!mirrorPath) return { applicable: false, inSync: true, fileName };

  const rootText = readTextSafe(rootPath);
  const mirrorText = readTextSafe(mirrorPath);
  if (mirrorText === null) {
    return { applicable: true, inSync: false, reason: "missing_mirror", fileName, mirrorPath };
  }
  const inSync = rootText === mirrorText;
  return {
    applicable: true,
    inSync,
    reason: inSync ? null : "content_drift",
    fileName,
    mirrorPath,
  };
}

/** 仅用现有权威根文本补齐/修复子目录镜像 */
export function syncManifestMirror(projectRoot, manifest) {
  const root = resolveRealSafe(projectRoot);
  const fileName = manifestFileNameOf(manifest, root);
  const rootPath = path.join(root, fileName);
  const mirrorPath = manifestMirrorPath(root, { ...manifest, _manifestFile: fileName });
  if (!mirrorPath || !fs.existsSync(rootPath)) {
    return { ok: false, skipped: true };
  }
  const rootText = fs.readFileSync(rootPath, "utf8");
  ensureDir(path.dirname(mirrorPath));
  writeFileAtomic(mirrorPath, rootText);
  return { ok: true, fileName, mirrorPath };
}
