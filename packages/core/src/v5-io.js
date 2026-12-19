// DSH's portable modules return result objects. The Core primitives throw or return booleans.
import fs from 'node:fs';
import path from 'node:path';
import * as io from './utils.js';
import * as codec from './v5-codec.js';
import { findManifestFile } from './protocol.js';
import { backupPathOf } from './backup.js';

export { ensureDir, formatLocalTime as stamp } from './utils.js';
export { applyFingerprint3, decodeKey, readFingerprint3 } from './v5-codec.js';
export const toGitRel = (root, file) => path.relative(root, file).split(path.sep).join('/');
export const isUnderReal = (base, file) => ({ ok: io.isUnderReal(base, file) });
export const readTextSafe = file => io.readTextSafe(file) ?? undefined;
export function readLocalCard(file, info, kind) {
  try {
    if (!fs.lstatSync(file).isFile()) return;
    const text = readTextSafe(file);
    if (!text) return;
    const fp = codec.readFingerprint3(text);
    if (!fp.ok) return fp.corrupt || fp.all ? undefined : text;
    if (info?.manifest?.projectId && fp.id.project !== info.manifest.projectId) return;
    if (fp.id.kind && fp.id.kind !== kind) return;
    if (codec.decodeKey(fp.id.key) !== path.basename(file, '.md')) return;
    if (fp.seal && !verifySeal(text, fp).ok) return;
    return text;
  } catch { return undefined; }
}
export function projectOf(root) {
  const file = findManifestFile(root);
  return file && io.isUnderReal(root, file.absPath) ? io.readJsonSafe(file.absPath)?.projectId : undefined;
}

export function verifySeal(text, parsed = codec.readFingerprint3(text)) {
  const result = codec.verifySeal(text, parsed);
  if (result.ok || !parsed.ok || !parsed.seal || parsed.seals?.some(s => s.seal !== parsed.seal)) return result;
  // Pre-V5 Core sealed the final newline, unlike DSH. Accept exactly that legacy variant.
  const body = codec.applyFingerprint3(text, undefined, { strip: true }).text;
  return codec.sha8Of(body + '\n') === parsed.seal ? { ok: true, legacyNewline: true } : result;
}

export function writeFileAtomic(file, text) {
  try {
    try {
      if (!fs.lstatSync(file).isFile()) throw Error('Not a regular memory file');
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    io.writeFileAtomic(file, text);
    return { ok: true };
  } catch (e) { return { ok: false, reason: e.message }; }
}

export function backupBeforeWrite({ memBase, rel, prevText }) {
  const src = path.resolve(memBase, rel);
  const file = backupPathOf(memBase, src, path.basename(path.dirname(src)));
  if (!io.isUnderReal(memBase, src) || readTextSafe(src) !== prevText) return { ok: false, reason: '卡片已变更' };
  return { ...writeFileAtomic(file, prevText), rel: toGitRel(memBase, file) };
}
