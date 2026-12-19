import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-inject-"));
process.env.LEDGER_MEMORY_HOME = path.join(root, "isolated");
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";
const core = await import("../packages/core/src/index.js");
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(name, platform = "antigravity", options = {}) {
  const cwd = path.join(root, name);
  const { manifest } = core.initProjectLedger(cwd, options);
  const conversationId = core.normalizeSessionKey(name, platform);
  const input = { cwd, platform, conversationId };
  const dir = path.join(cwd, manifest.memoryRoot || "");
  const card = (key, attrs) => {
    const kind = /^g/.test(key) ? "goals" : /^[LE]/.test(key) ? "lessons" : "decisions";
    const data = core.applyV5HeaderToText(`## ${key} · ${attrs.summary}\n`, {status:"active", ...attrs});
    fs.writeFileSync(path.join(dir, kind, `${key}.md`), data);
  };
  const start = () => core.buildSessionStartInjection(input);
  const pre = (userMessage = "", opts = {}) => core.buildPreInvocationInjection({ ...input, userMessage, ...opts });
  return { cwd, dir, conversationId, input, card, start, pre };
}

test("开局和跨会话同步：地图、目标、热现场分场隔离；空转零注入", () => {
  const {cwd, dir, card, conversationId, start, pre} = fixture("overview");
  card("g1", {status:"in_progress", summary:"本场里程碑"});
  card("D1", {summary:"活动决策"});
  card("D2", {status:"deprecated", summary:"退场决策"});
  fs.writeFileSync(path.join(dir, "decisions", "D9.md"), core.stampFingerprint("## D9 · 异项目内容\n", {
    project:"1122334455667788", kind:"decisions", key:"D9", brand:"v4",
  }));
  core.saveV5HotState(cwd, "other", {cursor:"可交接", tempRules:["他场约束"]});
  core.saveV5HotState(cwd, conversationId, {cursor:"当前游标甲", tempRules:["仅本场生效"]});
  const text = start();
  for (const s of ["记忆地图 2.0", "活动决策", "目标树摘要", "此刻状态锚点", "当前游标甲", "仅本场生效", "可交接"]) assert.ok(text.includes(s), s);
  assert.doesNotMatch(text, /退场决策|他场约束|异项目内容/);
  assert.equal(pre("D9"), null);
  assert.equal(pre(), null);
  core.saveV5HotState(cwd, conversationId, {cursor:"当前游标乙"});
  assert.match(pre(), /当前游标乙/);
  assert.equal(pre(), null);
  core.writeActiveLedger(cwd, {mode:"append", content:"- 异场最新进度", conversationId:"other"});
  assert.match(pre(), /异场最新进度[\s\S]*记忆地图 2.0/);
  assert.equal(pre(), null);
});

test("动态召回：上限、重放、重定向、退役过滤，压缩后重置", () => {
  const { card, start, pre } = fixture("recall");
  for (const key of ["D1", "D2", "D3", "D4", "L1", "L2", "L3"]) card(key, {summary:`条目${key}`});
  card("D5", {status:"deprecated", summary:"不再适用"});
  card("D6", {status:"superseded", replacedBy:"D7", summary:"旧结论", triggers:["旧触发语"]});
  card("D7", {summary:"现行结论"});
  start();
  assert.equal(pre("嗯"), null);
  const signal = "D1 D2 D3 D4 L1 L2 L3 D5";
  const hit = pre(signal);
  assert.match(hit, /动态记忆唤醒/);
  assert.equal(hit.match(/\[D\d+ ·/g)?.length, 3);
  assert.equal(hit.match(/\[L\d+ ·/g)?.length, 2);
  assert.doesNotMatch(hit, /不再适用/);
  assert.equal(pre(signal), null);
  const redirect = pre("旧触发语 D6");
  assert.match(redirect, /现行结论/);
  assert.doesNotMatch(redirect, /旧结论/);
  assert.equal(pre("D7"), null);
  assert.match(pre("D7", {forcePostCompact:true}), /动态记忆唤醒/);
  assert.equal(pre("D7"), null);
});

test("文件和报错可唤醒；提醒去重不清 Stop 真实欠账", () => {
  const {card, start, pre, conversationId} = fixture("signals");
  card("E1", {files:["src/module.js"], summary:"文件命中"});
  card("L2", {triggers:["noHandlerException"], status:"failed", summary:"错误命中"});
  start();
  core.markFileModified(conversationId, "src/module.js");
  core.recordCapsuleMatter(conversationId, {errorText:"noHandlerException"});
  const hit = pre();
  assert.match(hit, /文件命中/);
  assert.match(hit, /错误命中/);
  assert.ok(core.loadSessionState(conversationId).turnOwed);
  assert.equal(pre(), null);
  core.markLedgerProgress(conversationId, {kind:"log"});
  assert.equal(core.loadSessionState(conversationId).needsLedgerWrite, true);
  assert.equal(core.loadSessionState(conversationId).ledgerWrittenAt, 0);
  assert.ok(core.loadCycleState(conversationId).flushedAt > 0);
  core.markLedgerProgress(conversationId, {kind:"triage"});
  assert.ok(core.evaluateCompactionGate(conversationId, {}).allowed);
  assert.equal(core.loadSessionState(conversationId).turnOwed, true);
  core.markFileModified(conversationId, "updated.js");
  assert.equal(core.evaluateCompactionGate(conversationId, {}).missing.length, 2);
  core.markLedgerProgress(conversationId);
  assert.equal(core.loadSessionState(conversationId).turnOwed, true);
  core.markLedgerProgress(conversationId, {kind:"triage"});
  assert.equal(core.loadSessionState(conversationId).turnOwed, false);
  core.markFileModified(conversationId, "other.js");
  core.markLedgerProgress(conversationId, {kind:"triage"});
  assert.equal(core.loadSessionState(conversationId).turnOwed, true);
  core.markLedgerProgress(conversationId);
  assert.equal(core.loadSessionState(conversationId).turnOwed, false);
});

test("日志 tag 保留平台和短会话号，同名跨平台按需隔离", () => {
  const {cwd} = fixture("log-test");
  for (const platform of ["codex", "pi"]) {
    const r = core.appendActivityLog(cwd, "L2", {op:"read", platform, conversationId:"session-123", file:"foo.js"});
    assert.ok(r.entry.line.includes(`(read:${platform}:session-)`));
  }
  assert.equal(core.queryActivityLogs(cwd, {level:"L2", conversationId:"session-123"}).count, 2);
  assert.deepEqual(core.queryActivityLogs(cwd, {level:"L2", conversationId:"codex:session-123"}).items.map(x=>x.platform), ["codex"]);
});

test("真实 AGY 顶层净产出累加，不记缓存、字符串、回放及 Pi/Codex 原生事件", () => {
  const {dir, start, pre} = fixture("meter");
  const transcriptPath = path.join(root, "meter.jsonl");
  const emit = obj => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + "\n");
  const count = () => core.readV5WorkMeter(dir).cumOutputTokens;
  start();
  emit({content:"no usage", output_tokens:"2000", cache_read_tokens:4500});
  pre("", {transcriptPath});
  assert.equal(count(), 0);
  emit({output_tokens:10});
  pre("", {transcriptPath});
  pre("", {transcriptPath});
  assert.equal(count(), 10);
  emit({output_tokens:7, input_tokens:200});
  pre("", {transcriptPath});
  assert.equal(count(), 17);
  for (const platform of ["codex", "pi"]) {
    const native = fixture(platform, platform);
    native.start(); native.pre("", {transcriptPath});
    assert.equal(core.readV5WorkMeter(native.dir).cumOutputTokens, 0);
  }
});

test("压前不推进周期；无轨迹原生压后也能恢复，胶囊不互相覆盖，不伪造 seq", () => {
  const {cwd, card, start, pre, input, conversationId} = fixture("native", "codex");
  card("g1", {summary:"恢复目标"});
  core.saveV5HotState(cwd, conversationId, {cursor:"恢复游标"});
  core.executeTriage(cwd, {keep:["保留约束"], conversationId});
  core.recordCapsuleMatter(conversationId, {userQuote:"压前需求"});
  start();
  const alias = path.join(root, 'native-alias');
  fs.symlinkSync(cwd,alias,process.platform === 'win32' ? 'junction' : 'dir');
  const before = core.runHighFidelityCompaction({...input, projectRoot:alias, source:"codex:pre-compact", tokensBefore:125000});
  assert.equal(before.cycle.cycleCount, 0);
  assert.ok(before.capsuleArtifact.ok);
  assert.equal(core.loadCycleState(conversationId).preProject, core.resolveRealSafe(cwd));
  const outMeta = {};
  const text = pre("", {forcePostCompact:true, outMeta});
  assert.ok(outMeta.justCompacted);
  assert.ok(text.length <= 6000);
  for (const s of ["恢复游标", "保留约束", "压前需求", "记忆地图 2.0", "目标树摘要", "压前胶囊"]) assert.ok(text.includes(s), s);
  assert.equal(core.getShadowedSegments(conversationId).length, 0);
  assert.equal(core.loadCycleState(conversationId).cycleCount, 1);
  assert.equal(fs.readdirSync(path.dirname(before.capsuleArtifact.absPath)).filter(s => s.endsWith(".md")).length, 2);
  assert.equal(pre("", {outMeta}), null);
  assert.equal(outMeta.justCompacted, false);
  assert.equal(core.resolveTranscriptPath(conversationId), null);
});

test("自动压缩仅触发一次，支持连续真实 CHECKPOINT；长文不挤掉恢复入口", () => {
  const {cwd, conversationId, card, start, pre} = fixture("pressure");
  const transcriptPath = path.join(root, "checkpoint.jsonl");
  const emit = obj => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + "\n");
  card("D1", {summary:"高优决策"});
  core.writeActiveLedger(cwd, {mode:"append", content:"\n## 当前工作\n" + "长文".repeat(9000)});
  core.saveV5HotState(cwd, conversationId, {cursor:"压后定位"});
  start();
  emit({step_index:1, input_tokens:150000});
  pre("", {transcriptPath});
  emit({step_index:2, type:"CHECKPOINT", content:"# Browser Session Checkpoint"});
  assert.equal(pre("", {transcriptPath}), null);
  emit({step_index:3, type:"CHECKPOINT"});
  const text = pre("", {transcriptPath});
  assert.ok(text.length <= 14000);
  assert.match(text, /压后定位/);
  assert.match(text, /记忆地图 2.0/);
  emit({step_index:4, input_tokens:10000});
  assert.equal(pre("", {transcriptPath}), null);
  emit({step_index:5, type:"CHECKPOINT"});
  assert.match(pre("", {transcriptPath}), /压缩后高保真重注/);
  assert.deepEqual(core.getShadowedSegments(conversationId).map(s => s.end), [3,5]);
  const small = core.assemblePostCompactionContext({projectRoot:cwd, conversationId, budgetChars:2500,
    activeContent:"长文".repeat(9000), extraZoneASection:"提示".repeat(5000), shadowedText:"指针".repeat(2000),
    settings:core.resolveEffectiveSettings(core.readManifest(cwd), null, "antigravity")});
  assert.ok(small.text.length <= 2500);
  assert.match(small.text, /此刻状态锚点/);
  assert.match(small.text, /记忆地图 2.0/);
});

test("能力清单幂等；老项目不改清单或指纹，扁平项目不生成 STATE", () => {
  const cap = core.writeCapabilityManifest();
  assert.deepEqual(cap.manifest.supportedProtocols, [2,3,4,5]);
  assert.equal(core.writeCapabilityManifest().updated, false);
  for (const opts of [{layout:"flat"}, {protocol:"v3"}]) {
    const x = fixture(opts.layout || opts.protocol, "pi", opts);
    const files = [path.join(x.cwd, ".dsh-ledger.json"), path.join(x.dir, "LEDGER.md")];
    const snapshot = () => files.map(p => fs.readFileSync(p, "utf8"));
    const before = snapshot();
    const text = x.start();
    if (opts.layout) assert.match(text, /V2 扁平布局/);
    assert.equal(core.renderUnenabledCapabilitiesAndUpgrade(x.cwd, {...core.readManifest(x.cwd), protocolDeclined:true}), "");
    x.pre("未知"); x.pre("", {forcePostCompact:true});
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(path.join(x.cwd, ".ledger-memory.json")), false);
    assert.equal(fs.existsSync(path.join(x.cwd, "STATE.md")), false);
  }
});

test("非默认警戒线：按真实配置显示 70%，只预固化一次，不推进周期", () => {
  const {input, start, pre, conversationId} = fixture("warning");
  const transcriptPath = path.join(root, "warning.jsonl");
  core.savePlatformSettings(input.platform, {compactionLimitTokens:200000, highFidelityCompactRatio:0.7, pressureTiers:[0.3,0.5,0.7]});
  fs.writeFileSync(transcriptPath, JSON.stringify({step_index:1, input_tokens:155000}));
  start();
  assert.match(pre("", {transcriptPath}), /≥ 70%/);
  assert.equal(pre("", {transcriptPath}), null);
  const cycle = core.loadCycleState(conversationId);
  assert.equal(cycle.cycleCount, 0);
  assert.match(fs.readFileSync(path.join(input.cwd, cycle.preCapsule), "utf8"), /70% 警戒线预固化/);
});
