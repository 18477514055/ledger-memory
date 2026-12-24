// DSH's portable modules return result objects. The Core primitives throw or return booleans.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as io from './utils.js';
import * as codec from './v5-codec.js';
import { findManifestFile } from './protocol.js';
import { backupPathOf } from './backup.js';

export { ensureDir, formatLocalTime as stamp } from './utils.js';
export { isAbsoluteAnywhere } from './utils.js';
export { applyFingerprint3, decodeKey, encodeKey, readFingerprint3 } from './v5-codec.js';
export const toGitRel = (root, file) => path.relative(root, file).split(path.sep).join('/');
export const isUnder = (base, target) => {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
export const isUnderReal = (base, file) => ({ ok: io.isUnderReal(base, file) });
export const readTextSafe = file => io.readTextSafe(file) ?? undefined;

export function countLines(text) {
  if (typeof text !== 'string' || text === '') return 0;
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

export function archiveStamp(now = new Date(), weekMode) {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const mm = String(m).padStart(2, '0');
  const week = weekMode === 'year'
    ? Math.ceil(((now - new Date(y, 0, 1)) / 86400000 + new Date(y, 0, 1).getDay() + 1) / 7)
    : Math.floor((d - 1) / 7) + 1;
  return { dir: `${y}-${mm}/week${week}`, label: `${y}-${mm} week${week}` };
}

export function memoryBaseOf(info, fallback) {
  const b = info?.memoryBase;
  if (typeof b === 'string' && b !== '') return b;
  if (typeof fallback === 'string' && fallback !== '') return fallback;
  return typeof info?.projectRoot === 'string' ? info.projectRoot : '';
}

/** DSH base.js#stampSec —— local time to the second (audit / opinion timestamps). */
export function stampSec(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${io.formatLocalTime(now, false)}:${pad(now.getSeconds())}`;
}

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

export function identityOfPath(info, absPath) {
  if (info === undefined || typeof info?.memoryBase !== 'string' || absPath === undefined) return undefined;
  const base = path.resolve(info.memoryBase);
  const abs = path.resolve(absPath);
  const rel = path.relative(base, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const posix = rel.split(path.sep).join('/');
  const parts = posix.split('/');
  const baseName = parts[parts.length - 1];
  if (parts[0] === '_backup') return undefined;
  const singletons = [
    [info.active ?? info.activeRel, 'active'],
    [info.journal ?? info.journalRel, 'journal'],
    [info.principles ?? info.principlesRel, 'principles'],
    [info.decisions ?? (info.decisionsDir ? undefined : info.decisionsRel), 'decisions'],
    [info.lessons ?? (info.lessonsDir ? undefined : info.lessonsRel), 'lessons'],
    [info.goals ?? (info.goalsDir ? undefined : info.goalsRel), 'goals'],
    ['SECURITY.md', 'security'],
  ];
  for (const [name, kind] of singletons) {
    if (typeof name === 'string' && name !== '') {
      const normName = name.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      if (posix === normName) return { kind, key: '-' };
    }
  }
  if (baseName.startsWith('.') || /^(INDEX|README|SECURITY)\.(md|markdown|txt)$/i.test(baseName)) return undefined;
  const cardDirs = [
    [info.decisionsDir, 'decisions'],
    [info.lessonsDir, 'lessons'],
    [info.goalsDir, 'goals'],
  ];
  for (const [dirRel, kind] of cardDirs) {
    if (typeof dirRel !== 'string' || dirRel === '') continue;
    const d = dirRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/^(?:\.\/)+/, '');
    if (d !== '' && posix === `${d}/${baseName}` && /\.md$/i.test(baseName) && !/^(INDEX|README|SECURITY)\.md$/i.test(baseName)) {
      return { kind, key: codec.encodeKey(baseName.slice(0, -3)) };
    }
  }
  if (parts[0] === '_work-items' && /\.md$/i.test(baseName)) {
    return { kind: 'work-item', key: codec.encodeKey(posix.replace(/\.md$/i, '')) };
  }
  if (parts[0] === '_extensions' && parts.length >= 2 && /\.md$/i.test(baseName)) {
    return { kind: `ext:${parts[1]}`, key: codec.encodeKey(baseName.slice(0, -3)) };
  }
  return undefined;
}

export function isSafeCardKey(key) {
  if (typeof key !== 'string') return false;
  const k = key.trim();
  if (k === '' || k === '.' || k === '..') return false;
  if (!/^[A-Za-z0-9._-]+$/.test(k)) return false;
  if (k.startsWith('..') || /\.md$/i.test(k) || /^(?:INDEX|README|SECURITY)$/i.test(k)) return false;
  return true;
}

export function cardModeOf(info, kind) {
  if (kind !== 'decisions' && kind !== 'lessons' && kind !== 'goals') {
    const map = { active: info?.activeRel || info?.manifest?.active, journal: info?.journalRel || info?.manifest?.journal, principles: info?.principlesRel || info?.manifest?.principles };
    return { card: false, fileRel: map[kind] };
  }
  const dirRel = kind === 'decisions' ? (info?.decisionsDir ?? info?.manifest?.decisionsDir)
    : kind === 'lessons' ? (info?.lessonsDir ?? info?.manifest?.lessonsDir)
    : (info?.goalsDir ?? info?.manifest?.goalsDir);
  if (typeof dirRel === 'string' && dirRel !== '') return { card: true, dirRel };
  const fileRel = kind === 'decisions' ? (info?.decisionsRel ?? info?.manifest?.decisions)
    : kind === 'lessons' ? (info?.lessonsRel ?? info?.manifest?.lessons)
    : (info?.goalsRel ?? info?.manifest?.goals);
  return { card: false, fileRel };
}

export function cardFileAbs(root, dirRel, key) {
  if (!isSafeCardKey(key) || typeof root !== 'string' || typeof dirRel !== 'string' || !dirRel.trim()) return undefined;
  const dir = path.resolve(root, dirRel);
  const abs = path.resolve(dir, `${key.trim()}.md`);
  if (!io.isUnderReal(dir, abs)) return undefined;
  return abs;
}

export const CHANGE_REGISTER_HEADING = '## 变更登记（插件自动维护）';
export const MAX_READ_CHARS = 24000;
export function numOf(_key, fallback) {
  return fallback;
}
export function splitChangeRegister(text) {
  const s = String(text ?? '');
  const idx = s.indexOf(CHANGE_REGISTER_HEADING);
  if (idx < 0) return { body: s.trimEnd(), register: '' };
  return { body: s.slice(0, idx).trimEnd(), register: s.slice(idx).trimEnd() };
}
export function signalId(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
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
