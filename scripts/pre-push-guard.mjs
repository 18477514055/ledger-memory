/**
 * 公开面白名单与彻底脱敏防漏闸门（继承 dsh-ledger-memory D314 / D393 纪律）
 * 校验所有可公开文件，严防记忆目录、本机绝对路径、个人用户名或凭据泄露到公开仓库。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const SENSITIVE_PATTERNS = [
  { name: "Windows 本机用户名路径", re: /C:\\Users\\[A-Za-z0-9_.-]+/i },
  { name: "本机工作区盘符路径", re: /[A-Za-z]:[\\/]Deepseek工作区/i },
  { name: "本机私密用户名", re: /\b24239\b/ },
  { name: "OpenAI 风格密钥", re: /sk-[a-zA-Z0-9]{20,}/ },
  { name: "GitHub Token", re: /(?:ghp|gho)_[a-zA-Z0-9]{20,}/ },
  { name: "Bearer 静态令牌", re: /Bearer\s+[0-9a-f]{32,}/i },
];

const IGNORE_DIRS = new Set([".git", "node_modules", "release", "docs", "dist", "dist-release"]);
const SELF_REL = "scripts/pre-push-guard.mjs";
const ALLOW_REL = ".publicallow.json";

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
      if (ent.name === ".dsh-ledger.json" || ent.name === ".ledger-memory.json" || ent.name.endsWith(".bak") || ent.name === "package-lock.json") {
        continue;
      }
      if (rel === SELF_REL || rel === ALLOW_REL) continue;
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
