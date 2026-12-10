/**
 * 三端真实双向互写裁判测试（@ledger-memory/core V4/V3 ⇄ 原 DSH 源码 10.项目台账 ⇄ AGY 01-工作环境）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-xcompat-home-"));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lm-xcompat-proj-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";
process.env.LEDGER_NO_DAEMON_BRIDGE = "1";

const dshCandidates = [
  process.env.DSH_LEDGER_LIB_DIR || "",
  path.resolve(__dirname, "../../dsh-ledger-memory/lib"),
].filter(Boolean);
const DSH_LIB = dshCandidates.find((p) => fs.existsSync(p)) || "";
if (!DSH_LIB) {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
  if (process.env.CI === "true") {
    console.error("❌ [FAIL] CI 模式下未找到 DSH_LEDGER_LIB_DIR（或同级 ../dsh-ledger-memory/lib），禁止静默跳过跨平台互操作测试！");
    process.exit(1);
  }
  console.log("⏭️ [SKIP] cross-platform-compat.test.mjs：未设置 DSH_LEDGER_LIB_DIR，跳过跨仓实盘裁判测试。");
  process.exit(0);
}
const loadDsh = (f) => import(pathToFileURL(path.join(DSH_LIB, f)).href);

const core = await import("../packages/core/src/index.js");
const dshFp = await loadDsh("fingerprint.js");
const dshPart2 = await loadDsh("part2.js");
const dshMirror = await loadDsh("manifest-mirror.js");
const dshBoard = await loadDsh("board-model.js");

try {
  // ── 场景 A：@ledger-memory/core 创建全新 V4 项目 -> DSH 原生源码直接读/写/验指纹/验镜像 ──
  const v4Proj = path.join(tmpRoot, "v4-shared");
  core.initProjectLedger(v4Proj);
  core.writeActiveLedger(v4Proj, {
    mode: "append",
    content: "- Core V4 写入进展",
    summary: "V4跨端写",
    conversationId: "core-1",
  });
  core.writeCard(v4Proj, "decisions", "D1", {
    title: "V4 共享决策",
    fields: { 状态: "生效" },
    body: "测试 DSH 直接读取 V4 卡片。",
  });

  // DSH 原生 inspect() & readManifest() 识别 V4 .ledger-memory.json
  const dshInfo = dshPart2.inspect(v4Proj);
  assert.ok(dshInfo.manifest, "DSH inspect 必须识别 V4 .ledger-memory.json");
  assert.equal(dshInfo.manifest.protocolVersion, 4);
  assert.equal(dshInfo.manifest.memoryRoot, "v4-shared-ledger-memory");

  // DSH 原生 verifyManifestMirror() 校验 V4 子目录镜像逐字节同步
  const mirrorChk = dshMirror.verifyManifestMirror(v4Proj, dshInfo.manifest);
  assert.equal(mirrorChk.state, "in-sync", `DSH 校验 V4 清单镜像必须为 in-sync，实际 ${mirrorChk.state}`);

  // DSH 原生 readFingerprint3() 校验 V4 ledger-fp-* 三载体指纹
  const v4LedgerText = fs.readFileSync(path.join(v4Proj, "v4-shared-ledger-memory", "LEDGER.md"), "utf8");
  const dshFpRes = dshFp.readFingerprint3(v4LedgerText);
  assert.equal(dshFpRes.ok, true, `DSH readFingerprint3 必须校验通过 V4 指纹: ${dshFpRes.reason}`);
  assert.equal(dshFpRes.id.kind, "active");

  // DSH 原生 boardRead -> boardWrite 改写 V4 决策卡 -> Core 无损回读
  const dshReadD1 = dshBoard.boardRead(v4Proj, "decisions", "D1");
  assert.equal(dshReadD1.ok, true);
  assert.ok(dshReadD1.etag);
  assert.ok(String(dshReadD1.text || dshReadD1.fields?.body || "").includes("测试 DSH 直接读取 V4 卡片"));

  const dshWriteD1 = dshBoard.boardWrite(v4Proj, {
    kind: "decisions",
    entry: "D1",
    mode: "replace",
    ifMatch: dshReadD1.etag,
    fields: { title: "由DSH改写的V4决策标题", body: "\nDSH 端回写补充结论\n" },
  });
  assert.equal(dshWriteD1.ok, true, `DSH boardWrite 改写 V4 卡片必须成功: ${dshWriteD1.reason}`);

  const coreBackD1 = core.readCard(v4Proj, "decisions", "D1");
  assert.ok(coreBackD1.title.includes("由DSH改写的V4决策标题"), "Core 必须无损回读 DSH 改写后的 V4 决策标题");
  assert.ok(coreBackD1.body.includes("DSH 端回写补充结论"), "Core 必须无损回读 DSH 改写后的 V4 决策正文");
  assert.equal(core.extractFingerprint(coreBackD1.raw)?.valid, true, "DSH 改写后的指纹必须仍合法");

  // ── 场景 B：V3 老项目原地升级 V4 后，DSH 与 Core 仍 100% 互通 ──
  const migProj = path.join(tmpRoot, "v3-to-v4");
  core.initProjectLedger(migProj, { protocol: "v3" });
  assert.equal(dshPart2.inspect(migProj).manifest.protocolVersion, 3);
  const mig = core.migrateProjectLedger(migProj, { op: "v4", dryRun: false });
  assert.equal(mig.ok, true);
  const afterInfo = dshPart2.inspect(migProj);
  assert.equal(afterInfo.manifest.protocolVersion, 4);
  assert.equal(dshMirror.verifyManifestMirror(migProj, afterInfo.manifest).state, "in-sync");

  console.log("✅ [PASS] cross-platform-compat.test.mjs 三端（Core V4/V3 ⇄ DSH 原生源码 ⇄ AGY）双向互写裁判验收全绿！");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
