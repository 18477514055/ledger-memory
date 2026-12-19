import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-cards-parity-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.LEDGER_MEMORY_HOME = path.join(tmp, 'home');
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = '1';
process.env.LEDGER_NO_DAEMON_BRIDGE = '1';
const core = await import('../packages/core/src/index.js');
const { readFingerprint3, verifySeal } = await import('../packages/core/src/v5-io.js');

function project(name, protocol = 'v4') {
  const root = path.join(tmp, name);
  assert.equal(core.initProjectLedger(root, { protocol }).ok, true);
  return root;
}
function checkSeal(card, brand) {
  const fp = readFingerprint3(card.raw);
  assert.equal(fp.ok, true, fp.reason);
  assert.deepEqual(fp.sources, ['frontmatter', 'link', 'inline']);
  assert.equal(verifySeal(card.raw, fp).ok, true);
  assert.equal(core.extractFingerprint(card.raw).brand, brand);
  assert.equal(core.extractFingerprint(card.raw).sealMatches, true);
}

for (const protocol of ['v3', 'v4']) {
  test(`${protocol}: YAML、DSH 抬头、重复字段、看板预览和 CAS 无损往返`, () => {
    const root = project(`mixed-${protocol}`, protocol);
    const content = ['---', 'external: keep', 'status: unverified', '---', '## 经验 E7 · 机制',
      '- 标题: 手写记录', '- 出处: src/x.js:24', '- 相关文件: a.js', '- 相关文件: b.js',
      '- 扩展: 自定义值', '', '正文', '---', '> 普通引用'].join('\n');
    const create = core.writeCard(root, 'lessons', 'E7', { content, v5: {
      status: 'custom', customLabel: '待评审', confidence: 'inferred', triggers: ['热加载', 'abc,xyz'], files: ['a.js', 'b.js'],
    } });
    assert.ok(create.ok, create.error);
    const old = core.readCard(root, 'lessons', 'E7');
    checkSeal(old, protocol);
    const edit = core.getMemoryItemDetail(root, 'lessons', 'E7');
    assert.equal(edit.title, '手写记录');
    assert.equal(edit.fields['出处'], 'src/x.js:24');
    assert.equal(edit.fields['相关文件'], 'a.js\nb.js');
    assert.equal(edit.body, '正文\n---\n> 普通引用');
    assert.equal(edit.v5Status, 'custom');
    const request = { kind: 'lessons', key: 'E7', title: '改标题', fields: { 正解: '修正一处' }, ifMatch: edit.etag };
    const preview = core.saveOrPreviewMemoryItem(root, { ...request, preview: true });
    assert.ok(preview.ok, preview.error);
    assert.equal(fs.readFileSync(old.absPath, 'utf8'), old.raw);
    assert.equal(core.readBackup(core.resolveProjectPaths(root, core.readManifest(root)).memoryRoot, old.absPath, 'lessons'), null);
    const saved = core.saveOrPreviewMemoryItem(root, request);
    assert.ok(saved.ok, saved.error);
    assert.equal(saved.etag, preview.etag);
    assert.equal(fs.readFileSync(saved.backupPath, 'utf8'), old.raw);
    assert.equal(core.saveOrPreviewMemoryItem(root, request).conflict, true);
    const next = core.readCard(root, 'lessons', 'E7');
    checkSeal(next, protocol);
    assert.equal(next.title, '改标题');
    assert.equal(next.body, edit.body);
    assert.equal(next.fields['扩展'], '自定义值');
    assert.equal(next.v5.customLabel, '待评审');
    assert.deepEqual(next.v5.triggers, ['热加载', 'abc,xyz']);
    assert.equal(next.v5.confidence, 'inferred');
    assert.equal(next.raw.match(/V5抬头/g).length, 1);
    assert.equal(next.raw.match(/- 相关文件:/g).length, 2);
    assert.match(next.raw, /^---\nexternal: keep\nstatus: unverified\n/);
    const changed = core.saveOrPreviewMemoryItem(root, { kind: 'lessons', key: 'E7', ifMatch: next.etag, v5: { status: 'blocked' } });
    assert.equal(changed.v5Status, 'blocked');
    const final = core.readCard(root, 'lessons', 'E7');
    checkSeal(final, protocol);
    assert.equal(final.body, edit.body);
    assert.deepEqual(final.v5.files, ['a.js', 'b.js']);
    assert.equal(final.raw.match(/V5抬头/g).length, 1);
  });
}

test('纠偏、替代链、退役、历史检索与防止旧号复用', () => {
  const root = project('corrections');
  const old = core.writeCard(root, 'lessons', 'L1', { title: '测量', fields: { 根因: '读错', 正解: '错误结论' },
    v5: { status: 'active', triggers: ['仅旧词'] } });
  const raw = fs.readFileSync(old.absPath, 'utf8');
  const revised = core.writeCard(root, 'lessons', 'L1', { fields: { 正解: '修正结论' }, reason: '重新量过', createBackup: false });
  assert.ok(revised.ok, revised.error);
  assert.equal(fs.readFileSync(revised.backupPath, 'utf8'), raw);
  assert.equal(revised.v5.summary, '修正结论');
  assert.match(revised.v5.progress, /重新量过/);
  const replacement = { title: '第二版', fields: { 根因: '错用口径' }, v5: { supersedes: ['L1'] } };
  assert.ok(core.writeCard(root, 'lessons', 'L2', { ...replacement, preview: true }).ok);
  assert.equal(core.readCard(root, 'lessons', 'L1').etag, revised.etag);
  assert.equal(core.readCard(root, 'lessons', 'L2'), null);
  const second = core.writeCard(root, 'lessons', 'L2', replacement);
  assert.deepEqual(second.superseded, ['L1']);
  const historical = core.readCard(root, 'lessons', 'L1');
  checkSeal(historical, 'v4');
  assert.equal(historical.v5Status, 'superseded');
  assert.equal(historical.replacedBy, 'L2');
  assert.equal(core.writeCard(root, 'lessons', 'L3', { title: '现行', v5: { supersedes: ['L2'], summary: '最终结论' } }).ok, true);
  const hits = core.searchMemory(root, { query: '仅旧词', scopes: ['lessons'] });
  assert.deepEqual(hits.items.map(x => [x.key, x.redirectedFrom, x.snippet]), [['L3', 'L1', '最终结论']]);
  assert.equal(core.searchMemory(root, { query: '仅旧词', includeRetired: true }).items[0].key, 'L1');
  assert.deepEqual(core.listCoreMemoryItems(root, 'lessons').items.map(x => x.key), ['L3']);
  assert.equal(core.listCoreMemoryItems(root, 'lessons', 'superseded', { includeRetired: true }).total, 2);
  assert.ok(core.writeCard(root, 'lessons', 'L3', { v5: { status: 'deprecated' } }).ok);
  assert.equal(core.searchMemory(root, { query: '仅旧词' }).total, 0);
  assert.equal(core.listCards(root, 'lessons').length, 0);
  assert.equal(core.listCards(root, 'lessons', { includeRetired: true }).length, 3);
  assert.equal(core.nextCardKey(root, 'lessons'), 'L4');
  assert.equal(core.scanMemorySurface(root).filter(x => x.area === 'lessons').length, 0);
});

test('旧卡、11 态、告警、异项目与坏 seal 的过滤一致', () => {
  const root = project('status');
  const legacy = core.writeCard(root, 'decisions', 'D1', { title: '未迁移', body: '遗留正文' });
  assert.equal(legacy.v5Status, 'legacy');
  for (const [i, status] of core.V5_STATUS_LIST.entries()) {
    const card = core.writeCard(root, 'decisions', `D${i + 2}`, { title: `状态-${status}`, body: `针${i}号`, v5: { status, customLabel: '暂定' } });
    assert.equal(card.v5Status, status);
  }
  const dir = path.dirname(legacy.absPath);
  const foreign = core.stampFingerprint('## D40 · 异项目', { kind: 'decisions', project: 'aaaaaaaaaaaaaaaa', key: 'D40' });
  fs.writeFileSync(path.join(dir, 'D40.md'), foreign);
  const stale = core.writeCard(root, 'decisions', 'D50', { title: '坏签名' });
  fs.appendFileSync(stale.absPath, '人工修改');
  assert.equal(core.nextCardKey(root, 'decisions'), 'D51');
  assert.equal(core.listCards(root, 'decisions', { includeRetired: true }).length, 12);
  assert.equal(core.writeCard(root, 'decisions', 'D40', { v5: { status: 'active' } }).ok, false);
  assert.equal(core.writeCard(root, 'decisions', 'D50', { v5: { status: 'active' } }).ok, false);
  assert.equal(core.searchMemory(root, { query: '异项目 人工修改' }).total, 0);
  assert.match(core.searchMemory(root, { query: '针4号' }).items[0].snippet, /⚠️试错失败/);
  const surface = core.scanMemorySurface(root).filter(x => x.area === 'decisions');
  assert.deepEqual(surface.map(x => x.v5?.status || 'legacy').sort(), ['active', 'blocked', 'custom', 'in_progress', 'legacy', 'unverified']);
  const map = core.renderSurfaceMap(root);
  assert.match(map, /⚠️待验证/);
  assert.doesNotMatch(map, /异项目|坏签名|<!--ledger-id:/);
  const index = core.buildCardIndex(root, 'decisions', { writeCache: false });
  assert.equal(index.count, 8);
  assert.equal(core.writeCard(root, 'decisions', 'D13', { v5: { status: 'custom' } }).ok, false);
  assert.equal(core.writeCard(root, 'decisions', 'D13', { v5: { status: 'other' } }).ok, false);
  assert.equal(core.writeCard(root, 'decisions', 'D13', { v5: { supersedes: ['D13'] } }).ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'D13.md')), false);
});

test('目标树区分目标状态和 V5 状态，保留前言、复数字段与代码块', () => {
  const root = project('goals');
  const content = ['# 历史目标', '', '迁移说明', '', '## 目标 g1 · 根本目标', '- parent: -', '- title: 目标名',
    '- 关键结果: 第一项', '- 关键结果: 第二项', '- 教训: 第一次', '- 教训: 第二次', '', '```', '- 教训: 示例', '```'].join('\n');
  const old = core.writeCard(root, 'goals', 'g1', { content, v5: { status: 'in_progress', progress: '两个步骤' } });
  assert.ok(old.ok, old.error);
  const save = core.saveOrPreviewMemoryItem(root, { kind: 'goals', key: 'g1', ifMatch: old.etag, title: '现行目标' });
  assert.ok(save.ok, save.error);
  const goal = core.readCard(root, 'goals', 'g1');
  assert.equal(goal.title, '现行目标');
  assert.equal(goal.fields['状态'], '根本目标');
  assert.equal(goal.fields['关键结果'], '第一项\n第二项');
  assert.equal(goal.fields['教训'], '第一次\n第二次');
  assert.equal(goal.v5.progress, '两个步骤');
  assert.match(goal.rawClean, /迁移说明/);
  assert.equal(goal.body, '```\n- 教训: 示例\n```');
  assert.match(core.renderGoalTree(root).markdown, /现行目标/);
  assert.ok(core.writeCard(root, 'goals', 'g1', { v5: { status: 'deprecated' } }).ok);
  assert.equal(core.renderGoalTree(root).goals.length, 0);
  assert.equal(core.renderGoalTree(root, { includeRetired: true }).goals.length, 1);
});

test('原文修改保留旧抬头；旧卡回写失败显式报告，不覆盖外来文件', () => {
  const root = project('raw');
  const one = core.writeCard(root, 'decisions', 'D1', { title: '原文', body: '第一版', v5: { status: 'blocked', progress: '要验收' } });
  const save = core.saveOrPreviewMemoryItem(root, { kind: 'decisions', key: 'D1', ifMatch: one.etag, content: '## D1 · 改动\n\n第二版' });
  assert.ok(save.ok, save.error);
  const card = core.readCard(root, 'decisions', 'D1');
  assert.equal(card.v5.status, 'blocked');
  assert.equal(card.v5.progress, '要验收');
  assert.equal(card.body, '第二版');
  const foreign = core.stampFingerprint('## D2 · 不属于本项目', { kind: 'decisions', project: 'bbbbbbbbbbbbbbbb', key: 'D2' });
  const abs = path.join(path.dirname(one.absPath), 'D2.md');
  fs.writeFileSync(abs, foreign);
  const partial = core.writeCard(root, 'decisions', 'D3', { title: '新决策', v5: { supersedes: ['D2'] } });
  assert.equal(partial.partial, true);
  assert.equal(partial.supersedeResults[0].ok, false);
  assert.equal(fs.readFileSync(abs, 'utf8'), foreign);
});
