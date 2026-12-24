// 真正跑 MCP 的 tools/list 与 tools/call，覆盖 SDK 校验、参数裁剪与两端路由。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { agySource } from './agy-source.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-mcp-parity-"));
process.env.LEDGER_MEMORY_HOME = path.join(tmp, "data");
process.env.LEDGER_MEMORY_ISOLATE_LEGACY = "1";
process.env.LEDGER_NO_AUTO_DAEMON = "1";
delete process.env.LEDGER_SESSION_ID;
delete process.env.LEDGER_PLATFORM;
delete process.env.AGY_CONVERSATION_ID;
delete process.env.CODEX_THREAD_ID;

async function exercise(factory, core, platform, expectedVersion = core.CORE_VERSION) {
  const root = path.join(tmp, platform);
  const other = path.join(tmp, `${platform}-other`);
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  const id = `test-${platform}`;
  const sid = `${platform}:${id}`;
  const env = platform === "codex" ? "CODEX_THREAD_ID" : "AGY_CONVERSATION_ID";
  process.env[env] = id;
  const server = factory.createLedgerMcpServer();
  const client = new Client({ name: "parity-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const call = async (name, args, error = false) => {
    const reply = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(reply.isError), error, `${platform} ${name}: ${reply.content[0]?.text}`);
    return reply.structuredContent;
  };
  try {
    await server.connect(s);
    await client.connect(c);
    assert.equal(client.getServerVersion().version, expectedVersion, "握手版本须来自当前包，不能写死");
    const { tools } = await client.listTools();
    const models = tools.filter(t => t.name.startsWith("ledger_"));
    assert.equal(models.length, 25);
    const schema = name => models.find(t => t.name === name).inputSchema.properties;
    for (const tool of models) {
      if (tool.name !== "ledger_lock") assert.ok(schema(tool.name).projectRoot);
      for (const key of ["cwd", "sessionId", "platform", "conversationId"]) {
        assert.ok(schema(tool.name)[key], `${tool.name}.${key}`);
      }
    }
    assert.equal(schema("ledger_write").v5.properties.status.enum.length, 11);
    assert.deepEqual(schema("ledger_log_write").hotState, schema("ledger_write").hotState);
    assert.ok(schema("ledger_migrate").updates.items.properties.replacedBy);
    assert.ok(schema("ledger_archive").taskContext);
    assert.ok(schema("ledger_lessons").includeRetired);

    await call("ledger_init", { cwd: tmp, root: platform, initialActiveContent: "# Test\n\n## Keep\nStay\n\n## Finished\nRemove me\n" });
    core.recordSessionContext(id, { platform, cwd: root });
    core.recordSessionContext(id, { platform: "pi", cwd: other });
    const status = await call("ledger_status", {});
    assert.equal(status.projectRoot, core.resolveRealSafe(root));
    assert.equal((await call("ledger_status", { cwd: other })).initialized, false);
    assert.equal((await call("ledger_status", { platform: "pi", sessionId: id })).initialized, false);
    const mem = status.memoryRoot;
    const sessions = () => core.readV5HotSessions(mem);
    const hotState = { cursor: "working", nextAction: "next", deadEnds: ["blocked"], tempRules: ["rule"] };
    await call("ledger_write", { target: "active", content: "preview", preview: true, hotState });
    await call("ledger_write", { target: "journal", content: "preview", preview: true, hotState }, true);
    await call("ledger_write", { content: "conflict", ifMatch: "wrong", hotState }, true);
    await call("ledger_log_write", { hotState }, true);
    assert.equal(sessions().length, 0);
    assert.ok(!core.loadSessionState(sid).ledgerWrittenAt);
    assert.ok(!core.loadCycleState(sid).flushedAt);
    core.markFileModified(sid, "file.js");
    await call("ledger_init", { cwd: other });
    await call("ledger_write", { projectRoot: other, content: "unrelated" });
    await call("ledger_triage", { projectRoot: other, keep: ["foreign"] });
    assert.equal(core.loadSessionState(sid).needsLedgerWrite, true);
    assert.equal(core.loadSessionState(sid).needsTriage, true);
    assert.ok(!core.loadCycleState(sid).flushedAt);

    const initial = await call("ledger_archive", { plan: true, taskContext: "Keep" });
    const block = initial.blocks.find(b => b.heading.includes("Finished"));
    assert.ok(block?.id);
    await call("ledger_write", { content: "progress", hotState });
    assert.equal(sessions()[0].sessionId, sid);
    assert.equal(sessions()[0].cursor, "working");
    assert.ok(core.loadSessionState(sid).ledgerWrittenAt > 0);
    assert.equal(core.loadSessionState(sid).turnOwed, true);
    await call("ledger_triage", { sessionId: sid, keep: ["test"] });
    assert.equal(core.loadSessionState(sid).turnOwed, false);
    const conflict = await call("ledger_archive", { blocks: [block.id], ifRevision: initial.revision }, true);
    assert.equal(conflict.conflict, true);
    const plan = await call("ledger_archive", { plan: true });
    const archive = await call("ledger_archive", { blocks: [block.id], ifRevision: plan.revision, tier: 3 });
    assert.equal(archive.tier, 3);
    assert.doesNotMatch((await call("ledger_read", {})).content, /Remove me/);

    const second = { projectRoot: root, conversationId: "second" };
    const secondSid = `${platform}:second`;
    core.markFileModified(secondSid, "index.js");
    await call("ledger_log_write", { ...second, title: "Summary", goal: "goal", did: "did", files: "index.js", issues: "issue", next: "next", hotState: { cursor: "other" } });
    assert.deepEqual(sessions().map(x => x.sessionId), [secondSid, sid]);
    assert.equal(core.loadSessionState(secondSid).turnOwed, true);
    assert.ok(!core.loadSessionState(secondSid).ledgerWrittenAt);
    assert.ok(core.loadCycleState(secondSid).flushedAt > 0);
    await call("ledger_write", { ...second, target: "journal", content: "progress only" });
    assert.ok(!core.loadSessionState(secondSid).ledgerWrittenAt);
    assert.equal(core.loadSessionState(secondSid).turnOwed, true);
    assert.match(JSON.stringify(await call("ledger_log", { view: "turns" })), /Summary/);
    await call("ledger_log_write", { summary: "legacy", files: ["index.js"] });

    const decision = { target: "decisions", entry: "D1", title: "Decision", body: "Body", v5: { status: "blocked", confidence: "verified", scope: ["core"], triggers: ["test"], files: ["index.js"], summary: "reason" } };
    const lastWrite = core.loadSessionState(sid).ledgerWrittenAt;
    await call("ledger_write", { ...decision, preview: true, hotState: { cursor: "preview" } });
    assert.equal(sessions()[0].cursor, "other");
    await call("ledger_write", { ...decision, hotState: { cursor: "decision" } });
    await call("ledger_write", { ...decision, hotState: { cursor: "stale" } }, true);
    assert.equal(sessions()[0].cursor, "decision");
    assert.equal(core.loadSessionState(sid).ledgerWrittenAt, lastWrite);
    const card = (await call("ledger_read", { target: "decisions", entry: "D1" })).card;
    assert.equal(card.v5.status, "blocked");
    assert.deepEqual(card.v5.triggers, ["test"]);
    await call("ledger_write", { ...decision, v5: { status: "bad" } }, true);

    const lesson = args => call("ledger_lessons", args);
    await call("ledger_lessons", { op: "add", type: "经验", title: "No evidence" }, true);
    const a = await lesson({ op: "add", type: "经验", kind: "机制", title: "First", source: "index.js:1", scope: "stage", triggers: ["example"] });
    await lesson({ op: "revise", id: a.id, fix: "new fix", reason: "revision" });
    const b = await lesson({ op: "supersede", id: a.id, title: "Second", source: "index.js:2", reason: "correction" });
    assert.deepEqual((await lesson({ op: "list" })).cards.map(c => c.key), [b.id]);
    await lesson({ op: "retire", id: b.id, reason: "obsolete" });
    assert.equal((await lesson({ op: "list" })).count, 0);
    assert.equal((await lesson({ op: "list", includeRetired: true })).count, 2);
    assert.equal((await lesson({ op: "read", key: a.id })).card.v5.status, "superseded");
    await call("ledger_lessons", { op: "rm" }, true);

    const legacy = core.writeCard(root, "decisions", "D2", { title: "Legacy", body: "Before V5" });
    assert.ok(legacy.ok, legacy.error);
    const batch = await call("ledger_migrate", { op: "v5", batchSize: 1 });
    assert.equal(batch.batch[0].key, "D2");
    const updates = [{ key: "D2", kind: "decisions", status: "done", confidence: "verified" }];
    await call("ledger_migrate", { op: "v5_commit", updates, dryRun: true }, true);
    const migrated = await call("ledger_migrate", { op: "v5_commit", updates });
    assert.equal(migrated.appliedCount, 1);
    assert.equal((await call("ledger_status", {})).protocolVersion, 5);
    const rebind = await call("ledger_migrate", { op: "rebind_project", fromProjectId: "0123456789abcdef" });
    assert.equal(rebind.dryRun, true);

    // Phase 1-3: workItem, unified search, Big Memory Map, shared opinions
    const stBeforeWork = await call("ledger_status", {});
    const wi = await call("ledger_write", {
      target: "active",
      ifRevision: stBeforeWork.revision,
      workItem: {
        id: "w-parity-1",
        goal: "跨端稳定事项联调",
        progress: "已完成初版",
        gap: "待全套回归",
        next: "跑测试",
        evidence: "mcp-parity.test.mjs",
        status: "active",
        dependencies: [],
      },
    });
    assert.equal(wi.ok, true);
    const mapOv = await call("ledger_map", { op: "overview" });
    assert.equal(mapOv.ok, true);
    const mapQ = await call("ledger_map", { op: "query", query: "Decision" });
    assert.equal(mapQ.ok, true);
    const mapOff = await call("ledger_map", { op: "curate", curateAction: "render_offline" });
    assert.equal(mapOff.ok, true);
    const opAdd = await call("ledger_opinions", { op: "add", text: "检查 D1 适用范围", targetCard: "D1" });
    assert.equal(opAdd.ok, true);
    const opList = await call("ledger_opinions", { op: "list", status: "open" });
    assert.equal(opList.openCount, 1);
    const unifiedSearch = await call("ledger_search", { query: "Decision", unified: true, evidence: true });
    assert.equal(unifiedSearch.ok, true);
    assert.equal(unifiedSearch.unified, true);

    console.log(`PASS ${platform} v${expectedVersion}: ${models.length} model tools, sessions, hotState, archive, cards, migration, workItem, map, opinions`);
    return models;
  } finally {
    delete process.env[env];
    await client.close();
    await server.close();
  }
}

try {
  const core = await import("@ledger-memory/core");
  const daemon = await exercise(await import("../packages/daemon/src/mcp-factory.js"), core, "codex");
  // 主仓单独检出也可运行；同级存在独立端时，强制比较真实工具清单和 JSON Schema。
  const agy = agySource('mcp/server.js');
  if (agy) {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", agy), "utf8"));
    const standalone = await exercise(await import(agy), core, "antigravity", pkg.version);
    assert.deepEqual(standalone, daemon);
    console.log("PASS identical model schemas and descriptions");
  } else console.log("SKIP standalone MCP: sibling checkout absent");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
