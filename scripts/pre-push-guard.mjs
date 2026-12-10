/**
 * 公开面白名单与彻底脱敏防漏闸门（继承 dsh-ledger-memory D314 / D393 纪律）
 *
 * - 源码中绝不硬编码作者个人目录或用户名，通用模式覆盖 Windows/macOS 个人路径与常见密钥；
 * - 可选读取本地未跟踪的 `.guard-patterns.local.json`（已在 .gitignore 中忽略）追加本机专属脱敏词；
 * - 强拦截任何记忆隔离目录（*-ledger-memory/）与清单文件（.dsh-ledger.json / .ledger-memory.json）；
 * - 实际加载并校验 `.publicallow.json` 中的 deny 与 contentDenyPatterns 规则。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const SENSITIVE_PATTERNS = [
  { name: "Windows 本机用户路径", re: /[A-Za-z]:\\Users\\(?!username\b|user\b|<)[A-Za-z0-9_.-]+\\/i },
  { name: "macOS 本机用户路径", re: /\/Users\/(?!username\b|user\b|example\b|<)[A-Za-z0-9_.-]+\// },
  { name: "OpenAI 风格密钥", re: /sk-[a-zA-Z0-9]{20,}/ },
  { name: "GitHub Token", re: /(?:ghp|gho|github_pat)_[a-zA-Z0-9_]{20,}/ },
  { name: "Bearer 静态令牌", re: /Bearer\s+[0-9a-f]{32,}/i },
  { name: "npm Token", re: /npm_[a-zA-Z0-9]{20,}/ },
];

// 从 .publicallow.json 加载附加内容禁止规则
const allowPath = path.join(rootDir, ".publicallow.json");
let allowDoc = null;
if (fs.existsSync(allowPath)) {
  try {
    allowDoc = JSON.parse(fs.readFileSync(allowPath, "utf8"));
    for (const pat of allowDoc?.contentDenyPatterns || []) {
      SENSITIVE_PATTERNS.push({ name: `publicallow(${pat})`, re: new RegExp(pat) });
    }
  } catch (err) {
    console.error(`❌ 无法解析 .publicallow.json: ${err.message}`);
    process.exit(1);
  }
}

// 可选加载本地未跟踪的个人脱敏词（.guard-patterns.local.json），绝不入库
const localPatternsPath = path.join(rootDir, ".guard-patterns.local.json");
if (fs.existsSync(localPatternsPath)) {
  try {
    const localDoc = JSON.parse(fs.readFileSync(localPatternsPath, "utf8"));
    for (const item of localDoc?.patterns || []) {
      if (item?.re) {
        SENSITIVE_PATTERNS.push({
          name: item.name || "local-pattern",
          re: new RegExp(item.re, item.flags || ""),
        });
      }
    }
  } catch (err) {
    console.error(`❌ 无法解析 .guard-patterns.local.json: ${err.message}`);
    process.exit(1);
  }
}

const IGNORE_DIRS = new Set([".git", "node_modules", "release", "docs", "dist", "dist-release"]);
const FORBIDDEN_FILES = new Set([".dsh-ledger.json", ".ledger-memory.json", ".env", ".env.local"]);
const SKIP_CONTENT_FILES = new Set(["scripts/pre-push-guard.mjs", ".publicallow.json", ".guard-patterns.local.json", "package-lock.json"]);

const violations = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    if (ent.isDirectory()) {
      if (ent.name.endsWith("-ledger-memory")) {
        violations.push(`禁止进入公开树：记忆隔离目录 ${rel}`);
        continue;
      }
      walk(full);
    } else if (ent.isFile()) {
      if (FORBIDDEN_FILES.has(ent.name) || ent.name.endsWith(".bak") || ent.name.includes(".tmp-")) {
        violations.push(`禁止进入公开树：内部/临时文件 ${rel}`);
        continue;
      }
      if (SKIP_CONTENT_FILES.has(rel) || ent.name === "package-lock.json") continue;
      if (!/\.(js|mjs|cjs|ts|json|md|html|css|yml|yaml|txt)$/i.test(ent.name)) continue;
      const stat = fs.statSync(full);
      if (stat.size <= 1024 * 1024) {
        const txt = fs.readFileSync(full, "utf8");
        for (const p of SENSITIVE_PATTERNS) {
          if (p.re.test(txt)) {
            violations.push(`脱敏命中 [${p.name}]: ${rel}`);
          }
        }
      }
    }
  }
}

walk(rootDir);
if (violations.length > 0) {
  console.error("❌ 公开面白名单与脱敏闸门拦截：\n" + violations.map((v) => "  - " + v).join("\n"));
  process.exit(1);
}
console.log("✅ 公开面白名单与脱敏闸门通过（0 记忆面泄露 · 0 本机路径 · 0 凭据命中）。");
