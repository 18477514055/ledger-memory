// node tests/codex-parity.test.mjs [--live-cli]。临时配置，不读写真实 Codex/台账数据家。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-codex-'));
const cwd = path.join(base, 'project');
const codex = path.join(base, 'codex home');
const home = path.join(base, 'memory home');
const adapter = path.resolve(import.meta.dirname, '../adapters/codex');
for (const d of [cwd, codex, home]) fs.mkdirSync(d);
Object.assign(process.env, { CODEX_HOME: codex, LEDGER_MEMORY_HOME: home, LEDGER_MEMORY_ISOLATE_LEGACY: '1',
  LEDGER_NO_AUTO_DAEMON: '1', LEDGER_NO_DAEMON_BRIDGE: '1' });
const c = await import('../packages/core/src/index.js');
const d = await import('../packages/daemon/src/index.js');
const { runCodexHook, normalizeCodexInput } = await import('../adapters/codex/hook-dispatch.mjs');
const script = path.join(adapter, 'hook-dispatch.mjs');
const config = path.join(codex, 'config.toml');
const hooks = path.join(codex, 'hooks.json');
const read = p => fs.readFileSync(p, 'utf8');
const id = 'codex:demo';
const event = { session_id: 'demo', turn_id: 'turn-1', cwd, transcript_path: path.join(cwd, 'trace.jsonl') };
const events = ['SessionStart','SubagentStart','UserPromptSubmit','PreToolUse','PostToolUse','PostModelRequest','PreCompact','PostCompact','Stop','SubagentStop'];
function cli(file, args = [], input = '', expected = 0) {
  const result = spawnSync(process.execPath, [file, ...args], { cwd, input, encoding:'utf8', timeout:15000 });
  assert.equal(result.status, expected, `${file} ${args}: ${result.error || ''} ${result.stderr} ${result.stdout}`);
  if (expected === 0) assert.equal(result.stderr, '');
  return result;
}
function fire(ev, data = {}, expected = 0) {
  const raw = cli(script, ['--event='+ev], JSON.stringify({ ...event, hook_event_name:ev, ...data }), expected);
  if (expected) { assert.equal(raw.stdout, ''); return raw.stderr; }
  const result = raw.stdout ? JSON.parse(raw.stdout) : null;
  if (result?.hookSpecificOutput) {
    assert.equal(result.hookSpecificOutput.hookEventName, ev);
    return result.hookSpecificOutput.additionalContext;
  }
  return result;
}

async function liveCli() {
  // 只枚举命令与信任状态，不启动模型、不批准钩子，不启动 MCP 服务。
  const win = process.platform === 'win32';
  const proc = spawn(win ? 'cmd.exe' : 'codex', [...(win ? ['/d','/c','codex.cmd'] : []), 'app-server','--stdio'], { cwd });
  const send = (id,method,params) => proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  let stderr = '', reply;
  proc.stderr.on('data', x => stderr += x);
  const done = new Promise((resolve,reject) => { proc.once('close',resolve); proc.once('error',reject); });
  const timer = setTimeout(() => proc.stdin.end(), 15000);
  try {
    send(1,'initialize',{clientInfo:{name:'ledger_test',title:'ledger_test',version:'1'},capabilities:{experimentalApi:true}});
    for await (const line of createInterface({input:proc.stdout})) {
      const r = JSON.parse(line);
      if (r.id === 1) { send(undefined,'initialized',{}); send(2,'hooks/list',{cwds:[cwd]}); }
      if (r.id === 2) { reply = r; proc.stdin.end(); }
    }
    assert.equal(await done, 0, stderr);
    if (stderr) process.stderr.write(stderr);
    const found = reply?.result?.data?.[0]?.hooks?.filter(h=>h.command?.includes('/adapters/codex/'));
    assert.equal(found?.length, events.length, JSON.stringify(reply));
    assert.deepEqual(found.map(h=>h.eventName).sort(),events.map(e=>e[0].toLowerCase()+e.slice(1)).sort());
    assert.ok(found.every(h=>h.handlerType==='command' && h.enabled && h.trustStatus==='untrusted'));
    console.log(`Codex hooks/list: ${found.length} enabled, untrusted`);
  } finally { clearTimeout(timer); if (proc.exitCode == null) proc.stdin.end(); }
}

let daemon;
try {
  const original = '# [mcp_servers.ledger_memory]\n[features]\nhooks = true\n';
  const userHook = {type:'command',command:'node "other/hook-dispatch.mjs"'};
  const old = {command:'node "C:/old/runtime/codex/hook-dispatch.mjs" --event=Stop'};
  const existing = JSON.stringify({hooks:{Stop:[old,{hooks:[userHook,old]}]}});
  const install = path.join(adapter,'install-codex.mjs');
  fs.writeFileSync(config,original); fs.writeFileSync(hooks,'{broken');
  cli(install, [], '', 1);
  assert.equal(read(config),original); assert.equal(read(hooks),'{broken');
  fs.writeFileSync(hooks,existing);
  const receipt = JSON.parse(cli(install).stdout);
  const first = [read(config),read(hooks)];
  assert.ok(first[0].startsWith(original)); assert.match(first[0], /LEDGER_PLATFORM = "codex"/);
  assert.ok(fs.existsSync(receipt.skillPath));
  cli(install);
  assert.deepEqual([read(config),read(hooks)],first);
  const doc = JSON.parse(first[1]).hooks;
  assert.deepEqual(doc.Stop[0], {hooks:[userHook]});
  for (const ev of events) {
    const rows = doc[ev].flatMap(g=>g.hooks).filter(h=>h.command.includes('/adapters/codex/'));
    assert.equal(rows.length,1); assert.equal(rows[0].type,'command');
    assert.equal(rows[0].onFailure,ev==='PreToolUse'?'block':undefined);
  }
  if (process.argv.includes('--live-cli')) await liveCli();
  assert.equal(d.rollbackPluginConfig('codex',receipt.backupId).ok,true);
  assert.deepEqual([read(config),read(hooks)],[original,existing]);

  // 模拟发布脚本的文件布局，不碰打包目录。
  const pkg = path.join(base,'pkg');
  for (const name of ['bin','dist']) fs.mkdirSync(path.join(pkg,name), { recursive:true });
  for (const name of ['SKILL.md','package.json']) fs.copyFileSync(path.join(adapter,name),path.join(pkg,name));
  const standalone = path.join(pkg,'bin/install-codex.mjs');
  fs.copyFileSync(path.join(adapter,'standalone-installer.mjs'),standalone);
  for (const name of ['hook-dispatch.mjs','mcp-bridge.mjs']) fs.writeFileSync(path.join(pkg,'dist',name),'// fixture');
  cli(standalone); const stable = [read(config),read(hooks)]; cli(standalone);
  assert.deepEqual([read(config),read(hooks)],stable); assert.match(stable[1], /runtime\/codex\/hook-dispatch/);
  assert.equal(read(path.join(home,'runtime/codex/hook-dispatch.mjs')),'// fixture');
  cli(install); assert.deepEqual([read(config),read(hooks)],first);

  c.initProjectLedger(cwd, { initialActiveContent:'# Codex Fixture\n\n## Working\n- [ ] codex-parity-123' });
  const tool = (name,args) => c.runV5Tool('ledger_'+name,args,{projectRoot:cwd,sessionId:'demo',platform:'codex'});
  assert.ok(tool('migrate',{op:'v5'}).ok); assert.equal(c.readManifest(cwd).protocolVersion,5);
  assert.ok(tool('write',{target:'decisions',content:'## D42 · Codex\n\nDetails',v5:{status:'active',summary:'dynamic-codex-sentinel',triggers:['codexProbeSignal']}}).ok);
  assert.match(fire('SessionStart',{source:'startup'}),/codex-parity-123/);
  const prompt='codexProbeSignal D42';
  assert.equal(normalizeCodexInput('UserPromptSubmit',{...event,prompt}).userMessage,prompt);
  assert.match(fire('UserPromptSubmit',{prompt}),/dynamic-codex-sentinel/);
  assert.equal(c.loadCapsule(id).userQuotes[0].text,prompt);
  assert.equal(c.loadCapsule(id).transcriptPath,event.transcript_path);
  const patch = { tool_name:'apply_patch',tool_input:{command:'*** Begin Patch\n*** Update File: a.txt\n*** Add File: b.txt\n*** End Patch'} };
  assert.match(fire('PreToolUse',{...patch,tool_input:{command:patch.tool_input.command.replace('b.txt','PRINCIPLES.md')}},2),/PRINCIPLES/i);
  assert.equal(fire('PreToolUse',{tool_name:'Bash',tool_input:{command:'cat PRINCIPLES.md'}}),null);
  fire('PostToolUse',{...patch,tool_response:{ok:false,error:'fixture-failed'}});
  assert.equal(c.loadSessionState(id).turnOwed,false);
  assert.match(c.loadCapsule(id).errors.at(-1).text,/fixture-failed/);
  fire('PostToolUse',{...patch,tool_response:'Success'});
  assert.deepEqual(c.loadSessionState(id).touchedFilesThisTurn,['a.txt','b.txt']);
  assert.equal(c.loadCapsule(id).userQuotes.length,1);
  const mcp = {tool_name:'mcp__ledger_memory__ledger_write',tool_input:{target:'active'}};
  fire('PostToolUse',{...mcp,tool_response:{isError:true}});
  fire('PostToolUse',{...mcp,tool_response:{structuredContent:{preview:true}}});
  assert.equal(c.loadSessionState(id).turnOwed,true);
  assert.equal(fire('Stop',{stop_hook_active:false}).decision,'block');
  assert.equal(fire('Stop',{stop_hook_active:true}),null);
  assert.equal(fire('Stop',{stop_hook_active:false}),null);
  assert.equal(fire('PreCompact',{trigger:'manual'}).continue,false);
  fire('PostToolUse',{tool_name:'mcp__ledger_memory__ledger_log_write',tool_input:{},tool_response:{ok:true}});
  assert.equal(c.loadSessionState(id).turnOwed,true,'L1 alone cannot clear maintenance');
  fire('PostToolUse',{...mcp,tool_response:{isError:false}});
  assert.equal(c.loadSessionState(id).turnOwed,true,'triage still outstanding');
  fire('PostToolUse',{tool_name:'mcp__ledger_memory__ledger_triage',tool_input:{},tool_response:{ok:true}});
  assert.equal(c.loadSessionState(id).turnOwed,false);
  assert.equal(fire('PreCompact',{trigger:'manual'}),null);
  assert.equal(fire('PostCompact',{trigger:'manual'}),null);
  assert.match(fire('SessionStart',{source:'compact'}),/压缩后高保真重注/);
  assert.doesNotMatch(fire('UserPromptSubmit',{turn_id:'turn-2',prompt:'next'}) || '',/压缩后高保真重注/);
  fire('PostCompact',{trigger:'auto'});
  assert.match(fire('UserPromptSubmit',{turn_id:'turn-3',prompt:'recover'}),/压缩后高保真重注/);
  const agent = {agent_id:'child',agent_type:'worker'};
  assert.match(fire('SubagentStart',agent),/codex-parity-123/);
  fire('PostToolUse',{...agent,...patch});
  assert.equal(fire('SubagentStop',{...agent,agent_transcript_path:null,stop_hook_active:false}).decision,'block');
  assert.equal(c.loadSessionState(id).turnOwed,false);
  const usage = {kind:'sampling',status:'completed',token_usage:{output_tokens:32,cached_input_tokens:777}};
  const {memBase} = c.v5Context(cwd);
  const meter = () => c.readV5WorkMeter(memBase).cumOutputTokens;
  const before = meter();
  fire('PostModelRequest',{...usage,status:'failed'}); fire('PostModelRequest',{...usage,kind:'foreground_compaction'});
  assert.equal(meter(),before); assert.equal(fire('PostModelRequest',usage),null); assert.equal(meter(),before+32);
  d.setPlatformEnabledState('codex',false);
  assert.equal(fire('SessionStart',{source:'resume'}),null);
  d.setPlatformEnabledState('codex',true);
  daemon=await d.startDaemon({preferredPort:41400,idleExitMinutes:0});
  process.env.LEDGER_NO_DAEMON_BRIDGE='0';
  let requests = 0;
  daemon.server.on('request', req => { if (req.url === '/api/hooks/dispatch') requests++; });
  const online=await runCodexHook('SessionStart',{...event,session_id:'bridge'});
  assert.equal(requests,1,'expected live daemon dispatch, not fallback');
  assert.equal(online.hookProtocol,5); assert.match(online.injectText,/codex-parity-123/);

  // 25 工具 MCP Stdio 实测：校验工具总数 + 真调 ledger_map / ledger_opinions / workItem
  const bridgeScript = path.resolve(import.meta.dirname, '../packages/daemon/bin/ledger-stdio-bridge.mjs');
  const mcpMsgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex-parity', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ledger_write', arguments: { projectRoot: cwd, sessionId: 'demo', platform: 'codex', target: 'active', workItem: { id: 'codex-wi-1', goal: 'Codex 25 tools parity', progress: 'Testing workItem', gap: 'None', next: 'Verify map', evidence: 'codex-parity.test.mjs', status: 'active' } } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ledger_map', arguments: { projectRoot: cwd, sessionId: 'demo', platform: 'codex', op: 'overview' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ledger_opinions', arguments: { projectRoot: cwd, sessionId: 'demo', platform: 'codex', op: 'add', text: 'Codex parity opinion', targetCard: 'D42' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'ledger_opinions', arguments: { projectRoot: cwd, sessionId: 'demo', platform: 'codex', op: 'list', status: 'open' } } },
  ];
  const mcpRun = spawnSync(process.execPath, [bridgeScript], {
    cwd,
    input: mcpMsgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, LEDGER_NO_AUTO_DAEMON: '1', LEDGER_PLATFORM: 'codex' },
  });
  assert.equal(mcpRun.status, 0, mcpRun.stderr);
  const byId = new Map(
    (mcpRun.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.id != null).map((r) => [r.id, r])
  );
  const toolNames = (byId.get(2)?.result?.tools || []).map((t) => t.name);
  assert.equal(toolNames.length, 25, `Codex MCP 应暴露 25 个标准模型工具，实际 ${toolNames.length}`);
  assert.ok(toolNames.includes('ledger_map') && toolNames.includes('ledger_opinions'));
  assert.ok(!toolNames.includes('app_principles_decide'));
  const wiRes = byId.get(3)?.result?.structuredContent;
  assert.equal(wiRes?.ok, true, JSON.stringify(wiRes));
  const mapRes = byId.get(4)?.result?.structuredContent;
  assert.equal(mapRes?.ok, true, JSON.stringify(mapRes));
  const opAddRes = byId.get(5)?.result?.structuredContent;
  assert.equal(opAddRes?.ok, true, JSON.stringify(opAddRes));
  const opListRes = byId.get(6)?.result?.structuredContent;
  assert.equal(opListRes?.ok, true, JSON.stringify(opListRes));
  assert.ok((opListRes?.items || opListRes?.opinions || []).some((o) => String(o.text || '').includes('Codex parity opinion')));

  console.log('PASS Codex installers, rollback, ten events, 25 MCP tools (map/opinions/workItem), V5 recall + outputTokens, compact, stop, daemon');
} finally {
  if (daemon) await daemon.stop();
  fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
}
