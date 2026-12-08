/**
 * @ledger-memory/core V4 中立协议、V3/V2 向下兼容、渐进迁移与按平台开关核心测试
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-core-v4-home-"));
process.env.LEDGER_MEMORY_HOME = tmpHome;
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";

const core = await import("../packages/core/src/index.js");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lm-core-v4-proj-"));

try {
  // 1. 新建项目默认 V4 中立协议（.ledger-memory.json + <项目名>-ledger-memory/ + ledger-fp-* + D303 镜像）
  const v4Dir = path.join(tmpRoot, "alpha-v4");
  const initV4 = core.initProjectLedger(v4Dir);
  assert.equal(initV4.ok, true);
  assert.equal(initV4.manifest.protocolVersion, 4);
  assert.ok(fs.existsSync(path.join(v4Dir, ".ledger-memory.json")));
  assert.ok(!fs.existsSync(path.join(v4Dir, ".dsh-ledger.json")));
  const v4Mirror = path.join(v4Dir, "alpha-v4-ledger-memory", ".ledger-memory.json");
  assert.ok(fs.existsSync(v4Mirror));
  assert.equal(
    fs.readFileSync(v4Mirror, "utf8"),
    fs.readFileSync(path.join(v4Dir, ".ledger-memory.json"), "utf8"),
    "V4 根清单与子目录镜像必须逐字节一致"
  );
  const v4ActiveRaw = fs.readFileSync(path.join(v4Dir, "alpha-v4-ledger-memory", "LEDGER.md"), "utf8");
  assert.ok(v4ActiveRaw.includes("ledger-fp-front:"), "V4 活跃台账应签发 ledger-fp-front");
  assert.ok(v4ActiveRaw.includes("<!--ledger-id:"), "V4 活跃台账应签发 ledger-id");
  assert.ok(v4ActiveRaw.includes("[ledger-fp-link]: ledger-memory-fp"), "V4 活跃台账应签发 ledger-fp-link");
  const v4Fp = core.extractFingerprint(v4ActiveRaw);
  assert.equal(v4Fp.valid, true);
  assert.equal(v4Fp.brand, "v4");
  assert.equal(v4Fp.sealMatches, true);
  assert.equal(core.conformProjectLedger(v4Dir).ok, true);

  // 2. 老 V3 项目原地无损读写（绝不擅自改名或改指纹品牌）
  const v3Dir = path.join(tmpRoot, "legacy-v3");
  const initV3 = core.initProjectLedger(v3Dir, { protocol: "v3" });
  assert.equal(initV3.manifest.protocolVersion, 3);
  assert.ok(fs.existsSync(path.join(v3Dir, ".dsh-ledger.json")));
  assert.ok(!fs.existsSync(path.join(v3Dir, ".ledger-memory.json")));

  const w3 = core.writeActiveLedger(v3Dir, {
    mode: "append",
    content: "- V3 老项目原地追加内容",
    summary: "V3 原地写",
    conversationId: "s-v3",
  });
  assert.equal(w3.ok, true);
  assert.ok(fs.existsSync(path.join(v3Dir, ".dsh-ledger.json")));
  assert.ok(!fs.existsSync(path.join(v3Dir, ".ledger-memory.json")), "未显式迁移前严禁擅自生成 .ledger-memory.json");
  const v3ActiveRaw = fs.readFileSync(path.join(v3Dir, "legacy-v3-ledger-memory", "LEDGER.md"), "utf8");
  assert.ok(v3ActiveRaw.includes("dsh-fp-front:"), "未升级 V3 项目写回必须保持 dsh-fp-*");

  // 3. 首轮温和 V4 升级提醒 + protocolDeclined 永久静默
  const v3Manifest = core.readManifest(v3Dir);
  const tipV3 = core.renderUnenabledCapabilitiesAndUpgrade(v3Dir, v3Manifest);
  assert.ok(tipV3.includes("V4 协议") && tipV3.includes('op:"v4"'), "V3 项目应收到温和 V4 升级提示");
  assert.equal(
    core.renderUnenabledCapabilitiesAndUpgrade(v3Dir, { ...v3Manifest, protocolDeclined: true }),
    "",
    "protocolDeclined=true 必须永久静默"
  );

  // 4. ledger_migrate({ op: "v4" }) 干跑与实迁（零目录搬家 + 正文逐字无损 + 全部重签 ledger-fp-*）
  core.writeCard(v3Dir, "decisions", "D1", {
    title: "老决策",
    fields: { 状态: "生效" },
    body: "这是一条必须零损耗保留的 V3 决策正文。",
  });
  const bodyBefore = core.stripFingerprints(
    fs.readFileSync(path.join(v3Dir, "legacy-v3-ledger-memory", "decisions", "D1.md"), "utf8")
  );

  const dry = core.migrateProjectLedger(v3Dir, { op: "v4", dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.zeroDirectoryMove, true);
  assert.ok(dry.v3FingerprintFiles >= 4);
  assert.ok(fs.existsSync(path.join(v3Dir, ".dsh-ledger.json")), "干跑不得改动磁盘");

  const real = core.migrateProjectLedger(v3Dir, { op: "v4", dryRun: false });
  assert.equal(real.ok, true);
  assert.equal(real.protocolVersion, 4);
  assert.ok(fs.existsSync(path.join(v3Dir, ".ledger-memory.json")));
  assert.ok(!fs.existsSync(path.join(v3Dir, ".dsh-ledger.json")), "升级 V4 后旧清单应清理");
  assert.ok(fs.existsSync(path.join(v3Dir, "legacy-v3-ledger-memory", ".ledger-memory.json")));
  assert.ok(!fs.existsSync(path.join(v3Dir, "legacy-v3-ledger-memory", ".dsh-ledger.json")));

  const d1AfterRaw = fs.readFileSync(path.join(v3Dir, "legacy-v3-ledger-memory", "decisions", "D1.md"), "utf8");
  const d1Fp = core.extractFingerprint(d1AfterRaw);
  assert.equal(d1Fp.valid, true);
  assert.equal(d1Fp.brand, "v4");
  assert.equal(d1Fp.sealMatches, true);
  assert.equal(core.stripFingerprints(d1AfterRaw), bodyBefore, "V3→V4 迁移后正文必须逐字无损");
  assert.equal(core.conformProjectLedger(v3Dir).ok, true);

  // 5. 按平台可选 tail-focus 开关（AGY/Codex 开、DSH 默认关）
  assert.equal(core.shouldUseTailFocus({ enableTailFocus: "auto" }, "dsh"), false);
  assert.equal(core.shouldUseTailFocus({ enableTailFocus: "auto" }, "antigravity"), true);
  assert.equal(core.shouldUseTailFocus({ enableTailFocus: "auto" }, "codex"), true);
  assert.equal(core.shouldUseTailFocus({ enableTailFocus: "on" }, "dsh"), true);
  assert.equal(core.shouldUseTailFocus({ enableTailFocus: "off" }, "antigravity"), false);

  // 6. 多平台会话上下文隔离
  core.recordSessionContext("same-sid", { cwd: v4Dir, platform: "dsh" });
  core.recordSessionContext("same-sid", { cwd: v3Dir, platform: "antigravity" });
  assert.equal(core.getSessionContext("same-sid", "dsh").cwd, core.resolveRealSafe(v4Dir));
  assert.equal(core.getSessionContext("same-sid", "antigravity").cwd, core.resolveRealSafe(v3Dir));

  // 7. 按平台独立设置隔离 + 与本机现行 DSH/Antigravity 设置逐项对齐核验
  const dshDefs = core.getDefaultSettings("dsh");
  const agyDefs = core.getDefaultSettings("antigravity");
  const codexDefs = core.getDefaultSettings("codex");
  assert.equal(dshDefs.highFidelityCompact, true);
  assert.equal(dshDefs.requireFlushBeforeCompact, true);
  assert.equal(dshDefs.hardMaintenanceGate, true);
  assert.equal(dshDefs.autoCompact, true);
  assert.equal(dshDefs.mode, "surgical");
  assert.equal(dshDefs.highFidelityCompactRatio, 0.7);
  assert.equal(dshDefs.maxActiveLines, 400);
  assert.equal(dshDefs.nudgeMinRatio, 0.7);
  assert.equal(dshDefs.blockInjection, true);
  assert.equal(dshDefs.fileAnchor, true);
  assert.equal(dshDefs.midTurnCompact, true);
  assert.equal(dshDefs.diagFile, true);
  assert.deepEqual(dshDefs.pressureTiers, [0.3, 0.5, 0.7]);
  // Antigravity 共有项同步为现行值，同时保留反重力现行 0.9 警戒线
  assert.equal(agyDefs.maxActiveLines, 400);
  assert.equal(agyDefs.blockInjection, true);
  assert.equal(agyDefs.fileAnchor, true);
  assert.equal(agyDefs.highFidelityCompactRatio, 0.9);
  assert.deepEqual(agyDefs.pressureTiers, [0.3, 0.5, 0.9]);
  // 平台专属项严格隔离
  assert.ok("incrementalCompact" in dshDefs && !("stopRecoveryGate" in dshDefs));
  assert.ok("stopRecoveryGate" in agyDefs && !("incrementalCompact" in agyDefs));
  assert.ok("codexBlockPrinciplesExit2" in codexDefs && !("incrementalCompact" in codexDefs));
  // 独立写入互不干扰
  core.savePlatformSettings("dsh", { maxActiveLines: 450, incrementalCompact: true });
  core.savePlatformSettings("antigravity", { maxActiveLines: 220, stopRecoveryGate: false });
  assert.equal(core.loadPlatformSettings("dsh").maxActiveLines, 450);
  assert.equal(core.loadPlatformSettings("dsh").incrementalCompact, true);
  assert.equal(core.loadPlatformSettings("antigravity").maxActiveLines, 220);
  assert.equal(core.loadPlatformSettings("antigravity").stopRecoveryGate, false);
  assert.equal(core.loadPlatformSettings("codex").maxActiveLines, 400, "修改 DSH/AGY 绝不能影响 Codex 独立默认值");

  console.log("✅ [PASS] core-v4.test.mjs 全绿通过（V4默认/V3原地保护/V3→V4零搬家无损迁移/按平台tail-focus/多平台独立设置与DSH默认值对齐）");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
