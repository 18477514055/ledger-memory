/** 同步生命周期内核：内置适配器和 daemon 共享状态、成功判据、注入与收尾。无网络依赖。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizePathKey } from './utils.js';
import { formatLocalTime, getLedgerMemoryHome, isUnderReal, normalizeSessionKey, readJsonSafe, shaHex, withFileLock } from './utils.js';
import { getSessionContext, isPluginInstallDir, readManifest, recordSessionContext, resolveProjectPaths, resolveProjectRoot } from './project.js';
import { buildPreInvocationInjection, buildSessionStartInjection, loadSessionState, markFileModified, markLedgerProgress, markMemoryQueried, saveSessionState } from './injection.js';
import { isMemoryQueryTool, renderEpilogueHook } from './epilogue.js';
import { getPrincipleAuthStatus } from './ledger.js';
import { detectPrincipleMutation } from './principle-guard.js';
import { appendActivityLog, recordCapsuleMatter } from './logs-capsule.js';
import { resolveEffectiveSettings } from './settings.js';
import { evaluateCompactionGate, runHighFidelityCompaction } from './compactor.js';
import { recordV5WorkOutput } from './v5-cooling.js';
import { v5Context } from './v5-bridge.js';

const aliases = new Map(Object.entries({
  PreInvocation: 'BeforeTurn', UserPromptSubmit: 'BeforeTurn', PreModelRequest: 'BeforeTurn',
  PreToolUse: 'BeforeTool', 'tool.execute.before': 'BeforeTool',
  PostToolUse: 'AfterTool', 'tool.execute.after': 'AfterTool',
  PreCompact: 'BeforeCompact', PostCompact: 'AfterCompact', Stop: 'TurnStop',
}));
const events = new Set(['SessionStart','BeforeTurn','BeforeTool','AfterTool','BeforeCompact','AfterCompact','TurnStop','PostModelRequest']);

function diag(enabled, line) {
  if (!enabled) return;
  try { fs.appendFileSync(path.join(getLedgerMemoryHome(), 'diag.log'), `[${formatLocalTime(new Date(), true)}] ${line}\n`); } catch { /* 诊断失败不改变 Hook 结果 */ }
}

function decode(value) {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try { return JSON.parse(value); } catch { /* 普通工具文本 */ }
  }
  return value;
}

function* resultObjects(payload) {
  for (const item of [payload, payload.toolResult, payload.toolResponse, payload.tool_response, payload.result, payload.response]) {
    const result = decode(item);
    if (!result || typeof result !== 'object') continue;
    yield result;
    if (result.structuredContent) yield result.structuredContent;
    if (result.details) yield result.details;
    if (Array.isArray(result.content)) for (const part of result.content) {
      const data = decode(part?.text);
      if (data && typeof data === 'object') yield data;
    }
  }
}

export function hookToolSkipped(payload = {}) {
  for (const v of resultObjects(payload)) if (v.preview || v.dryRun || v.skipped) return true;
  return false;
}

/** AGY 原生 PostToolUse 成功时允许没有结果体；其他适配器可传 MCP/JSON 封装。 */
export function hookToolFailure(payload = {}) {
  for (const v of resultObjects(payload)) {
    const code = v.exitCode ?? v.exit_code;
    if (v.error || v.isError || v.is_error || v.ok === false || v.success === false || v.failed === true ||
        /^(?:failed|failure|error|cancelled|canceled|denied|blocked)$/i.test(v.status) || Number(code)) {
      const detail = v.error?.message || v.error || v.message || v.content?.[0]?.text || v.status || 'tool failed';
      return typeof detail === 'string' ? detail : JSON.stringify(detail);
    }
  }
  return null;
}

function toolFiles(name, args, changed) {
  const files = new Set(Array.isArray(changed) ? changed : []);
  for (const k of ['Path','path','filePath','file_path','TargetFile','targetFile','target_file','AbsolutePath','FilePath','file']) {
    if (args[k]) files.add(args[k]);
  }
  if (/patch|apply_diff/i.test(name)) {
    const patch = typeof args === 'string' ? args : args.input || args.patch || args.diff || '';
    for (const m of String(patch).matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm)) files.add(m[1].trim());
  }
  return [...files].filter(f => typeof f === 'string' && f.trim());
}

function isMemoryFile(root, manifest, cwd, file) {
  if (!manifest) return false;
  const target = path.resolve(cwd, file);
  const paths = resolveProjectPaths(root, manifest);
  if (target === paths.manifestPath) return true;
  if (manifest.memoryRoot) return isUnderReal(paths.memoryRoot, target);
  return Object.entries(paths).some(([k,v]) => typeof v === 'string' &&
    (k.endsWith('Dir') ? isUnderReal(v, target) : /(?:Path|File)$/.test(k) && v === target));
}

function identity(payload, platform) {
  const ws = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(p => typeof p === 'string' && p.trim()) : [];
  const explicit = payload.cwd && !isPluginInstallDir(payload.cwd) ? payload.cwd : ws[0];
  const id = [payload.conversationId, payload.sessionId, payload.session_id].find(x => typeof x === 'string' && x.trim());
  const prefix = `${platform}:`;
  const cid = id?.trim() || `anonymous-${shaHex(payload.transcriptPath || explicit || process.cwd())}`;
  const rawCid = cid.startsWith(prefix) ? cid.slice(prefix.length) : cid;
  const sessionKey = normalizeSessionKey(prefix + rawCid, platform);
  // getSessionContext 还兼容最近活跃会话：只允许同平台、同会话的回填。
  const prev = getSessionContext(sessionKey, platform);
  const own = prev?.sessionKey === sessionKey ? prev : null;
  const cwd = explicit || own?.cwd || payload.cwd || process.cwd();
  const workspacePaths = ws.length ? ws : own?.workspacePaths || [];
  let transcriptPath = payload.transcriptPath || payload.transcript_path || own?.transcriptPath || null;
  if (typeof transcriptPath === 'string' && /^~[\\/]/.test(transcriptPath)) transcriptPath = path.join(os.homedir(), transcriptPath.slice(2));
  return { rawCid, sessionKey, cwd, workspacePaths, transcriptPath, platform };
}

function injection(event, text) {
  return { ok: true, event, injectText: text || null, injectSteps: text ? [{ systemMessage: { systemMessage: text } }] : [] };
}

function beforeTurn(event, payload, context, projectRoot, settings, manifest) {
  const { rawCid, sessionKey, platform, transcriptPath } = context;
  const userMessage = [payload.lastUserInput, payload.userMessage, payload.prompt, payload.userText].find(x => typeof x === 'string' && x.trim()) || '';
  const afterCompact = event === 'AfterCompact';
  if (!afterCompact && userMessage) {
    const state = loadSessionState(sessionKey);
    // invocationNum 是模型调用序号，并非用户轮次。工具循环中不重复 L4、尾钩与查询重置。
    const sig = shaHex(JSON.stringify([payload.turnId ?? payload.turn_id ?? payload.userMessageId, userMessage]));
    if (state.lastUserTurnSig !== sig || state.hookTurnFinished) {
      state.lastUserTurnSig = sig;
      state.hookTurnFinished = false;
      state.queriedMemoryThisTurn = false;
      state.epilogueSentThisTurn = false;
      state.stopRecoverySent = false;
      if (!state.turnOwed) state.touchedFilesThisTurn = [];
      saveSessionState(sessionKey, state);
      recordCapsuleMatter(sessionKey, { userQuote: userMessage, transcriptPath, seq: payload.initialNumSteps }, settings);
      if (manifest && settings.logLevels?.L4) appendActivityLog(projectRoot, 'L4', { platform, conversationId: rawCid, invocationNum: payload.invocationNum, userInput: userMessage });
    }
  }
  const outMeta = {};
  const main = buildPreInvocationInjection({ ...context, conversationId: sessionKey, userMessage, forcePostCompact: afterCompact, outMeta });
  const st = loadSessionState(sessionKey);
  const tail = manifest && renderEpilogueHook({
    userText: userMessage, enabled: settings.epilogueHook !== false,
    queriedMemoryThisTurn: !!st.queriedMemoryThisTurn, alreadySentThisTurn: !!st.epilogueSentThisTurn,
    justCompacted: !!outMeta.justCompacted,
  });
  if (tail) {
    st.epilogueSentThisTurn = true;
    saveSessionState(sessionKey, st);
  }
  diag(settings.diagFile, `[${platform}] ${event} cid=${rawCid.slice(0, 8)} mainLen=${main?.length || 0} epilogue=${tail?.triggers?.join(',') || 'none'} compacted=${!!outMeta.justCompacted}`);
  return injection(event, [main, tail?.text].filter(Boolean).join('\n\n'));
}

function dispatch(event, payload, context, audit) {
  const { sessionKey, rawCid, cwd, transcriptPath, platform } = context;
  // 第一条事件也可能来自工具或模型，先登记再解析，避免回落到别的活跃会话。
  recordSessionContext(rawCid, context);
  const input = { ...context, conversationId: sessionKey };
  if (event === 'SessionStart') return injection(event, buildSessionStartInjection(input));
  const { projectRoot } = resolveProjectRoot(input);
  const manifest = readManifest(projectRoot);
  const settings = resolveEffectiveSettings(manifest, null, platform);
  const report = (entry) => audit?.({ platform, source: `hook:${event}`, conversationId: rawCid, projectRoot, ...entry });
  if (event === 'PostModelRequest') {
    const delta = payload.outputTokens ?? payload.token_usage?.output_tokens;
    if (!manifest || !Number.isFinite(delta) || delta <= 0 || hookToolFailure(payload)) return { ok: true, event, skipped: true };
    const ctx = v5Context(projectRoot);
    if (!ctx) return { ok: true, event, skipped: true };
    const meter = withFileLock(`v5-${shaHex(projectRoot)}`, () => recordV5WorkOutput(ctx.memBase, delta));
    return { ok: meter?.ok !== false, event, cumOutputTokens: meter?.cumOutputTokens };
  }
  if (event === 'BeforeTurn' || event === 'AfterCompact') {
    if (event === 'AfterCompact' && platform === 'codex' && settings.codexPostCompactReinject === false) return { ...injection(event, null), skipped: true };
    return beforeTurn(event, payload, context, projectRoot, settings, manifest);
  }
  if (event === 'BeforeCompact') {
    if (!manifest || settings.highFidelityCompact === false || (platform === 'codex' && settings.codexPreCompactSolidify === false)) return { ok: true, event, skipped: true };
    // 预固化不是压缩成功：保留周期、shadow 索引与 keep，门控结果交宿主决定。
    const gate = evaluateCompactionGate(sessionKey, settings);
    const outcome = runHighFidelityCompaction({ projectRoot, conversationId: sessionKey, platform, source: `${platform}:pre-compact`, transcriptPath, tokensBefore: payload.tokensBefore, force: true });
    return { ok: true, event, gate, outcome };
  }
  if (event === 'TurnStop') {
    if (!manifest) return { ok: true, event, decision: 'stop' };
    const state = loadSessionState(sessionKey);
    const idle = payload.fullyIdle !== false;
    const normal = !payload.error && (payload.terminationReason === 'NO_TOOL_CALL' || (platform !== 'antigravity' && !payload.terminationReason));
    const count = state.touchedFilesThisTurn?.length || 0;
    const recover = !!(idle && normal && settings.stopRecoveryGate && !payload.continuationActive && !payload.stop_hook_active && !(payload.executionNum > 0) && !state.stopRecoverySent && state.turnOwed && count);
    if (recover) state.stopRecoverySent = true;
    state.hookTurnFinished = idle && !recover;
    saveSessionState(sessionKey, state);
    diag(settings.diagFile, `[${platform}] TurnStop cid=${rawCid.slice(0, 8)} recover=${recover} owed=${state.turnOwed} files=${count}`);
    if (!recover) return { ok: true, event, decision: 'stop' };
    const missing = [];
    if (state.needsLedgerWrite !== false) missing.push('ledger_write(target=active) 更新台账正文');
    if (state.needsTriage !== false) missing.push('ledger_triage 分流');
    const reason = `【项目台账 · Stop 强追回】本回合修改了 ${count} 个工作区文件，尚缺：${missing.join('、')}。请只补缺项后结束，L1 日志不替代台账正文。`;
    report({ tool: 'StopRecoveryGate', ok: true, blocked: true, summary: reason });
    return { ok: true, event, decision: 'continue', reason };
  }
  const name = String(payload.toolCall?.name || payload.toolName || payload.tool_name || '');
  const args = decode(payload.toolCall?.args ?? payload.toolArgs ?? payload.tool_input ?? {}) || {};
  const ledgerWrite = /(?:^|[_/.:])ledger_write$/i.test(name);
  if (event === 'BeforeTool') {
    const key = { codex: 'codexBlockPrinciplesExit2', opencode: 'opencodeToolExecuteGuard', pi: 'piBlockPrinciplesToolCall' }[platform];
    if ((!key || settings[key] !== false) && !getPrincipleAuthStatus(projectRoot)?.active) {
      const hit = ledgerWrite && String(args.target).toLowerCase() === 'principles'
        ? { matched: true, reason: '修改根本原则请先调用 ledger_principles_access 申请限时授权或用 ledger_propose_principle 提交提案。' }
        : detectPrincipleMutation(projectRoot, name, args, { cwd });
      if (hit.matched) {
        report({ tool: name, ok: true, blocked: true, summary: `原则防手滑拦截：${hit.targetName || 'PRINCIPLES.md'}` });
        return { ok: true, event, decision: 'force_ask', blocked: true, reason: `【项目台账安全防线】${hit.reason}` };
      }
    }
    return { ok: true, event, decision: 'allow', blocked: false };
  }
  const error = hookToolFailure(payload);
  const success = !error && !args.preview && !args.dryRun && !hookToolSkipped(payload);
  const seq = payload.stepIdx;
  const files = toolFiles(name, args, payload.changedFiles);
  const mutates = /(?:^|[_/.:-])(?:write|edit|write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content|replace_file|multi_replace|apply_patch|apply_diff|patch|create_file|delete_file)$/i.test(name);
  if (error) recordCapsuleMatter(sessionKey, { errorText: `[${name}] ${error}`, transcriptPath, seq }, settings);
  if (success && isMemoryQueryTool(name)) markMemoryQueried(sessionKey);
  for (const file of files) {
    const write = mutates || (Array.isArray(payload.changedFiles) && payload.changedFiles.includes(file));
    if (manifest && settings.logLevels?.L2) appendActivityLog(projectRoot, 'L2', { platform, conversationId: rawCid, stepIdx: seq, tool: name, op: error ? 'failed' : !success ? 'preview' : write ? 'write' : 'read', file });
    if (write && success && !ledgerWrite && !isMemoryFile(projectRoot, manifest, cwd, file)) {
      markFileModified(sessionKey, file);
      recordCapsuleMatter(sessionKey, { changedFile: file, transcriptPath, seq }, settings);
    }
  }
  if (manifest && settings.logLevels?.L3) appendActivityLog(projectRoot, 'L3', { platform, conversationId: rawCid, stepIdx: seq, tool: name, error: error || undefined });
  if (success && !mutates && !payload.changedFiles?.length && files.length && /(?:^|[_/.:])(?:view_file|read|read_file)$/i.test(name)) {
    const st = loadSessionState(sessionKey);
    st.recentReadFiles = [...new Set([...(st.recentReadFiles || []), ...files])].slice(-10);
    saveSessionState(sessionKey, st);
  }
  const writesActive = ledgerWrite && ['active', 'ledger'].includes(args.target ?? 'active');
  const triages = /(?:^|[_/.:])ledger_triage$/i.test(name);
  const logs = /(?:^|[_/.:])ledger_log_write$/i.test(name);
  if (success && (ledgerWrite || logs || triages)) {
    const targetId = args.conversationId || args.sessionId;
    const targetRoot = args.projectRoot || args.root;
    if ((!targetId || targetId === sessionKey || targetId === rawCid) &&
         (!targetRoot || normalizePathKey(projectRoot) === normalizePathKey(path.resolve(cwd, targetRoot)))) {
      markLedgerProgress(sessionKey, { kind: writesActive ? 'write' : triages ? 'triage' : 'log' });
    }
  }
  report({ tool: name || 'unknown', ok: !error, blocked: false, error, summary: files.length ? `操作文件 ${path.basename(files[0])}` : '' });
  return { ok: true, event };
}

/** 不绑定宿主输出协议；daemon 可提供 audit(entry) 注入审计。 */
export function dispatchHookLifecycle(rawEvent, payload = {}, { audit } = {}) {
  const raw = rawEvent || payload.hookEventName || payload.event;
  const event = aliases.get(raw) || raw;
  if (!events.has(event)) return { ok: true, event, unhandled: true };
  const platform = String(payload.platform || 'generic').toLowerCase();
  const enabled = readJsonSafe(path.join(getLedgerMemoryHome(), 'platform-state.json'), null)?.enabled;
  if (enabled?.[platform] === false) {
    const decision = event === 'BeforeTool' ? 'allow' : event === 'TurnStop' ? 'stop' : undefined;
    return { ...injection(event, null), bypassed: true, blocked: false, decision };
  }
  const context = identity(payload, platform);
  return withFileLock(`hook-${shaHex(context.sessionKey)}`, () => dispatch(event, payload, context, audit));
}
