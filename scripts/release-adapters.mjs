#!/usr/bin/env node
/**
 * 单一真源适配器打包与发布脚本（codex-ledger-memory / pi-ledger-memory / opencode-ledger-memory）
 *
 * 所有对外文档与配置均以主仓 `adapters/<target>/` 为唯一真源：
 *   - adapters/codex/{README.md, SKILL.md, package.json, hook-dispatch.mjs, standalone-installer.mjs}
 *   - adapters/pi/{README.md, index.ts, package.json, standalone-installer.mjs}
 *   - adapters/opencode/{README.md, SKILL.md, package.json, plugin.mjs, standalone-installer.mjs}
 *
 * 用法（默认仅预演：构建 + 脱敏扫描 + 冒烟测试 + npm publish --dry-run，绝不自动推送）：
 *   node scripts/release-adapters.mjs all
 *   node scripts/release-adapters.mjs codex --push-github --publish-npm
 *   node scripts/release-adapters.mjs pi --push-github --publish-npm
 *   node scripts/release-adapters.mjs opencode --push-github --publish-npm
 *   node scripts/release-adapters.mjs all --push-github --publish-npm --notes="同步新版 README"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MONO_ROOT = path.resolve(__dirname, "..");
const OUT_BASE = path.join(MONO_ROOT, "dist-release");
const IS_WIN = process.platform === "win32";
const NPM_BIN = IS_WIN ? "npm.cmd" : "npm";

const args = process.argv.slice(2);
const targetArg = args.find((a) => !a.startsWith("--")) || "all";
const PUSH_GITHUB = args.includes("--push-github");
const PUBLISH_NPM = args.includes("--publish-npm");
const SOURCE_ONLY = args.includes("--source-only");
if (SOURCE_ONLY && (PUSH_GITHUB || PUBLISH_NPM)) throw Error('--source-only is build-only; do not combine with release flags');
const notesArg = args.find((a) => a.startsWith("--notes="));
const CUSTOM_NOTES = notesArg ? notesArg.slice("--notes=".length) : "";

const TARGETS = targetArg === "all" ? ["codex", "pi", "opencode"] : [targetArg];
for (const t of TARGETS) {
  if (t !== "codex" && t !== "pi" && t !== "opencode") {
    console.error(`❌ 未知目标 "${t}"，仅支持：codex | pi | opencode | all`);
    process.exit(1);
  }
}

function loadEsbuild() {
  const candidates = [
    process.env.ESBUILD_PATH,
    path.join(MONO_ROOT, "package.json"),
    process.env.AGY_REPO_DIR ? path.join(process.env.AGY_REPO_DIR, "package.json") : null,
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const req = createRequire(fs.statSync(c).isDirectory() ? path.join(c, "package.json") : c);
      return req("esbuild");
    } catch {
      // 尝试下一个候选
    }
  }
  console.error("❌ 未找到 esbuild。请在主仓运行 `npm install -D esbuild` 或设置环境变量 ESBUILD_PATH。");
  process.exit(1);
}

function resolveNpmUserConfig() {
  if (process.env.NPM_CONFIG_USERCONFIG && fs.existsSync(process.env.NPM_CONFIG_USERCONFIG)) {
    return process.env.NPM_CONFIG_USERCONFIG;
  }
  if (IS_WIN && process.env.LOCALAPPDATA) {
    const uploaderRc = path.join(process.env.LOCALAPPDATA, "dsh-plugin-uploader", "npmrc");
    if (fs.existsSync(uploaderRc)) return uploaderRc;
  }
  return "";
}

function runCmd(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    shell: IS_WIN && cmd === "npm.cmd",
    ...opts,
  });
  if (res.status !== 0) {
    console.error(`❌ 命令失败: ${cmd} ${cmdArgs.join(" ")}`);
    if (res.stdout) process.stderr.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(res.status || 1);
  }
  return res.stdout || "";
}

const SENSITIVE_PATTERNS = [
  { name: "Windows 本机用户目录路径", re: /C:\\Users\\[A-Za-z0-9_.-]+/i },
  { name: "OpenAI 风格密钥", re: /sk-[a-zA-Z0-9]{20,}/ },
  { name: "GitHub Token", re: /(?:ghp|gho)_[a-zA-Z0-9]{20,}/ },
  { name: "Bearer 静态令牌", re: /Bearer\s+[0-9a-f]{32,}/i },
];

function sanitizeScan(dir) {
  const hits = [];
  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(cur, ent.name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        if (ent.name.endsWith("-ledger-memory")) hits.push(`记忆目录禁止发布: ${rel}`);
        else walk(full);
      } else if (ent.isFile() && /\.(js|mjs|cjs|ts|json|md|yml|yaml|txt)$/i.test(ent.name)) {
        const txt = fs.readFileSync(full, "utf8");
        for (const p of SENSITIVE_PATTERNS) {
          if (p.re.test(txt)) hits.push(`[${p.name}] ${rel}`);
        }
      }
    }
  }
  walk(dir);
  if (hits.length > 0) {
    console.error("❌ 脱敏扫描未通过：\n" + hits.map((h) => "  - " + h).join("\n"));
    process.exit(1);
  }
  console.log("  ✅ 脱敏扫描通过（0 本地路径 · 0 记忆目录 · 0 凭据）");
}

const BANNER_CJS_SHIM = `import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);`;

async function buildAdapter(esbuild, target) {
  const adapterSrc = path.join(MONO_ROOT, "adapters", target);
  const pkgJsonPath = path.join(adapterSrc, "package.json");
  const readmePath = path.join(adapterSrc, "README.md");
  const installerPath = path.join(adapterSrc, "standalone-installer.mjs");
  const pkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const outDir = path.join(OUT_BASE, pkgMeta.name);

  if (!fs.existsSync(readmePath)) {
    console.error(`❌ 缺少真源 README：${readmePath}`);
    process.exit(1);
  }

  console.log(`\n═══ 构建 ${pkgMeta.name}@${pkgMeta.version}（真源：adapters/${target}/）═══`);
  if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "bin"), { recursive: true });

  fs.copyFileSync(pkgJsonPath, path.join(outDir, "package.json"));
  fs.copyFileSync(readmePath, path.join(outDir, "README.md"));
  fs.copyFileSync(path.join(MONO_ROOT, "LICENSE"), path.join(outDir, "LICENSE"));
  fs.writeFileSync(
    path.join(outDir, ".gitignore"),
    "node_modules/\n*.log\n*-ledger-memory/\n.dsh-ledger.json\n.ledger-memory.json\n",
    "utf8"
  );

  if (target === "codex") {
    fs.copyFileSync(path.join(adapterSrc, "SKILL.md"), path.join(outDir, "SKILL.md"));
    fs.copyFileSync(installerPath, path.join(outDir, "bin", "install-codex.mjs"));

    await esbuild.build({
      entryPoints: [path.join(MONO_ROOT, "packages/daemon/bin/ledger-stdio-bridge.mjs")],
      outfile: path.join(outDir, "dist/mcp-bridge.mjs"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      treeShaking: true,
      banner: { js: BANNER_CJS_SHIM },
      nodePaths: [path.join(MONO_ROOT, "node_modules")],
    });
    await esbuild.build({
      entryPoints: [path.join(adapterSrc, "hook-dispatch.mjs")],
      outfile: path.join(outDir, "dist/hook-dispatch.mjs"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      treeShaking: true,
      banner: { js: BANNER_CJS_SHIM },
      nodePaths: [path.join(MONO_ROOT, "node_modules")],
    });

    // 冒烟 1：PreToolUse 写 PRINCIPLES.md 必须 exit code 2
    const hookRes = spawnSync(process.execPath, [path.join(outDir, "dist/hook-dispatch.mjs"), "--event=PreToolUse"], {
      input: JSON.stringify({ tool_name: "write_file", tool_input: { path: "proj-ledger-memory/PRINCIPLES.md" } }),
      encoding: "utf8",
      env: { ...process.env, LEDGER_NO_DAEMON_BRIDGE: "1" },
    });
    if (hookRes.status !== 2) {
      console.error(`❌ Codex PreToolUse 冒烟失败：期望退出码 2，实测 ${hookRes.status}`);
      process.exit(1);
    }

    // 冒烟 2：MCP Stdio tools/list 必须 >= 25 且含 ledger_map / ledger_opinions
    const mcpInput = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1.0.0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ].join("\n") + "\n";
    const mcpRes = spawnSync(process.execPath, [path.join(outDir, "dist/mcp-bridge.mjs")], {
      input: mcpInput,
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, LEDGER_NO_AUTO_DAEMON: "1", LEDGER_PLATFORM: "codex" },
    });
    const toolsLine = (mcpRes.stdout || "").split(/\r?\n/).find((l) => l.includes('"id":2'));
    const toolNames = toolsLine ? (JSON.parse(toolsLine)?.result?.tools || []).map((t) => t.name) : [];
    const toolCount = toolNames.length;
    if (toolCount < 25 || !toolNames.includes("ledger_map") || !toolNames.includes("ledger_opinions")) {
      console.error(`❌ Codex MCP 冒烟失败：期望暴露 >= 25 个标准模型工具且含 ledger_map/ledger_opinions，实测 ${toolCount}`);
      process.exit(1);
    }
    if (toolNames.includes("app_principles_decide") || !toolNames.includes("ledger_principles_access")) {
      console.error("❌ Codex MCP 工具裁剪异常：应移除 app_principles_decide 并保留 ledger_principles_access");
      process.exit(1);
    }
    console.log(`  ✅ Codex 冒烟通过（PreToolUse exit=2 · MCP 标准工具=${toolCount}，含 ledger_map/ledger_opinions）`);
  } else if (target === "pi") {
    fs.mkdirSync(path.join(outDir, "ext"), { recursive: true });
    fs.copyFileSync(path.join(adapterSrc, "index.ts"), path.join(outDir, "ext", "index.ts"));
    fs.copyFileSync(installerPath, path.join(outDir, "bin", "install-pi.mjs"));

    await esbuild.build({
      entryPoints: [path.join(MONO_ROOT, "packages/core/src/index.js")],
      outfile: path.join(outDir, "dist/ledger-core.mjs"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      treeShaking: true,
    });

    // 冒烟：导入打包后的 ledger-core.mjs
    const mod = await import(pathToFileURL(path.join(outDir, "dist/ledger-core.mjs")).href);
    if (
      typeof mod.getProjectStatus !== "function" ||
      typeof mod.writeActiveLedger !== "function" ||
      typeof mod.runLedgerMapTool !== "function" ||
      typeof mod.runLedgerOpinionsTool !== "function"
    ) {
      console.error("❌ Pi 核心包导出不完整");
      process.exit(1);
    }
    console.log("  ✅ Pi 核心包冒烟通过（ledger-core.mjs 导出完整，含大记忆地图）");
  } else if (target === "opencode") {
    fs.mkdirSync(path.join(outDir, "plugin"), { recursive: true });
    fs.copyFileSync(path.join(adapterSrc, "SKILL.md"), path.join(outDir, "SKILL.md"));
    fs.copyFileSync(installerPath, path.join(outDir, "bin", "install-opencode.mjs"));
    fs.copyFileSync(path.join(adapterSrc, "plugin.mjs"), path.join(outDir, "plugin", "opencode-plugin.mjs"));

    await esbuild.build({
      entryPoints: [path.join(MONO_ROOT, "packages/daemon/bin/ledger-stdio-bridge.mjs")],
      outfile: path.join(outDir, "dist/mcp-bridge.mjs"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      treeShaking: true,
      banner: { js: BANNER_CJS_SHIM },
      nodePaths: [path.join(MONO_ROOT, "node_modules")],
    });
    await esbuild.build({
      entryPoints: [path.join(adapterSrc, "plugin.mjs")],
      outfile: path.join(outDir, "dist/opencode-plugin.mjs"),
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      treeShaking: true,
      banner: { js: BANNER_CJS_SHIM },
      nodePaths: [path.join(MONO_ROOT, "node_modules")],
    });

    // 冒烟 1：导入打包后的 opencode-plugin.mjs，验证 tool.execute.before 拦截写 PRINCIPLES.md
    const smokeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-oc-smoke-"));
    const prevBridge = process.env.LEDGER_NO_DAEMON_BRIDGE;
    const prevHome = process.env.LEDGER_MEMORY_HOME;
    try {
      process.env.LEDGER_NO_DAEMON_BRIDGE = "1";
      process.env.LEDGER_MEMORY_HOME = path.join(smokeTmp, "home");
      const pluginMod = await import(pathToFileURL(path.join(outDir, "dist/opencode-plugin.mjs")).href);
      if (typeof pluginMod.default !== "function" || typeof pluginMod.LedgerMemoryPlugin !== "function") {
        console.error("❌ OpenCode 插件导出缺失（需 default 与 LedgerMemoryPlugin）");
        process.exit(1);
      }
      const hooks = await pluginMod.default({ directory: smokeTmp });
      let blocked = false;
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: "smoke-oc", callID: "c1" },
          { args: { path: path.join(smokeTmp, "proj-ledger-memory", "PRINCIPLES.md"), content: "bad" } }
        );
      } catch (e) {
        if (/PRINCIPLES|安全防线/i.test(String(e?.message || e))) blocked = true;
      }
      if (!blocked) {
        console.error("❌ OpenCode tool.execute.before 冒烟失败：未拦截 PRINCIPLES.md 写入");
        process.exit(1);
      }
    } finally {
      if (prevBridge === undefined) delete process.env.LEDGER_NO_DAEMON_BRIDGE;
      else process.env.LEDGER_NO_DAEMON_BRIDGE = prevBridge;
      if (prevHome === undefined) delete process.env.LEDGER_MEMORY_HOME;
      else process.env.LEDGER_MEMORY_HOME = prevHome;
      fs.rmSync(smokeTmp, { recursive: true, force: true });
    }

    // 冒烟 2：MCP Stdio tools/list 必须 >= 25 且含 ledger_map / ledger_opinions
    const mcpInput = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke-opencode", version: "1.0.0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ].join("\n") + "\n";
    const mcpRes = spawnSync(process.execPath, [path.join(outDir, "dist/mcp-bridge.mjs")], {
      input: mcpInput,
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, LEDGER_NO_AUTO_DAEMON: "1", LEDGER_PLATFORM: "opencode" },
    });
    const toolsLine = (mcpRes.stdout || "").split(/\r?\n/).find((l) => l.includes('"id":2'));
    const toolNames = toolsLine ? (JSON.parse(toolsLine)?.result?.tools || []).map((t) => t.name) : [];
    const toolCount = toolNames.length;
    if (toolCount < 25 || !toolNames.includes("ledger_map") || !toolNames.includes("ledger_opinions")) {
      console.error(`❌ OpenCode MCP 冒烟失败：期望暴露 >= 25 个标准模型工具且含 ledger_map/ledger_opinions，实测 ${toolCount}`);
      process.exit(1);
    }
    if (toolNames.includes("app_principles_decide") || !toolNames.includes("ledger_principles_access")) {
      console.error("❌ OpenCode MCP 工具裁剪异常：应移除 app_principles_decide 并保留 ledger_principles_access");
      process.exit(1);
    }
    console.log(`  ✅ OpenCode 冒烟通过（tool.execute.before 拦截成功 · MCP 标准工具=${toolCount}，含 ledger_map/ledger_opinions）`);
  }

  sanitizeScan(outDir);

  // 验证 README 字节数与真源严格一致
  const srcBytes = fs.statSync(readmePath).size;
  const outBytes = fs.statSync(path.join(outDir, "README.md")).size;
  if (srcBytes !== outBytes) {
    console.error(`❌ README 字节不一致：真源 ${srcBytes} B vs 产物 ${outBytes} B`);
    process.exit(1);
  }
  console.log(`  ✅ README 单一真源核对通过（${outBytes} B，与 adapters/${target}/README.md 逐字节一致）`);

  // npm pack --dry-run 产物结构断言（防止缺 bin/dist/ext 文件发布事故）
  const packOut = runCmd(NPM_BIN, ["pack", "--dry-run", "--json"], { cwd: outDir });
  const packInfo = JSON.parse(packOut);
  const packedPaths = new Set((packInfo?.[0]?.files || []).map((f) => f.path));
  const mustHave =
    target === "codex"
      ? ["README.md", "LICENSE", "SKILL.md", "bin/install-codex.mjs", "dist/mcp-bridge.mjs", "dist/hook-dispatch.mjs"]
      : target === "opencode"
        ? ["README.md", "LICENSE", "SKILL.md", "bin/install-opencode.mjs", "plugin/opencode-plugin.mjs", "dist/mcp-bridge.mjs", "dist/opencode-plugin.mjs"]
        : ["README.md", "LICENSE", "bin/install-pi.mjs", "ext/index.ts", "dist/ledger-core.mjs"];
  const missing = mustHave.filter((f) => !packedPaths.has(f));
  if (missing.length > 0) {
    console.error(`❌ npm pack 产物缺失必选文件：${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`  ✅ npm pack 产物结构断言通过（${packedPaths.size} 个文件，必选文件齐全）`);

  if (SOURCE_ONLY) return { target, pkgMeta, outDir };
  // npm publish --dry-run 校验包白名单与 bin 规范
  runCmd(NPM_BIN, ["publish", "--dry-run"], { cwd: outDir });
  console.log(`  ✅ npm publish --dry-run 通过（目录：${path.relative(MONO_ROOT, outDir)}）`);

  return { target, pkgMeta, outDir };
}

function pushToGithub({ pkgMeta, outDir }) {
  const repoSlug = `18477514055/${pkgMeta.name}`;
  const repoUrl = `https://github.com/${repoSlug}.git`;
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), `sync-${pkgMeta.name}-`));
  try {
    console.log(`  → 同步至 GitHub 仓库 ${repoSlug}（保留历史快进提交）...`);
    runCmd("git", ["clone", "--depth", "1", repoUrl, tmpGit]);

    // 清理旧工作树文件（保留 .git）
    for (const ent of fs.readdirSync(tmpGit)) {
      if (ent === ".git") continue;
      fs.rmSync(path.join(tmpGit, ent), { recursive: true, force: true });
    }
    // 铺入新产物
    for (const ent of fs.readdirSync(outDir)) {
      if (ent === ".git") continue;
      fs.cpSync(path.join(outDir, ent), path.join(tmpGit, ent), { recursive: true });
    }

    runCmd("git", ["add", "-A"], { cwd: tmpGit });
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: tmpGit, encoding: "utf8" }).trim();
    if (!status) {
      console.log(`  ℹ️ ${repoSlug} 工作树无差异，跳过提交`);
    } else {
      const msg = CUSTOM_NOTES
        ? `release(v${pkgMeta.version}): ${CUSTOM_NOTES}`
        : `release(v${pkgMeta.version}): 从主仓 adapters 单一真源同步构建与新版 README`;
      runCmd("git", ["commit", "-m", msg], { cwd: tmpGit });
      runCmd("git", ["push", "origin", "main"], { cwd: tmpGit });
      console.log(`  ✅ 已推送 ${repoSlug} main`);
    }

    const tagName = `v${pkgMeta.version}`;
    const existingTag = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tagName}`], {
      cwd: tmpGit,
      encoding: "utf8",
    }).trim();
    if (!existingTag) {
      runCmd("git", ["tag", tagName], { cwd: tmpGit });
      runCmd("git", ["push", "origin", tagName], { cwd: tmpGit });
      const notes =
        CUSTOM_NOTES ||
        `从主仓 \`adapters/\` 单一真源同步构建与新版 README（${pkgMeta.name}@${pkgMeta.version}）。`;
      runCmd(
        "gh",
        ["release", "create", tagName, "--repo", repoSlug, "--title", `${tagName} — ${pkgMeta.name}`, "--notes", notes],
        { cwd: tmpGit }
      );
      console.log(`  ✅ 已创建 GitHub Release ${repoSlug}@${tagName}`);
    } else {
      console.log(`  ℹ️ Tag ${tagName} 已存在于 ${repoSlug}，跳过新建 Release`);
    }
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
}

function publishToNpm({ pkgMeta, outDir }) {
  const userConfig = resolveNpmUserConfig();
  const publishArgs = ["publish"];
  if (userConfig) publishArgs.push("--userconfig", userConfig);
  console.log(`  → 发布 ${pkgMeta.name}@${pkgMeta.version} 至 npm...`);
  const out = runCmd(NPM_BIN, publishArgs, { cwd: outDir });
  const tail = out.trim().split(/\r?\n/).slice(-3).join("\n");
  console.log(`  ✅ npm 发布完成：\n${tail}`);
}

const esbuild = loadEsbuild();
const builtList = [];
for (const t of TARGETS) {
  builtList.push(await buildAdapter(esbuild, t));
}

if (SOURCE_ONLY) {
  console.log('Source trees ready; no tag, release, push or npm publish.');
  process.exit(0);
}
if (!PUSH_GITHUB && !PUBLISH_NPM) {
  console.log("\n🏁 预演模式结束（未推送 GitHub、未发布 npm）。如需正式发布请追加 --push-github 和/或 --publish-npm。");
  process.exit(0);
}

for (const item of builtList) {
  if (PUSH_GITHUB) pushToGithub(item);
  if (PUBLISH_NPM) publishToNpm(item);
}
console.log("\n🎉 全部目标处理完毕。");
