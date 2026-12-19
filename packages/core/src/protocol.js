/**
 * Ledger Memory 协议版本与跨代兼容定义（V4 中立协议 ⇄ V3/V2 DSH 历史协议）
 *
 * 协议核心不变式：
 * 1. 新建项目默认采用 V4 中立协议：
 *    - 根清单：.ledger-memory.json（protocolVersion: 4）
 *    - 记忆目录：<项目名>-ledger-memory/（与 V3 保持完全一致，V3→V4 零目录搬家）
 *    - 三处指纹：ledger-fp-front / <!--ledger-id:...--> / [ledger-fp-link]: ledger-memory-fp ...
 * 2. 老项目（.dsh-ledger.json，V3/V2）100% 自动识别并按原格式无损写回：
 *    - 绝不未经用户显式确认就篡改老项目清单名或指纹品牌；
 *    - 在日常对话中经由 SessionStart 温和提醒 + ledger_migrate({ op: "v4" }) 渐进升级。
 */
import fs from "node:fs";
import path from "node:path";

export const MANIFEST_FILE_V4 = ".ledger-memory.json";
export const MANIFEST_FILE_LEGACY = ".dsh-ledger.json";
/** 清单文件探测顺序：V4 优先，V3/V2 无缝回退 */
export const MANIFEST_CANDIDATES = [MANIFEST_FILE_V4, MANIFEST_FILE_LEGACY];

/** 默认导出仍保留 MANIFEST_FILE 指向 V4，但所有读写均应通过 findManifestFile / manifestFileNameOf */
export const MANIFEST_FILE = MANIFEST_FILE_V4;

export const PROTOCOL_V5 = 5;
export const PROTOCOL_V4 = 4;
export const PROTOCOL_V3 = 3;
export const PROTOCOL_V2 = 2;

export const CORE_VERSION = "3.2.0";

/**
 * 在项目根目录探测实际存在的清单文件（优先 V4，回退 V3/V2）
 * @param {string} projectRoot
 * @returns {{ fileName: string, absPath: string, isV4File: boolean } | null}
 */
export function findManifestFile(projectRoot) {
  if (!projectRoot || typeof projectRoot !== "string") return null;
  for (const fileName of MANIFEST_CANDIDATES) {
    const absPath = path.join(projectRoot, fileName);
    if (fs.existsSync(absPath)) {
      return { fileName, absPath, isV4File: fileName === MANIFEST_FILE_V4 };
    }
  }
  return null;
}

/** 判断某目录是否已初始化任意代次台账清单 */
export function hasAnyManifest(projectRoot) {
  return Boolean(findManifestFile(projectRoot));
}

/**
 * 推断清单应使用的协议版本号（4 / 3 / 2）
 * @param {object | null} manifest
 * @param {string | null} [manifestFileName]
 */
export function protocolVersionOf(manifest, manifestFileName = null) {
  if (!manifest || typeof manifest !== "object") return 0;
  if (Number(manifest.protocolVersion) >= PROTOCOL_V4) return Number(manifest.protocolVersion);
  if (manifestFileName === MANIFEST_FILE_V4 || manifest._manifestFile === MANIFEST_FILE_V4) {
    return PROTOCOL_V4;
  }
  if (Number(manifest.protocolVersion) === PROTOCOL_V3 || manifest.memoryRoot) {
    return PROTOCOL_V3;
  }
  return PROTOCOL_V2;
}

/**
 * 决定该项目写入清单时应使用的文件名：
 * - 若 manifest 明确为 V4 或由 .ledger-memory.json 读出 -> .ledger-memory.json
 * - 否则若是 V3/V2 老项目 -> 原地写回 .dsh-ledger.json（零破坏旧版 DSH）
 */
export function manifestFileNameOf(manifest, projectRoot = null) {
  // Version 5 describes the cards, not the manifest filename. Preserve the read source.
  if (MANIFEST_CANDIDATES.includes(manifest?._manifestFile)) return manifest._manifestFile;
  if (projectRoot) {
    const found = findManifestFile(projectRoot);
    if (found) return found.fileName;
  }
  return MANIFEST_FILE_V4;
}

/**
 * 决定该项目写入指纹载体时使用的品牌：
 * - V4 项目 -> "v4" (ledger-fp-front / ledger-id / ledger-fp-link)
 * - V3/V2 老项目 -> "v3" (dsh-fp-front / dsh-id / dsh-fp-link)
 */
export function fingerprintBrandOf(manifest, projectRoot = null) {
  const fn = manifest?._manifestFile || (projectRoot ? findManifestFile(projectRoot)?.fileName : null);
  if (fn === MANIFEST_FILE_LEGACY) return "v3";
  return protocolVersionOf(manifest, fn) >= PROTOCOL_V4 ? "v4" : "v3";
}
