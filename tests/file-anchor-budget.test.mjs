/**
 * file-anchor 扫描分层预算回归（2026-12-16 · DSH D403 的同型修复）
 *
 * 旧行为：只有全局 MAX_SCAN_FILES=300，先到先得；roots 顺序 decisions 排第一
 *   ⇒ decisions 一个人吃满 300 份，goals/lessons/handoff/extensions/stash/archive/docs 全被饿死（实测全为 0）。
 * 新行为：每个 area 各自一份预算（SCAN_BUDGET_BY_AREA），互不挤占；面内按文件名排序后截断（结果确定）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-anchor-home-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";

const core = await import("../packages/core/src/index.js");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lm-anchor-proj-"));

function writeMany(dir, prefix, count, bodyFn) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(path.join(dir, `${prefix}${i}.md`), bodyFn(i), "utf8");
  }
}

try {
  // 0. 预算表本身：已登记的面各有一份正预算，未登记的面退回默认 300（仍然有界）
  assert.equal(core.scanBudgetOfArea("stash"), 400);
  assert.equal(core.scanBudgetOfArea("decisions"), 800);
  assert.equal(core.scanBudgetOfArea("no-such-area"), 300);
  assert.ok(Object.isFrozen(core.SCAN_BUDGET_BY_AREA));

  const dir = path.join(tmpRoot, "anchor-proj");
  const init = core.initProjectLedger(dir);
  assert.equal(init.ok, true);
  const manifest = core.readManifest(dir);
  const paths = core.resolveProjectPaths(dir, manifest);

  // 1. 狠夹具：decisions 420 份（> 旧全局 300）、stash 450 份（> 自身预算 400），其余面各给少量
  writeMany(paths.decisionsDir, "D", 420, (i) => `## D${i} · 决策 ${i}\n\n★ 关键判据 ${i}\n`);
  writeMany(path.join(paths.stashDir, "week1"), "s", 450, (i) => `# 分流碎片 ${i}\n`);
  writeMany(paths.lessonsDir, "L", 3, (i) => `## 教训 L${i} · 机制\n\n- 标题: 教训 ${i}\n`);
  writeMany(paths.goalsDir, "g", 2, (i) => `## 目标 g${i} · active\n\n- title: 目标 ${i}\n`);
  writeMany(paths.handoffDir, "h", 1, (i) => `# 交接单 ${i}\n`);
  writeMany(path.join(paths.extensionsDir, "ext1"), "m", 2, (i) => `# 扩展卡 ${i}\n`);
  writeMany(path.join(paths.archiveDir, "2026-12", "week1"), "a", 5, (i) => `# 归档 ${i}\n`);
  writeMany(path.join(dir, "docs"), "doc", 3, (i) => `# 文档 ${i}\n`);

  // 2. 扫描分布：每个面都被扫到；单面仍受自己的预算约束
  const items = core.scanMemorySurface(dir);
  const by = {};
  for (const f of items) by[f.area] = (by[f.area] || 0) + 1;
  assert.equal(by.decisions, 420, "decisions 420 份应全部扫到（旧全局 300 会截掉 120 份）");
  assert.equal(by.stash, 400, "stash 用尽自己的预算 400（不是被别的面连坐）");
  assert.equal(by.lessons, 3);
  assert.equal(by.goals, 2);
  assert.equal(by.handoff, 1);
  assert.equal(by.extensions, 2);
  assert.equal(by.archive, 5);
  assert.equal(by.docs, 3, "docs 面不再被 decisions 饿死");
  assert.equal(items.length, 420 + 400 + 3 + 2 + 1 + 2 + 5 + 3);

  // 3. 结果确定：同一份库连扫两次，路径序列逐项相同（面内排序后才截断）
  const items2 = core.scanMemorySurface(dir);
  assert.deepEqual(
    items2.map((f) => f.relPath),
    items.map((f) => f.relPath),
    "两次扫描的候选顺序必须一致"
  );

  // 4. 面面账：areaInventoryOf 如实反映各面份数
  const inv = Object.fromEntries(core.areaInventoryOf(items).map((x) => [x.area, x.count]));
  assert.equal(inv.decisions, 420);
  assert.equal(inv.stash, 400);
  assert.equal(inv.docs, 3);

  // 5. 渲染：不再只给前 N 条，必须把「各面各有多少份」告知模型（否则它不知道 docs/lessons/archive 存在）
  const map = core.renderSurfaceMap(dir, { limit: 8 });
  assert.ok(map.includes("候选面覆盖"), "须输出候选面覆盖行");
  for (const area of ["decisions", "lessons", "goals", "handoff", "extensions", "stash", "archive", "docs"]) {
    assert.ok(new RegExp(`${area} \\d+`).test(map), `覆盖行必须点名 ${area} 及份数`);
  }
  assert.ok(map.includes("decisions 420"));
  assert.ok(map.includes("stash 400"));
  assert.ok(map.includes("docs 3"));
  assert.ok(map.includes("分数只决定顺序"), "必须写明分数只决定顺序、不决定哪些面值得看");

  // 6. anchorFiles 仍返回有界的前 limit 条（docs 的候选资格恢复，但不强求它挤进前 8）
  const top = core.anchorFiles(dir, { limit: 5 });
  assert.equal(top.length, 5);
  for (const t of top) assert.ok(typeof t.score === "number" && Number.isFinite(t.score));

  console.log("✅ [PASS] file-anchor-budget.test.mjs 全绿通过（8 面各自预算 / stash 封顶 400 / decisions 不被 300 截断 / docs 可被扫到 / 确定 / 覆盖行）");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
