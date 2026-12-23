/**
 * memory-map-console.test.mjs —— 记忆枢纽（Ledger Core）单项目大记忆地图与共用意见暂存测试
 *
 * 验证 M56 / M57 / M62 / M66 / M69 / M70 / M76 / M104：
 *   1. 单项目大记忆地图总览、问题主线与原文连续翻页
 *   2. 严禁直接批注地图（POST /api/map/annotate 返回 403）
 *   3. 项目级共用意见暂存（仅选项目即可提交，对象与会话可空；与 DSH 写入的 opinions.json 双向互通）
 *   4. 查询运行审计不产生新审计记录（auditTriggered === false）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addProjectOpinion,
  expandProjectMapFile,
  getProjectMemoryMapOverview,
  listProjectOpinions,
  queryProjectMapAudit,
  updateProjectOpinion,
} from "../packages/core/src/index.js";
import { startDaemon } from "../packages/daemon/src/server.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lm-map-console-"));
const fakeHome = path.join(tmpRoot, "home");
const proj = path.join(tmpRoot, "demo-proj");
const mem = path.join(proj, "demo-proj-ledger-memory");
fs.mkdirSync(fakeHome, { recursive: true });
fs.mkdirSync(path.join(mem, "decisions"), { recursive: true });
fs.mkdirSync(path.join(mem, "_memory-map"), { recursive: true });

process.env.LEDGER_MEMORY_HOME = fakeHome;

fs.writeFileSync(
  path.join(proj, ".ledger-memory.json"),
  JSON.stringify({
    version: 1,
    protocolVersion: 5,
    projectId: "aabbccddeeff0011",
    memoryRoot: "demo-proj-ledger-memory",
    active: "LEDGER.md",
    decisionsDir: "decisions",
    archiveDir: "_ledger-archive",
    logDir: "_ledger-log",
    revision: 3,
  }),
  "utf8"
);
fs.writeFileSync(path.join(mem, "LEDGER.md"), "# 台账\n\n## 事项 [m1] · 控制台联动验收\n- 状态：active\n", "utf8");
fs.writeFileSync(path.join(mem, "decisions", "D1.md"), "## D1 · 旧默认策略\n\n默认启用外审。\n", "utf8");
fs.writeFileSync(path.join(mem, "decisions", "D2.md"), "## D2 · 外审改为按需\n\n修改 D1：外审改为按需触发，隐私防线未取消。\n", "utf8");

// 模拟 DSH 插件看板先写入一条意见到共用 opinions.json（M66 双向互通验证）
fs.writeFileSync(
  path.join(mem, "_memory-map", "opinions.json"),
  JSON.stringify({
    schemaVersion: 1,
    projectId: "aabbccddeeff0011",
    opinions: [
      {
        id: "op_from_dsh",
        projectId: "aabbccddeeff0011",
        text: "从 DSH 看板留下的不同意见",
        createdAt: "2026-12-23 22:00:00",
        sourceSurface: "dsh-board",
        targetCard: "D1",
        targetRef: "decisions/D1.md",
        status: "open",
        resolution: null,
      },
    ],
  }),
  "utf8"
);

// 1. 核心库直测
const ov = getProjectMemoryMapOverview(proj);
assert.equal(ov.ok, true);
assert.equal(ov.counts.cards, 2);
assert.equal(ov.counts.openOpinions, 1);
assert.ok(ov.relations.some((r) => r.fromCard === "D2" && r.toCard === "D1" && r.kind === "revises"));

const added = addProjectOpinion(proj, { text: "仅选项目提交的整体异议（无对象无会话，M69）" });
assert.equal(added.ok, true);
assert.equal(added.opinion.sourceSurface, "ledger-core-console");
assert.equal(added.opinion.targetCard, null);

const allOps = listProjectOpinions(proj);
assert.equal(allOps.total, 2, "控制台与 DSH 必须看到同一份项目意见暂存（M66）");

const exp = expandProjectMapFile(proj, { ref: "decisions/D2.md", startLine: 1, endLine: 20 });
assert.equal(exp.ok, true);
assert.match(exp.text, /外审改为按需/);

const aud = queryProjectMapAudit(proj);
assert.equal(aud.auditTriggered, false);

// 2. Daemon HTTP API 实测
const daemon = await startDaemon({ port: 43210, idleExitMinutes: 0, discoverOpts: { skipDiskScan: true } });
try {
  const headers = { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" };
  const base = `http://127.0.0.1:${daemon.port}`;

  const rOv = await fetch(`${base}/api/map/overview?projectRoot=${encodeURIComponent(proj)}`, { headers });
  assert.equal(rOv.status, 200);
  const jOv = await rOv.json();
  assert.equal(jOv.counts.totalOpinions, 2);

  // M56 严禁地图直接批注
  const rAnn = await fetch(`${base}/api/map/annotate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ projectRoot: proj, text: "不允许批注" }),
  });
  assert.equal(rAnn.status, 403);

  // 通过 HTTP 提交与忽略意见
  const rAdd = await fetch(`${base}/api/opinions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ projectRoot: proj, op: "add", text: "控制台 HTTP 提交意见" }),
  });
  assert.equal(rAdd.status, 200);
  const jAdd = await rAdd.json();
  assert.equal(jAdd.ok, true);

  const upd = updateProjectOpinion(proj, { id: jAdd.opinion.id, op: "dismiss" });
  assert.equal(upd.ok, true);
  assert.equal(upd.opinion.status, "dismissed");
} finally {
  await daemon.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log("✅ [PASS] memory-map-console.test.mjs 全绿通过（单项目地图 / 403防批注 / DSH↔记忆枢纽共用意见暂存 / 防递归审计）");
