/**
 * 自定义扩展记忆模块（6 种模式，100% 双向兼容 DSH extensions/registry.json 协议）
 *
 * 注册表格式（严格对齐原 DSH lib/part8.js）：
 *   { "schemaVersion": 1, "extensions": [ { id, name, description, mode, inject, createdAt, updatedAt } ] }
 * 存储形态：
 *   - 卡片型（decisions / goals / lessons）：extensions/<id>/cards/<key>.md
 *   - 单文件型：active -> LEDGER.md | journal -> JOURNAL.md | plain -> content.md
 * 禁止占用核心保留名：ledger / decisions / journal / goals / lessons / principles
 */
import fs from "node:fs";
import path from "node:path";
import {
  computeEtag,
  ensureDir,
  formatLocalTime,
  isUnderReal,
  readJsonSafe,
  readTextSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from "./utils.js";
import { stampFingerprint, stripFingerprints } from "./fingerprint.js";
import { fingerprintBrandOf } from "./protocol.js";
import { CORE_RESERVED_NAMES, readManifest, resolveProjectPaths } from "./project.js";
import { resolveEffectiveSettings } from "./settings.js";
import { isSafeCardKey } from "./cards.js";

export const EXTENSION_MODES = new Set([
  "decisions",
  "active",
  "journal",
  "goals",
  "lessons",
  "plain",
]);

const CARD_MODES = new Set(["decisions", "goals", "lessons"]);
const SAFE_EXT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/i;

function registryPath(projectRoot, manifest) {
  const paths = resolveProjectPaths(projectRoot, manifest);
  return path.join(paths.extensionsDir, "registry.json");
}

function singleFileNameOf(mode) {
  if (mode === "active") return "LEDGER.md";
  if (mode === "journal") return "JOURNAL.md";
  return "content.md";
}

function normalizeExtEntry(raw) {
  if (!raw || typeof raw !== "object" || !raw.id) return null;
  const mode = EXTENSION_MODES.has(raw.mode) ? raw.mode : "plain";
  const inject = Boolean(raw.inject ?? raw.injectSummary ?? false);
  return {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    description: String(raw.description || ""),
    mode,
    inject,
    injectSummary: inject, // 兼容内部前端读取
    isCard: CARD_MODES.has(mode),
    createdAt: String(raw.createdAt || ""),
    updatedAt: String(raw.updatedAt || ""),
  };
}

function readRegistryRaw(regPath) {
  const raw = readJsonSafe(regPath, null);
  const arr = Array.isArray(raw?.extensions)
    ? raw.extensions
    : Array.isArray(raw?.items)
      ? raw.items
      : [];
  return arr.map(normalizeExtEntry).filter(Boolean);
}

function writeRegistryDshFormat(regPath, list) {
  // 严格按 DSH 原生 schemaVersion + extensions + inject 字段落盘
  const dshExtensions = list.map((e) => ({
    id: e.id,
    name: e.name,
    description: e.description || "",
    mode: e.mode,
    inject: Boolean(e.inject ?? e.injectSummary),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  }));
  writeJsonAtomic(regPath, {
    schemaVersion: 1,
    extensions: dshExtensions,
  });
}

/** 读取扩展记忆注册表（双向兼容 DSH extensions[] 与旧 items[]） */
export function listExtensions(projectRoot) {
  const manifest = readManifest(projectRoot);
  if (!manifest) return [];
  return readRegistryRaw(registryPath(projectRoot, manifest));
}

/** 注册一个新的扩展记忆单元 */
export function registerExtension(projectRoot, { id, name, mode = "plain", description = "", inject = undefined, injectSummary = false }) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const settings = resolveEffectiveSettings(manifest);
  if (!settings.enableExtensions) throw new Error("当前设置已禁用扩展记忆。");

  const cleanId = String(id || "").trim();
  if (!SAFE_EXT_ID_RE.test(cleanId)) throw new Error(`扩展记忆 id 非法: ${cleanId}`);
  if (CORE_RESERVED_NAMES.has(cleanId.toLowerCase())) {
    throw new Error(`扩展记忆 id 不得占用核心保留名: ${cleanId}`);
  }
  if (!EXTENSION_MODES.has(mode)) {
    throw new Error(`不支持的扩展模式: ${mode}（仅支持 decisions/active/journal/goals/lessons/plain）`);
  }

  const paths = resolveProjectPaths(projectRoot, manifest);
  const regPath = registryPath(projectRoot, manifest);
  const list = readRegistryRaw(regPath);
  if (list.some((x) => x.id === cleanId)) {
    throw new Error(`扩展记忆 ${cleanId} 已存在。`);
  }
  if (list.length >= settings.extensionMaxCount) {
    throw new Error(`已达到单项目扩展记忆数量上限（${settings.extensionMaxCount}）。`);
  }

  const extDir = path.join(paths.extensionsDir, cleanId);
  if (!isUnderReal(paths.extensionsDir, extDir)) throw new Error("安全拒绝：扩展路径越界。");
  ensureDir(extDir);

  const now = formatLocalTime(new Date(), false);
  const isCard = CARD_MODES.has(mode);
  if (isCard) {
    ensureDir(path.join(extDir, "cards"));
  } else {
    const fn = singleFileNameOf(mode);
    const fp = path.join(extDir, fn);
    if (!fs.existsSync(fp)) {
      const initContent = `# ${name || cleanId}（扩展记忆 · ${mode}）\n\n${description ? `> ${description}\n\n` : ""}`;
      const finalRaw = settings.autoStampFingerprint && manifest.projectId
        ? stampFingerprint(initContent, { kind: "extension", project: manifest.projectId, key: `extensions/${cleanId}/${fn}`, brand: fingerprintBrandOf(manifest) })
        : initContent;
      writeFileAtomic(fp, finalRaw);
    }
  }

  const wantInject = Boolean(inject ?? injectSummary);
  const item = normalizeExtEntry({
    id: cleanId,
    name: name || cleanId,
    mode,
    description,
    inject: wantInject,
    createdAt: now,
    updatedAt: now,
  });
  list.push(item);
  writeRegistryDshFormat(regPath, list);
  return { ok: true, extension: item };
}

/** 读取扩展记忆内容或卡片列表 */
export function readExtension(projectRoot, { id, key = null }) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const list = listExtensions(projectRoot);
  const ext = list.find((x) => x.id === id);
  if (!ext) throw new Error(`未找到扩展记忆: ${id}`);

  const paths = resolveProjectPaths(projectRoot, manifest);
  const extDir = path.join(paths.extensionsDir, ext.id);

  if (ext.isCard) {
    const cardsDir = path.join(extDir, "cards");
    if (!key) {
      const files = fs.existsSync(cardsDir)
        ? fs.readdirSync(cardsDir).filter((f) => f.endsWith(".md") && f.toUpperCase() !== "INDEX.MD").sort()
        : [];
      return {
        ok: true,
        extension: ext,
        cards: files.map((f) => f.replace(/\.md$/i, "")),
      };
    }
    if (!isSafeCardKey(key)) throw new Error(`非法卡片编号: ${key}`);
    const filePath = path.join(cardsDir, `${key}.md`);
    if (!isUnderReal(cardsDir, filePath)) throw new Error("安全拒绝：卡片路径越界。");
    const raw = readTextSafe(filePath);
    if (raw === null) return { ok: false, error: `未找到卡片 ${key}` };
    return {
      ok: true,
      extension: ext,
      key,
      etag: computeEtag(raw),
      content: stripFingerprints(raw),
    };
  }

  const fn = singleFileNameOf(ext.mode);
  const filePath = path.join(extDir, fn);
  const raw = readTextSafe(filePath) || "";
  return {
    ok: true,
    extension: ext,
    etag: computeEtag(raw),
    content: stripFingerprints(raw),
  };
}

/** 写入扩展记忆（遵循模式语义：journal 只追加；卡片型按 key 写入） */
export function writeExtension(projectRoot, { id, key = null, content = "", mode = "append" }) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const settings = resolveEffectiveSettings(manifest);
  const regPath = registryPath(projectRoot, manifest);
  const list = readRegistryRaw(regPath);
  const ext = list.find((x) => x.id === id);
  if (!ext) throw new Error(`未找到扩展记忆: ${id}`);

  const paths = resolveProjectPaths(projectRoot, manifest);
  const extDir = path.join(paths.extensionsDir, ext.id);
  const now = formatLocalTime(new Date(), false);

  if (ext.isCard) {
    if (!key || !isSafeCardKey(key)) throw new Error(`卡片型扩展记忆必须提供合法 key: ${key}`);
    const cardsDir = path.join(extDir, "cards");
    ensureDir(cardsDir);
    const filePath = path.join(cardsDir, `${key}.md`);
    if (!isUnderReal(cardsDir, filePath)) throw new Error("安全拒绝：路径越界。");
    const clean = String(content).trim() + "\n";
    const fpKey = `extensions/${ext.id}/cards/${key}.md`;
    const finalRaw = settings.autoStampFingerprint && manifest.projectId
      ? stampFingerprint(clean, { kind: "extension", project: manifest.projectId, key: fpKey, brand: fingerprintBrandOf(manifest) })
      : clean;
    writeFileAtomic(filePath, finalRaw);
    ext.updatedAt = now;
    writeRegistryDshFormat(regPath, list);
    return { ok: true, id: ext.id, key, etag: computeEtag(finalRaw) };
  }

  const fn = singleFileNameOf(ext.mode);
  const filePath = path.join(extDir, fn);
  const prevClean = stripFingerprints(readTextSafe(filePath) || "").trimEnd();
  let nextClean;
  if (ext.mode === "journal" || mode === "append") {
    nextClean = `${prevClean}\n\n- [${now}] ${String(content).trim()}\n`;
  } else {
    nextClean = String(content).trim() + "\n";
  }
  const fpKey = `extensions/${ext.id}/${fn}`;
  const finalRaw = settings.autoStampFingerprint && manifest.projectId
    ? stampFingerprint(nextClean, { kind: "extension", project: manifest.projectId, key: fpKey, brand: fingerprintBrandOf(manifest) })
    : nextClean;
  writeFileAtomic(filePath, finalRaw);
  ext.updatedAt = now;
  writeRegistryDshFormat(regPath, list);
  return { ok: true, id: ext.id, etag: computeEtag(finalRaw) };
}

/** 删除扩展记忆注册项（保留或清理数据） */
export function removeExtension(projectRoot, id, { deleteFiles = false } = {}) {
  const manifest = readManifest(projectRoot);
  if (!manifest) throw new Error("项目尚未初始化台账。");
  const regPath = registryPath(projectRoot, manifest);
  const list = readRegistryRaw(regPath);
  const next = list.filter((x) => x.id !== id);
  if (next.length === list.length) return { ok: false, error: `未找到扩展记忆 ${id}` };
  writeRegistryDshFormat(regPath, next);
  if (deleteFiles) {
    const paths = resolveProjectPaths(projectRoot, manifest);
    const extDir = path.join(paths.extensionsDir, id);
    if (isUnderReal(paths.extensionsDir, extDir) && fs.existsSync(extDir)) {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  }
  return { ok: true, removed: id };
}
