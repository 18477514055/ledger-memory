// The same V5 operations back both MCP transports and the Pi extension.
import path from 'node:path';
import { normalizeSessionKey, withFileLock, withProjectWriter, shaHex, resolveRealSafe, isUnderReal } from './utils.js';
import { refuseMemoryRoleCollision } from './memory-role-guard.js';
import { readManifest, resolveProjectPaths, writeManifest } from './project.js';
import { readCoreDocument, writeActiveLedger, appendJournalEntry, archiveActiveEntries, splitChangeRegister } from './ledger.js';
import { listCards, nextCardKey, readCard, writeCard } from './cards.js';
import { appendActivityLog } from './logs-capsule.js';
import { nextV5UpgradeBatch, commitV5UpgradeBatch, rebindV5ProjectCards, V5_PROTOCOL_VERSION } from './v5-protocol.js';
import { buildV5BlockArchivePlan, evaluateV5CoolingCandidates, extractV5ActiveBlocks, readV5WorkMeter } from './v5-cooling.js';
import { updateV5SessionHotState } from './v5-state.js';
import { writeItem, runWorkAction } from './work-items.js';
import { buildCoreProjectInfo } from './memory-map.js';

const fail = error => ({ ok: false, error });
const serial = (root, fn) => withFileLock(`v5-${shaHex(resolveRealSafe(root))}`, fn, { staleMs: 120000 });
export function v5Context(projectRoot) {
  if (!projectRoot) return null;
  const manifest = readManifest(projectRoot);
  if (!manifest?.memoryRoot) return null; // no V5 sidecars at a flat project root
  const paths = resolveProjectPaths(projectRoot, manifest);
  const memBase = paths.memoryRoot;
  if (resolveRealSafe(memBase) === paths.projectRoot || !isUnderReal(paths.projectRoot, memBase)) return null;
  for (const name of ['STATE.md','_v5-state-sessions.json','_v5-work-meter.json','_v5-upgrade-progress.json']) {
    const check = refuseMemoryRoleCollision(memBase, manifest, 'v5-sidecar', path.join(memBase, name), { writing:true });
    if (!check.ok) return null;
  }
  const active = readCoreDocument(projectRoot);
  return { memBase, info: { manifest, projectRoot: paths.projectRoot, activeText: active.content,
    activeRel: manifest.active, activeEtag: active.etag, relocated: active.relocated,
    logRel: manifest.logDir, decisionsDir: manifest.decisionsDir, goalsDir: manifest.goalsDir, lessonsDir: manifest.lessonsDir } };
}

export function saveV5HotState(projectRoot, sessionId, hotState, platform) {
  if (!hotState) return;
  try {
    return serial(projectRoot, () => {
      const ctx = v5Context(projectRoot);
      if (!ctx) return fail('请先启用隔离记忆目录。');
      return updateV5SessionHotState(projectRoot, ctx.memBase, ctx.info, normalizeSessionKey(sessionId, platform), hotState);
    });
  } catch (e) { return fail(e.message); }
}

function archive(root, a, sid, { memBase, info }) {
  const { body, register } = splitChangeRegister(info.activeText);
  const revision = info.manifest.revision ?? 1;
  if (a.plan) {
    const blocks = extractV5ActiveBlocks(body).filter(b => !b.isPointerSection && !b.isChangeRegister)
      .map(({ id, heading, key, lines, isPinned, isDone }) => ({ id, heading, key, lines, isPinned, isDone }));
    const meter = readV5WorkMeter(memBase);
    return { ok: true, revision, blocks, cooling: meter.ok === false ? meter : evaluateV5CoolingCandidates(body, meter, a) };
  }
  if (info.relocated || a.ifRevision !== revision) return { ...fail('请重新获取 plan，传入当前 ifRevision 并确认台账未移动。'), conflict: true, revision };
  const plan = buildV5BlockArchivePlan(body, a.blocks, { ...a, archiveRelHint: info.manifest.archiveDir || '_ledger-archive/' });
  if (!plan.ok) return { ...plan, error: plan.reason };
  const remainder = plan.newActive.trimEnd() || '# 项目台账';
  const result = archiveActiveEntries(root, { entriesText: plan.entries, remainingActiveText: `${remainder}\n\n${register}`,
    reason: String(a.label || plan.tierLabel).replace(/[\r\n]/g, ' '), ifMatch: info.activeEtag, conversationId: sid });
  return { ...result, tier: plan.tier, selected: plan.selected, revision: result.activeResult?.revision ?? revision };
}

function bump(root, sid, action, result, upgrade = false) {
  const manifest = readManifest(root);
  if (upgrade) manifest.protocolVersion = V5_PROTOCOL_VERSION;
  manifest.revision = (Number(manifest.revision) || 1) + 1;
  manifest.lastWriterConversationId = sid;
  const next = writeManifest(root, manifest);
  appendActivityLog(root, 'L0', { conversationId: sid, action, key: result.key, revision: next.revision });
  return { ...result, revision: next.revision, protocolVersion: next.protocolVersion,
    ...(next._lastMirrorError ? { mirrorError: next._lastMirrorError } : {}) };
}

function migrate(root, a, sid, { memBase, info }) {
  if (!info.decisionsDir && !info.goalsDir && !info.lessonsDir) return fail('请先启用卡片目录。');
  const result = a.op === 'v5' ? nextV5UpgradeBatch(memBase, info, { batchSize: a.batchSize })
    : a.op === 'v5_commit' ? commitV5UpgradeBatch(root, memBase, info, a.updates)
    : rebindV5ProjectCards(root, memBase, info, a);
  const upgrade = result.ok && (result.allCompleted || result.done) && Number(info.manifest.protocolVersion || 0) < 5;
  if (result.appliedCount || result.reboundCount || upgrade) return bump(root, sid, `ledger_migrate/${a.op}`, result, upgrade);
  return result;
}

function lessons(root, a, sid) {
  const op = a.op || 'list';
  const id = a.id || a.key;
  if (op === 'list') {
    const cards = listCards(root, 'lessons', { includeRetired: a.includeRetired === true }).filter(c =>
      (!a.type || a.type === (c.key.startsWith('E') ? '经验' : '教训')) && (!a.kind || c.fields?.['分类'] === a.kind));
    return { ok: true, count: cards.length, cards };
  }
  if (id && !/^[EL]\d+$/.test(id)) return fail('经验/教训编号必须是 E 或 L 加数字。');
  const old = id && readCard(root, 'lessons', id);
  if (op === 'read') return old ? { ok: true, card: old } : fail('请指定存在的经验或教训卡片。');
  if (!['write','add','revise','supersede','retire','rm'].includes(op)) return fail('未知操作。');
  if (op !== 'write' && op !== 'add' && !old) return fail('请指定需要修订、替代或退役的旧卡。');
  if (op === 'add' && old) return fail('编号已存在，请用 revise。');
  if (old && a.ifMatch && old.etag !== a.ifMatch) return { ...fail('卡片已变更。'), conflict: true };
  const type = a.type || (id ? id.startsWith('E') ? '经验' : '教训' : a.category || '教训');
  const prefix = type === '经验' ? 'E' : 'L';
  if (id && !id.startsWith(prefix)) return fail('卡片类型与编号不符。');
  const replacing = op === 'supersede';
  const retiring = op === 'retire' || op === 'rm';
  const create = replacing || !old;
  const key = replacing || !id ? nextCardKey(root, 'lessons', type) : id;
  const fields = { 类型: type };
  for (const [k,val] of Object.entries({ 分类: a.kind, 现象: a.symptom, 根因: a.cause, 出处: a.source, 正解: a.fix,
    适用范围: a.scope, 相关文件: a.files?.join('\n') })) if (val !== undefined) fields[k] = val;
  const evidence = type === '经验' ? '出处' : '根因';
  if (a.sourceOrRootCause) fields[evidence] = a.sourceOrRootCause;
  if (create && (!a.title?.trim() || !fields[evidence]?.trim())) return fail(`请提供标题与${evidence}。`);
  const v5 = { status: retiring ? 'deprecated' : a.status || (!create && old.v5?.isV5 && old.v5.status) || 'active',
    customLabel: a.customLabel, scope: a.scope ? [a.scope] : undefined, triggers: a.triggers, files: a.files,
    supersedes: replacing ? [...new Set([id, ...(a.supersedes || [])])] : a.supersedes, summary: a.summary, rationale: a.reason };
  const payload = { v5, preview: a.preview, conversationId: sid, ifMatch: create ? undefined : old.etag,
    reason: a.reason || (retiring ? '退役，原文保留供回查' : op === 'revise' ? '修订' : undefined) };
  if (!retiring) Object.assign(payload, { fields, title: a.title || old?.title, body: a.body ?? (create ? '' : old.body) });
  const res = writeCard(root, 'lessons', key, payload);
  return { ...res, id: key };
}

function decision(root, a, sid) {
  const content = a.content ?? a.body;
  const heading = content?.match(/^##\s+(D\d+)\s*[·:：-]\s*([^\n]+)/);
  const key = a.entry || heading?.[1] || nextCardKey(root, 'decisions');
  if (!/^D\d+$/.test(key) || (heading && heading[1] !== key)) return fail('决策标题与编号不符。');
  const old = readCard(root, 'decisions', key);
  if (old && (!a.entry || !a.ifMatch)) return { ...fail('决策已存在，请显式提供 entry 和最新 ifMatch。'), conflict: true };
  if (!old && a.ifMatch) return { ...fail('原卡已不存在。'), conflict: true };
  if (!content?.trim() && !a.title && !a.fields && !old) return fail('决策内容不能为空。');
  const payload = { title: a.title || heading?.[2] || a.v5?.title || old?.title || key,
    v5: a.v5 || (old ? undefined : { status: 'active' }), ifMatch: a.ifMatch, preview: a.preview, conversationId: sid };
  if (heading && !a.fields) payload.content = content;
  else if (content || a.fields || a.title) Object.assign(payload, { fields: a.fields || {}, body: content ?? old?.body });
  return writeCard(root, 'decisions', key, payload);
}

function workItemWrite(root, a, sid) {
  const target = a.target === 'ledger' ? 'active' : (a.target || 'active');
  if (a.workAction !== undefined) {
    if (target !== 'active') return fail('workAction 仅适用于 active。');
    const info = buildCoreProjectInfo(root);
    return runWorkAction(workItemContext(root, sid), info, a);
  }
  if (target !== 'active' || ['content', 'fields', 'entry', 'ifMatch', 'mode', 'v5'].some(k => a[k] !== undefined) || a.preview === true) {
    return fail('workItem 仅适用于 active；不要同时传 content、mode 或编辑器参数。');
  }
  const info = buildCoreProjectInfo(root);
  return writeItem(workItemContext(root, sid), info, a);
}

function workItemContext(root, sid) {
  return {
    inspect: () => buildCoreProjectInfo(root),
    session: sid,
    write: (wArgs = {}, internal = {}) => {
      const t = wArgs.target === 'ledger' ? 'active' : (wArgs.target || 'active');
      if (t === 'active') {
        if (internal?.expectedRaw !== undefined) {
          const cur = readCoreDocument(root, 'active');
          if (cur?.raw !== undefined && cur.raw !== internal.expectedRaw) {
            return { ok: false, stale: true, error: '活跃台账已被其他写入更改，请重新读取。' };
          }
        }
        return writeActiveLedger(root, {
          content: wArgs.content ?? '',
          mode: wArgs.mode || 'replace',
          ifRevision: wArgs.ifRevision,
          conversationId: sid,
          onBeforeWrite: internal?.prepare,
        });
      }
      if (t === 'journal') {
        return appendJournalEntry(root, { content: wArgs.content ?? '', conversationId: sid });
      }
      if (t === 'decisions') {
        return decision(root, wArgs, sid);
      }
      return fail(`workItem 不支持的子目标：${t}`);
    },
  };
}

/** Return undefined only for requests belonging to the legacy dispatcher. */
export function runV5Tool(name, args = {}, { projectRoot, sessionId, platform } = {}) {
  const isWorkOp = name === 'ledger_write' && (args.workItem !== undefined || args.workAction !== undefined);
  const handler = isWorkOp ? workItemWrite
    : name === 'ledger_archive' && (args.plan || args.blocks !== undefined) ? archive
    : name === 'ledger_migrate' && ['v5','v5_commit','rebind_project'].includes(args.op) ? migrate
    : name === 'ledger_lessons' ? lessons : name === 'ledger_write' && args.target === 'decisions' ? decision : null;
  if (!handler) return undefined;
  const sid = normalizeSessionKey(sessionId || args.conversationId, platform);
  try {
    return withProjectWriter(projectRoot, () => {
      const ctx = handler === migrate || handler === archive ? v5Context(projectRoot) : null;
      if (!ctx && (handler === migrate || handler === archive)) return fail('请先启用隔离记忆目录，排除 V5 状态文件路径冲突。');
      const res = handler(projectRoot, args, sid, ctx);
      if (!res.ok) return { ...res, error: res.error || res.reason || '操作失败' };
      if ((handler === decision || handler === lessons) && res.key && !res.preview) return bump(projectRoot, sid, name, res);
      return res;
    });
  } catch (e) { return fail(e.message); }
}
