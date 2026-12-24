/** node tests/pi-parity.test.mjs; optionally set LEDGER_PI_SDK_MODULES to an isolated Pi 1.7 node_modules. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ledger-parity-'));
const project = path.join(temp, 'sample');
const agentDir = path.join(temp, 'agent');
const modules = process.env.LEDGER_PI_SDK_MODULES;
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: agentDir, LEDGER_MEMORY_HOME: path.join(temp, 'memory'),
  LEDGER_MEMORY_ISOLATE_LEGACY: '1', LEDGER_NO_DAEMON_BRIDGE: '1',
});
const sent = [], notifications = [], requests = [], executed = new Set();
const sessionId = 'parity-pi';
const sid = `pi:${sessionId}`;
const transcript = path.join(temp, 'branch.jsonl');
const entries = [
  { type: 'message', message: { role: 'user', content: 'visible user' } },
  { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'visible response' }] } },
  { type: 'message', message: { role: 'bashExecution', output: 'not message content' } },
];
const ctx = {
  cwd: project, hasUI: true, ui: { notify: text => notifications.push(text), select: (_, choices) => choices[1] },
  compact: options => requests.push(options), hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => sessionId, getSessionFile: () => transcript, getBranch: () => entries },
};
const corePath = fileURLToPath(new URL('../packages/core/src/index.js', import.meta.url));
const source = fs.readFileSync(new URL('../adapters/pi/index.ts', import.meta.url), 'utf8')
  .replace('__LEDGER_CORE_ENTRY__', () => corePath.replaceAll('\\', '/'));

async function load() {
  const send = (...values) => sent.push(values);
  const handlers = new Map(), tools = new Map(), commands = new Map();
  let validate = (_tool, call) => call.arguments;
  if (modules) {
    const sdk = name => import(pathToFileURL(path.resolve(modules, '@earendil-works', name, 'dist/index.js')).href);
    const { discoverAndLoadExtensions } = await sdk('pi-coding-agent');
    validate = (await sdk('pi-ai')).validateToolArguments;
    const file = path.join(temp, 'index.ts');
    fs.writeFileSync(file, source);
    const loaded = await discoverAndLoadExtensions([file], project, agentDir);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    loaded.runtime.sendMessage = send;
    const [ext] = loaded.extensions;
    for (const [name, list] of ext.handlers) handlers.set(name, list[0]);
    for (const [name, tool] of ext.tools) tools.set(name, tool.definition);
    for (const [name, cmd] of ext.commands) commands.set(name, cmd);
  } else {
    const file = path.join(temp, 'extension.mjs');
    fs.writeFileSync(file, transformSync(source, { loader: 'ts', format: 'esm', target: 'node22' }).code);
    (await import(pathToFileURL(file).href)).default({
      registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, cmd) => commands.set(name, cmd),
      on: (name, fn) => handlers.set(name, fn), sendMessage: send,
    });
  }
  const emit = (name, props = {}, context = ctx) => handlers.get(name)({ type: name, ...props }, context);
  const call = async (name, input = {}, context = ctx) => {
    const tool = tools.get(name);
    assert.ok(tool, name);
    const args = validate(tool, { name, arguments: input, type: 'toolCall', id: 't' });
    const out = await tool.execute('t', args, undefined, undefined, context);
    executed.add(name);
    await emit('tool_result', { toolName: name, input: args, ...out, isError: false }, context);
    return out.details;
  };
  return { emit, call, tools, commands };
}

try {
  fs.mkdirSync(project);
  fs.mkdirSync(agentDir);
  fs.writeFileSync(transcript, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const core = await import('../packages/core/src/index.js');
  const { MODEL_TOOL_NAMES } = await import('../packages/daemon/src/mcp-factory.js');
  const { call, emit, tools, commands } = await load();
  assert.equal(tools.size, 25, `Pi 应注册 25 个原生工具，实际 ${tools.size}`);
  assert.deepEqual([...tools.keys()].sort(), [...MODEL_TOOL_NAMES].sort());
  assert.equal((await call('ledger_status')).initialized, false);
  await call('ledger_init', { protocol: 'v4' });
  assert.equal((await call('ledger_status')).protocolVersion, 4);
  const { memBase } = core.v5Context(project);
  await commands.get('ledger').handler('', ctx);
  assert.match(notifications.pop(), /V4/);
  const active = await call('ledger_write', { content: '## Pi test\nCrossPlatformSample', hotState: { cursor: 'Pi cursor' } });
  assert.equal(active.ok, true);
  assert.equal(core.readV5HotSessions(memBase).find(s => s.sessionId === sid)?.cursor, 'Pi cursor');
  assert.ok((await call('ledger_archive', { plan: true })).blocks.length);
  const decision = await call('ledger_write', { target: 'decisions', title: 'Pi test', body: 'Decision', v5: { status: 'active', triggers: ['PiSignalXYZ'], summary: 'Sample decision' } });
  assert.equal(decision.ok, true, JSON.stringify(decision));
  const workRes = await call('ledger_write', { target: 'active', workItem: { id: 'pi-work-1', goal: 'Pi 25 tools parity', progress: 'Testing workItem', gap: 'None', next: 'Verify map', evidence: 'pi-parity.test.mjs', status: 'active' } });
  assert.equal(workRes.ok, true, JSON.stringify(workRes));
  assert.equal((await call('ledger_write', { target: 'active', workAction: 'list' })).ok, true);
  const opinionAdd = await call('ledger_opinions', { op: 'add', text: 'Pi card opinion note', targetCard: decision.key });
  assert.equal(opinionAdd.ok, true, JSON.stringify(opinionAdd));
  const opinionList = await call('ledger_opinions', { op: 'list', status: 'open' });
  assert.equal(opinionList.ok, true, JSON.stringify(opinionList));
  assert.ok((opinionList.items || opinionList.opinions || []).some(o => String(o.text || '').includes('Pi card opinion note')));
  const readDecision = await call('ledger_read', { target: 'decisions', entry: decision.key });
  assert.ok(readDecision?.mapDecorations?.openOpinions?.length >= 1, `读单卡应附带地图开放意见注记: ${JSON.stringify(readDecision)}`);
  const mapOverview = await call('ledger_map', { op: 'overview' });
  assert.equal(mapOverview.ok, true, JSON.stringify(mapOverview));
  const mapQuery = await call('ledger_map', { op: 'query', query: 'Pi' });
  assert.equal(mapQuery.ok, true, JSON.stringify(mapQuery));
  const opinionId = opinionAdd.opinion?.id || opinionAdd.item?.id || opinionAdd.id;
  assert.equal((await call('ledger_opinions', { op: 'resolve', id: opinionId, userReply: 'confirmed in test' })).ok, true);
  const unifiedSearch = await call('ledger_search', { query: 'CrossPlatformSample', unified: true, evidence: true, external: false });
  assert.equal(unifiedSearch.ok, true, JSON.stringify(unifiedSearch));
  const lesson = await call('ledger_lessons', { op: 'add', type: '经验', title: 'Pi', source: 'test:1' });
  assert.equal(lesson.id, 'E1');
  assert.equal((await call('ledger_lessons', { op: 'retire', id: lesson.id, reason: 'obsolete' })).ok, true);
  assert.equal((await call('ledger_lessons')).count, 0);
  assert.equal((await call('ledger_lessons', { includeRetired: true })).count, 1);
  assert.equal((await call('ledger_search', { query: 'CrossPlatformSample', limit: 1 })).items.length, 1);
  assert.match((await call('ledger_read')).content, /CrossPlatformSample/);
  assert.equal((await call('ledger_lock')).projectRoot, core.resolveRealSafe(project));
  assert.equal((await call('ledger_principles_access')).active, false);
  assert.equal((await call('ledger_propose_principle', { title: 'Proposal', content: 'Not applied' })).ok, true);
  assert.equal((await call('ledger_goals', { op: 'write', title: 'Goal' })).ok, true);
  assert.ok((await call('ledger_index', { kind: 'goals' })).items.length);
  assert.equal((await call('ledger_extension', { op: 'list' })).ok, true);
  assert.equal((await call('ledger_handoff', { title: 'Test', summary: 'Next phase' })).ok, true);
  assert.equal((await call('ledger_note', { title: 'Probe', symptom: 'A', rootCause: 'B', conclusion: 'C' })).ok, true);
  assert.equal((await call('ledger_conform')).ok, true);
  assert.equal((await call('ledger_migrate', { op: 'v5' })).ok, true);
  const recall = await call('ledger_recall', { mode: 'events', seqs: [1, 2] });
  assert.equal(recall.events[0].content, 'visible response');
  assert.doesNotMatch(JSON.stringify(recall), /private/);
  assert.equal((await call('ledger_checkpoint')).choice, '记录并压缩');
  assert.equal((await call('ledger_checkpoint', {}, { ...ctx, hasUI: false })).choice, null);
  assert.equal(requests.length, 0);

  await emit('session_start');
  assert.equal(core.getSessionContext(sid).transcriptPath, transcript);
  const first = await emit('before_agent_start', { messageType: 'user', prompt: '核实 PiSignalXYZ' });
  assert.equal(first.message.display, false);
  assert.match(first.message.content, /开局注入/);
  assert.match(first.message.content, /CrossPlatformSample/);
  assert.match(first.message.content, /尾置回查/);
  assert.match(first.message.content, /V5 动态记忆唤醒/);
  const next = await emit('before_agent_start', { messageType: 'custom', message: { content: '不是用户' } });
  assert.doesNotMatch(next?.message.content || '', /开局注入/);
  const logs = await call('ledger_log', { view: 'users' });
  assert.match(JSON.stringify(logs), /PiSignalXYZ/);
  assert.doesNotMatch(JSON.stringify(logs), /不是用户/);
  const guarded = { toolName: 'write', input: { path: path.join(memBase, 'PRINCIPLES.md'), content: 'test' } };
  assert.equal((await emit('tool_call', guarded))?.block, true);
  assert.equal((await emit('tool_call', { toolName: 'read', input: guarded.input })), undefined);
  assert.equal((await call('ledger_write', { target: 'principles', content: 'test' })).unauthorized, true);
  const modified = { toolName: 'edit', input: { path: 'main.ts' } };
  await emit('tool_result', { ...modified, isError: true, content: [{ type: 'text', text: 'ProbeFailure' }] });
  assert.equal(core.loadSessionState(sid).turnOwed, false);
  assert.match(JSON.stringify(core.loadCapsule(sid).errors), /ProbeFailure/);
  await emit('tool_result', { ...modified, isError: false });
  assert.ok(core.loadSessionState(sid).touchedFilesThisTurn.includes('main.ts'));
  assert.match(JSON.stringify(await call('ledger_log', { view: 'files' })), /main\.ts/);
  await call('ledger_write', { content: 'preview', preview: true, hotState: { cursor: 'invalid' } });
  assert.equal(core.readV5HotSessions(memBase)[0].cursor, 'Pi cursor');
  await call('ledger_log_write', { summary: 'Not an active ledger update' });
  assert.equal((await call('ledger_write', { content: 'stale', ifMatch: 'bad-etag' })).ok, false);
  assert.equal(core.loadSessionState(sid).turnOwed, true);
  assert.equal((await call('ledger_compact')).ok, false);
  const turn = { message: { role: 'assistant', usage: { output: 25 } }, outcome: 'completed' };
  await emit('turn_end', turn);
  await emit('turn_end', { ...turn, outcome: 'error' });
  assert.equal(core.readV5WorkMeter(memBase).cumOutputTokens, 25);
  const settle = { outcome: 'completed', context: { canContinue: false }, entries: [{ type: 'custom', customType: 'other' }] };
  await emit('agent_end');
  assert.equal(await emit('agent_before_settle', { ...settle, outcome: 'aborted' }), undefined);
  const recover = await emit('agent_before_settle', settle);
  assert.equal(recover?.continue, true);
  assert.equal(recover.entries.length, 2);
  assert.equal(await emit('agent_before_settle', settle), undefined);
  const before = { signal: new AbortController().signal, preparation: { tokensBefore: 1000 }, reason: 'manual' };
  const cycles = () => core.loadCycleState(sid).cycleCount || 0;
  const baseline = cycles();
  assert.equal((await emit('session_before_compact', before))?.cancel, true);
  assert.equal(await emit('session_before_compact', { ...before, reason: 'overflow' }), undefined);
  assert.equal(cycles(), baseline);
  await call('ledger_write', { target: 'ledger', content: 'RecentWork' });
  assert.equal(core.loadSessionState(sid).turnOwed, true, 'triage still required');
  await call('ledger_log_write', { summary: 'Recorded' });
  await call('ledger_triage', { keep: ['Retained context'] });
  assert.equal(core.loadSessionState(sid).turnOwed, false);
  assert.equal((await call('ledger_compact', { note: 'keep' })).requested, true);
  assert.deepEqual(requests, [{ customInstructions: 'keep' }]);
  assert.equal(await emit('session_before_compact', before), undefined);
  assert.equal(cycles(), baseline);
  const compactionEntry = { type: 'compaction', tokensBefore: 1000, summary: 'compressed' };
  fs.appendFileSync(transcript, JSON.stringify(compactionEntry) + '\n');
  await emit('session_compact', { compactionEntry, reason: 'overflow', willRetry: true });
  assert.equal(cycles(), baseline + 1);
  assert.equal(sent.length, 1);
  const [[post, options]] = sent;
  assert.equal(options.triggerTurn, false);
  assert.match(post.content, /压缩后高保真重注/);
  assert.equal((await emit('context', { messages: [] })).messages.at(-1).content, post.content);
  assert.equal(await emit('context', { messages: [{ ...post, role: 'custom' }] }), undefined);
  assert.equal(await emit('context', { messages: [] }), undefined);
  await emit('before_agent_start', { messageType: 'user', prompt: 'continue' });
  assert.equal(cycles(), baseline + 1);

  core.savePlatformSettings('pi', { piBlockPrinciplesToolCall: false, piSyncSessionOnStart: false, piRegisterSlashLedger: false });
  assert.equal(await emit('tool_call', guarded), undefined);
  const noSync = await load();
  assert.equal(noSync.commands.has('ledger'), false);
  await noSync.emit('session_start');
  assert.doesNotMatch((await noSync.emit('before_agent_start', { messageType: 'user', prompt: 'hello' }))?.message.content || '', /开局注入/);
  fs.writeFileSync(path.join(agentDir, 'ledger-memory.json'), JSON.stringify({ enabled: false }));
  assert.equal((await call('ledger_status')).disabled, true);
  assert.equal(await emit('before_agent_start', { messageType: 'user', prompt: '核实' }), undefined);
  await emit('turn_end', turn);
  assert.equal(core.readV5WorkMeter(memBase).cumOutputTokens, 25);
  await emit('session_shutdown');
  assert.deepEqual([...executed].sort(), [...MODEL_TOOL_NAMES].sort());
  console.log(`Pi parity PASS: ${tools.size} native tools, lifecycle + V5 + gates (${modules ? 'Pi SDK loader + validation' : 'isolated extension harness'})`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
