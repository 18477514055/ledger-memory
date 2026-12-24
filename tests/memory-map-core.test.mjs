/**
 * memory-map-core.test.mjs —— 记忆枢纽（Ledger Core）地图后端独立复验
 *
 * 覆盖独立复验报告里 Core 侧的每一条：
 *   1. 损坏存储：store.json / opinions.json 截断后不得当空库、不得覆盖写
 *   2. 意见并发：多进程同时新增，全部落盘且不丢条
 *   3. 真实沿革：与 DSH 引擎同源规则逐条一致（revises / extends / corrects_error，文本证据恒未确认）
 *   4. 双时点：asOf 只让已确认关系进 applicableAtDate；未确认进 candidates；生效日不明进 unknownEffectiveAt
 *   5. 地图接口：query / diff / occurrences / expand(address + 版本变化警告)
 *   6. 意见 resolve / dismiss / delete 与附带字段保留
 *
 * 只用临时隔离样本，finally 清理；跨仓对比需要 DSH_LEDGER_LIB_DIR 指向主仓 lib。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-map-core-"));
process.env.LEDGER_MEMORY_HOME = path.join(dir, "home");
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";
process.env.LEDGER_NO_DAEMON_BRIDGE = "1";

const c = await import("../packages/core/src/index.js");
const dsh = process.env.DSH_LEDGER_LIB_DIR;
if (!dsh) throw new Error("必须设置 DSH_LEDGER_LIB_DIR 指向主仓 lib，否则跨端一致性无法验证");

const proj = path.join(dir, "proj");
const mem = path.join(proj, "proj-ledger-memory");
const mapDir = path.join(mem, "_memory-map");
const storeFile = path.join(mapDir, "store.json");
const opinionsFile = path.join(mapDir, "opinions.json");
fs.mkdirSync(path.join(mem, "decisions"), { recursive: true });
fs.mkdirSync(path.join(mem, "_ledger-log", "2026-12", "week2"), { recursive: true });
fs.mkdirSync(mapDir, { recursive: true });

const manifest = {
  version: 1,
  protocolVersion: 5,
  projectId: "aabbccddeeff0011",
  memoryRoot: "proj-ledger-memory",
  active: "LEDGER.md",
  decisionsDir: "decisions",
  archiveDir: "_ledger-archive",
  logDir: "_ledger-log",
  revision: 1,
};
fs.writeFileSync(path.join(proj, ".ledger-memory.json"), JSON.stringify(manifest, null, 2), "utf8");
fs.writeFileSync(
  path.join(mem, "LEDGER.md"),
  "# 台账\n\n## 事项 [m1] · 进行中的事项\n- 状态：active\n- 进展：已接入地图\n\n## 事项 [m2] · 已结束事项\n- 状态：done\n",
  "utf8"
);
const card = (name, text) => fs.writeFileSync(path.join(mem, "decisions", name), text, "utf8");
card("D1.md", "## D1 · 外审默认开启\n\n默认启用外审。\n");
card("D2.md", "## D2 · 外审改为按需\n\n2026-12-09 修改 D1：外审改为按需触发，隐私防线未取消。\n");
card("D3.md", "## D3 · 沿用 D1 的隐私理由\n\n仅沿用 D1 的防误公开理由，不改变 D1 的结论。\n");
card("D4.md", "## D4 · 纠正 D1 的误记\n\nD1 当时误记了默认值，其实当时已有按需开关。\n");
card("D5.md", "## D5 · 无关卡\n\n不要修改 D1，只是提问：外审默认开了吗？\n");
fs.writeFileSync(
  path.join(mem, "_ledger-log", "2026-12", "week2", "L4-user-messages-001.md"),
  [
    "# L4 用户原话",
    "2026-12-09 用户：D1 的外审默认值记错了，其实当时已经是按需。",
    "2026-12-10 用户：只读 D2，不要修改任何文件。",
    "2026-12-11 用户：D1 的默认值是不是写错了？",
    "2026-12-12 用户：D1 的外审以后不要默认开了，改为按需。",
    "2026-12-13 用户：不应推翻 D1。",
    "",
  ].join("\n"),
  "utf8"
);

const storeJson = {
  schemaVersion: 1,
  projectId: manifest.projectId,
  threads: [],
  registeredNotes: [],
  relations: [
    {
      id: "rel_confirmed_1",
      fromCard: "D2",
      fromRef: "decisions/D2.md",
      toCard: "D1",
      toRef: "decisions/D1.md",
      kind: "revises",
      source: "user_confirmed",
      confirmed: true,
      effectiveAt: "2026-12-09",
      effectiveAtKnown: true,
      recordedAt: "2026-12-22",
      evidenceRef: "decisions/D2.md",
      evidenceLine: 3,
    },
    {
      id: "rel_confirmed_2",
      fromCard: "D3",
      fromRef: "decisions/D3.md",
      toCard: "D1",
      toRef: "decisions/D1.md",
      kind: "extends",
      source: "user_confirmed",
      confirmed: true,
      effectiveAt: "2026-12-10",
      effectiveAtKnown: true,
      recordedAt: "2026-12-10",
      evidenceRef: "decisions/D3.md",
      evidenceLine: 3,
    },
  ],
  curation: { status: "not_started", processedKeys: [], totalManageable: 0 },
};
fs.writeFileSync(storeFile, JSON.stringify(storeJson, null, 2) + "\n", "utf8");

const norm = (rs) =>
  [...new Set(rs.map((r) => `${r.kind}|${String(r.fromCard || r.fromRef || "").toUpperCase()}|${String(r.toCard || r.toRef || "").toUpperCase()}|${r.source}|${r.confirmed === true}`))].sort();

try {
  // ── 1. 真实沿革：同源规则 + 未确认文本证据 ──────────────────────────────
  const ov = c.getProjectMemoryMapOverview(proj);
  assert.equal(ov.ok, true);
  const rel = (from, to, kind) => ov.relations.find((r) => String(r.fromCard || "").toUpperCase() === from && String(r.toCard || "").toUpperCase() === to && r.kind === kind);
  assert.ok(rel("D2", "D1", "revises"), "D2 修订 D1");
  assert.ok(rel("D3", "D1", "extends"), "D3 只沿用理由 ⇒ extends");
  assert.equal(ov.relations.find((r) => String(r.fromCard || "").toUpperCase() === "D3" && r.kind === "revises"), undefined, "D3 不得被误判为 revises");
  assert.ok(rel("D4", "D1", "corrects_error"), "D4 纠正 D1 误记");
  for (const r of ov.relations.filter((x) => x.source === "explicit_text_evidence")) {
    assert.equal(r.confirmed, false, "文本证据一律不得自动确认");
  }
  assert.ok(ov.counts.confirmedRelations >= 1, "已确认关系来自 store.json");
  // 原始行号：D2 的证据行必须指向原文件第 3 行（不得因剥离文件头而偏移）
  const d2 = ov.relations.find((r) => String(r.fromCard || "").toUpperCase() === "D2" && r.source === "explicit_text_evidence");
  assert.equal(d2.evidenceLine, 3, "证据行号按原文件位置");
  // 临时只读指令 / 提问不得成为改口（无论是被拒还是根本不进改口池）
  assert.equal(
    ov.relations.some((r) => r.source === "user_oral_correction" && /只读 D2|是不是写错了/.test(String(r.evidenceSnippet || ""))),
    false,
    "会话级只读指令与提问不得成为已确认改口"
  );
  for (const r of ov.rejectedOral) {
    assert.ok(["question", "negated", "session_instruction", "unresolved_object", "no_object"].includes(r.rejectedReason), `未知拒绝原因：${r.rejectedReason}`);
  }
  assert.ok(ov.oralCorrections.some((o) => o.citedCards.includes("D1")), "有出处的用户改口必须保留");
  // M110：否定窗口收窄后，「不要默认开了，改为按需」是明确改口，不得再被误拒
  assert.ok(
    ov.oralCorrections.some((o) => o.citedCards.includes("D1") && /改为按需/.test(o.text)),
    "明确改口（含「不要…改为…」）必须保留为有出处的改口"
  );
  assert.equal(
    ov.relations.some((r) => /不应推翻 D1/.test(String(r.evidenceSnippet || ""))),
    false,
    "明确否定不得成为改口"
  );
  // 已结束事项不得进入「正在做什么」
  assert.ok(ov.activeWork.some((w) => w.workId === "m1"));
  assert.equal(ov.activeWork.some((w) => w.workId === "m2"), false, "已结束事项不得冒充当前工作");
  assert.ok(ov.activeWorkEnded.some((w) => w.workId === "m2"));
  assert.ok(Array.isArray(ov.threads) && ov.threads.length > 0, "主线不切片");
  console.log("PASS 沿革关系 / 未确认文本证据 / 原始行号 / 临时指令与提问被拒 / 已结束事项单列");

  // ── 2. 与 DSH 引擎逐条一致（同源规则） ─────────────────────────────────
  const engine = await import(pathToFileURL(path.join(dsh, "memory-map-engine.js")).href);
  const graph = engine.buildMemoryMapGraph({
    projectRoot: proj,
    manifest: c.readManifest(proj),
    memoryBase: mem,
    decisionsDir: "decisions",
    goalsDir: undefined,
    lessonsDir: undefined,
    logDir: "_ledger-log",
    archiveDir: "_ledger-archive",
  });
  assert.deepEqual(norm(ov.relations), norm(graph.relations), "两端关系集合必须一致");
  // 非效力沿革（已确证 / 未证实）两端必须逐条一致，否则「只沿用、不推翻」的关系会在 Core 端整条消失
  const dshRev = engine.revisionsForTarget(graph, { cardKey: "D1" });
  const coreD1 = c.queryProjectMemoryMap(proj, { query: "D1" }).items.find((i) => i.cardKey === "D1");
  assert.ok(coreD1, "查询必须命中 D1");
  assert.ok(Array.isArray(coreD1.nonEffect) && Array.isArray(coreD1.candidateNonEffect), "Core 必须给出 nonEffect / candidateNonEffect");
  assert.ok(coreD1.candidateNonEffect.length > 0, "未证实的 extends 必须保持可见（缺字段时本条会红）");
  assert.ok(coreD1.nonEffect.length > 0, "已确证的非效力沿革必须可见");
  assert.deepEqual(norm(coreD1.nonEffect), norm(dshRev.nonEffect), "nonEffect 两端必须逐条一致");
  assert.deepEqual(norm(coreD1.candidateNonEffect), norm(dshRev.candidateNonEffect), "candidateNonEffect 两端必须逐条一致");
  console.log(`PASS 跨端关系一致（${norm(ov.relations).length} 条归一化关系）+ 非效力沿革两端逐条一致`);

  // ── 3. 双时点（M41 / M80） ─────────────────────────────────────────────
  const q = c.queryProjectMemoryMap(proj, { query: "D1", asOf: "2026-12-15" });
  assert.equal(q.ok, true);
  const sum = q.asOfSummary;
  assert.ok(sum.applicableAtDate.some((r) => r.id === "rel_confirmed_1" && r.backfilled === true), "补录但当时已生效 ⇒ applicableAtDate + backfilled");
  assert.equal(sum.applicableAtDate.some((r) => r.confirmed !== true), false, "未确认关系绝不进 applicableAtDate");
  assert.ok(sum.candidates.length > 0, "文本证据只进 candidates");
  assert.ok(Array.isArray(sum.unknownEffectiveAt));
  const diff = c.diffProjectMemoryMap(proj, { fromDate: "2026-12-01", toDate: "2026-12-31" });
  assert.equal(diff.ok, true);
  assert.ok(diff.revised.some((r) => r.id === "rel_confirmed_1"));
  assert.ok(diff.candidates.length > 0);
  assert.ok(Array.isArray(diff.unknownEffectiveAt));
  console.log("PASS 双时点：已确认生效 / 补录 / 候选 / 生效日未知分列");

  // ── 4. 地图接口：expand(address) 与版本变化警告 ─────────────────────────
  const item = q.items.find((i) => i.cardKey === "D1");
  assert.ok(item, "查询必须命中 D1");
  // 已确证与候选必须分栏（UI 按 confirmed 拆栏，这里直接给出两个数组）
  assert.ok(Array.isArray(item.confirmedRevisions) && Array.isArray(item.revisionCandidates));
  assert.ok(item.confirmedRevisions.every((r) => r.confirmed === true), "confirmedRevisions 只含已确证");
  assert.ok(item.revisionCandidates.every((r) => r.confirmed !== true), "revisionCandidates 只含未确认候选");
  assert.equal(item.revisionCandidates.length + item.confirmedRevisions.length, item.revisions.length, "两栏之和等于全部效力变更关系");
  const exp = c.expandProjectMapFile(proj, { address: item.address });
  assert.equal(exp.ok, true);
  assert.match(exp.text, /默认启用外审/);
  assert.equal(exp.versionChanged, false);
  const oldAddress = item.address;
  fs.appendFileSync(path.join(mem, "decisions", "D1.md"), "\n补记一行。\n", "utf8");
  const exp2 = c.expandProjectMapFile(proj, { address: oldAddress });
  assert.equal(exp2.ok, true);
  assert.equal(exp2.versionChanged, true, "原件变化后旧地址必须报版本变化");
  assert.match(exp2.versionWarning, /内容已变/);
  const occ = c.collectProjectMapOccurrences(proj, { query: "外审", expandAll: true });
  assert.equal(occ.ok, true);
  assert.ok(occ.totalOccurrences >= 2);
  assert.ok(occ.independentCount >= 1);
  console.log("PASS expand(address) / 版本变化警告 / occurrences");

  // ── 5. 意见：字段保留 + resolve / dismiss / delete ─────────────────────
  const added = c.addProjectOpinion(proj, {
    text: "这条归纳不对，我没这么说过",
    targetCard: "D1",
    targetRef: "decisions/D1.md",
    selectedText: "默认启用外审",
    page: "console:map",
    sessionId: "s-1",
    returnLocation: "map:D1",
    targetVersion: item.version.slice(0, 12),
    contextSnippet: "D1 正文首段",
  });
  assert.equal(added.ok, true);
  assert.equal(added.opinion.targetVersion, item.version.slice(0, 12));
  assert.equal(added.opinion.contextSnippet, "D1 正文首段");
  const resolved = c.updateProjectOpinion(proj, { id: added.opinion.id, op: "resolve", userReply: "按需", actionTaken: "resolve", appliedTargets: ["decisions/D1.md"] });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.opinion.status, "resolved");
  assert.equal(resolved.opinion.resolution.userReply, "按需");
  const second = c.addProjectOpinion(proj, { text: "第二条" });
  assert.equal(c.updateProjectOpinion(proj, { id: second.opinion.id, op: "dismiss" }).opinion.status, "dismissed");
  const third = c.addProjectOpinion(proj, { text: "第三条" });
  assert.equal(c.updateProjectOpinion(proj, { id: third.opinion.id, op: "delete" }).ok, true);
  assert.equal(c.listProjectOpinions(proj).total, 2);
  console.log("PASS 意见字段保留 + resolve / dismiss / delete");

  // ── 6. 意见并发：多进程同时写，全部落盘 ─────────────────────────────────
  const worker = `import {addProjectOpinion} from ${JSON.stringify(new URL("../packages/core/src/index.js", import.meta.url).href)};
    const [root,id] = process.argv.slice(1);
    const out = addProjectOpinion(root, {text: 'concurrent-'+id, sessionId: id});
    if (!out.ok) { console.error(JSON.stringify(out)); process.exit(1); }`;
  const ids = ["p1", "p2", "p3", "p4"];
  const codes = await Promise.all(
    ids.map(
      (id) =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", worker, proj, id], {
            stdio: "inherit",
            env: { ...process.env },
          });
          child.once("error", resolve);
          child.once("close", resolve);
        })
    )
  );
  assert.deepEqual(codes, [0, 0, 0, 0], "并发写入必须全部成功");
  const after = c.listProjectOpinions(proj);
  for (const id of ids) assert.ok(after.opinions.some((o) => o.text === `concurrent-${id}`), `并发意见丢失：${id}`);
  assert.equal(after.total, 6, "6 条意见一条不少");
  console.log("PASS 4 进程并发新增意见，全部落盘（共享锁）");

  // ── 7. 损坏存储：不得当空库、不得覆盖写 ─────────────────────────────────
  const goodStore = fs.readFileSync(storeFile, "utf8");
  fs.writeFileSync(storeFile, '{"schemaVersion":1,"relations":', "utf8");
  const broken = fs.readFileSync(storeFile, "utf8");
  const ovBroken = c.getProjectMemoryMapOverview(proj);
  assert.equal(ovBroken.ok, false, "损坏的 store.json 不得返回看似正常的空地图");
  assert.equal(ovBroken.corrupt, true);
  assert.equal(fs.readFileSync(storeFile, "utf8"), broken, "读损坏存储时绝不写");
  assert.equal(c.queryProjectMemoryMap(proj, { query: "D1" }).ok, false);
  fs.writeFileSync(storeFile, goodStore, "utf8");
  assert.equal(c.getProjectMemoryMapOverview(proj).ok, true, "恢复后必须重新可用");

  const goodOpinions = fs.readFileSync(opinionsFile, "utf8");
  fs.writeFileSync(opinionsFile, '{"schemaVersion":1,"opinions":[', "utf8");
  const brokenOps = fs.readFileSync(opinionsFile, "utf8");
  const listBroken = c.listProjectOpinions(proj);
  assert.equal(listBroken.ok, false, "截断的意见文件不得回落成空列表");
  assert.equal(listBroken.corrupt, true);
  const addBroken = c.addProjectOpinion(proj, { text: "损坏期间新增" });
  assert.equal(addBroken.ok, false, "损坏期间必须拒绝写入");
  assert.equal(fs.readFileSync(opinionsFile, "utf8"), brokenOps, "拒绝写入时原件逐字不动");
  assert.equal(c.updateProjectOpinion(proj, { id: "x", op: "dismiss" }).ok, false);
  fs.writeFileSync(opinionsFile, goodOpinions, "utf8");
  assert.equal(c.listProjectOpinions(proj).ok, true);
  console.log("PASS 损坏 store / 意见：判红、拒绝写入、原件逐字不动、恢复后可用");

  // ── 8. 读失败（存在但读不出）不得当空库 ─────────────────────────────────
  const lockProbe = c.getProjectMapLockOwner(proj);
  assert.equal(lockProbe.ok, true);
  assert.ok(lockProbe.lockFile.endsWith(path.join("_memory-map", ".write.lock")));
  console.log("PASS 锁文件路径与诊断接口");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
