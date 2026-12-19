/**
 * 基础工具、跨平台统一数据目录、进程间文件锁与路径安全守卫（纯 Node.js ESM，零第三方依赖）
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

/**
 * 格式化本地时间为 YYYY-MM-DD HH:mm 或 YYYY-MM-DD HH:mm:ss
 */
export function formatLocalTime(date = new Date(), withSeconds = false) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, "0");
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

/**
 * 格式化“距今多久”中文描述
 */
export function formatTimeAgo(tsMs, nowMs = Date.now()) {
  const diff = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diff < 60) return `${diff} 秒前`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

/** 计算文本的 SHA-256 前 N 位十六进制哈希 */
export function shaHex(text, len = 16) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, len);
}

/** 计算内容的 ETag（与看板 CAS 校验兼容） */
export function computeEtag(text) {
  return `W/"${shaHex(text, 16)}"`;
}

/** FNV-1a 32位哈希，用于快速内容去重 */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** 判断路径是否为任意平台的绝对路径（Windows 盘符、UNC 或 POSIX /） */
export function isAbsoluteAnywhere(p) {
  if (typeof p !== "string" || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}

/** 解析真实路径（若目标尚未创建，则向上回溯最近存在的父目录再拼接剩余段） */
export function resolveRealSafe(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase = fs.realpathSync(cur);
        return path.join(realBase, ...parts);
      } catch {
        // 继续向上查找
      }
    }
  }
}

/** 路径边界真实校验：防止 ../ 或符号链接逃逸出 baseDir */
export function isUnderReal(baseDir, targetPath) {
  const realBase = resolveRealSafe(baseDir);
  const realTarget = resolveRealSafe(targetPath);
  const rel = path.relative(realBase, realTarget);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** 确保目录存在 */
export function ensureDir(dirPath, { mode } = {}) {
  fs.mkdirSync(dirPath, mode !== undefined ? { recursive: true, mode } : { recursive: true });
}

/** 原子写入文件（先写临时文件再 rename，异常必清理临时文件，支持 POSIX mode 权限） */
export function writeFileAtomic(filePath, content, { mode } = {}) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Windows 下若目标文件被短时占用，降级覆盖写并清理临时文件
      fs.writeFileSync(filePath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理失败
      }
    }
    if (mode !== undefined && process.platform !== "win32") {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // 忽略不支持 chmod 的文件系统
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理失败
    }
    throw err;
  }
}

/** 安全读取 JSON 文件，失败返回 fallback */
export function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

/** 安全写入 JSON 文件（原子写，支持 mode 权限） */
export function writeJsonAtomic(filePath, data, opts = {}) {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", opts);
}

/** 安全读取文本文件，不存在返回 null */
export function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * 获取统一中立的 Ledger Memory 全局数据根目录（默认 ~/.ledger-memory/）
 * 优先级：LEDGER_MEMORY_HOME > AGY_LEDGER_DATA_DIR > PLUGIN_DATA > ~/.ledger-memory
 */
export function getLedgerMemoryHome() {
  const fromEnv =
    process.env.LEDGER_MEMORY_HOME ||
    process.env.AGY_LEDGER_DATA_DIR ||
    process.env.PLUGIN_DATA;
  const dir =
    fromEnv && fromEnv.trim()
      ? path.resolve(fromEnv.trim())
      : path.join(os.homedir(), ".ledger-memory");
  ensureDir(dir);
  return dir;
}

/** 向后兼容导出名：供 core 内部各模块共享统一数据目录 */
export function getPluginDataDir() {
  return getLedgerMemoryHome();
}

/** 统一跨平台插件配置备份根目录（~/.ledger-memory/plugin-backups/） */
export function getPluginBackupRoot() {
  const dir = path.join(getLedgerMemoryHome(), "plugin-backups");
  ensureDir(dir);
  return dir;
}

/** 统一跨平台稳定运行时目录（~/.ledger-memory/runtime/<platform>/，免疫 npx 瞬时路径销毁） */
export function getRuntimeRoot(platform = "") {
  const base = path.join(getLedgerMemoryHome(), "runtime");
  const safe = String(platform || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  const dir = safe ? path.join(base, safe) : base;
  ensureDir(dir);
  return dir;
}

/**
 * 返回历史 DSH 与 Antigravity 插件的数据目录路径（仅用于只读发现与项目聚合，绝不越权写回旧宿主私域）
 */
export function getLegacyDataDirs() {
  // 若外部测试设置了隔离家目录，则跳过扫描真实宿主目录，防止污染隔离测试
  if (process.env.LEDGER_MEMORY_ISOLATE_LEGACY === "1") {
    return [];
  }
  const home = os.homedir();
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? path.resolve(process.env.DSH_HOME.trim())
    : path.join(home, ".dsh");
  return [
    {
      platform: "dsh",
      dir: path.join(dshHome, "plugin-data", "dsh-ledger-memory"),
    },
    {
      platform: "antigravity",
      dir: path.join(home, ".gemini", "config", "plugin-data", "agy-ledger-memory"),
    },
  ];
}

/**
 * 跨平台会话隔离键（按 platform + conversationId 隔离，避免多 Agent 串会话态）
 */
export function normalizeSessionKey(conversationId, platform = null) {
  const cid = String(conversationId || "default").trim() || "default";
  if (!platform) return cid;
  const p = String(platform).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return p && !cid.startsWith(`${p}:`) ? `${p}:${cid}` : cid;
}

const SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncSafe(ms) {
  const clamped = Math.max(1, Math.min(200, Math.floor(ms)));
  if (SLEEP_BUF && typeof Atomics?.wait === "function") {
    Atomics.wait(SLEEP_BUF, 0, 0, clamped);
    return;
  }
  const waitUntil = Date.now() + clamped;
  while (Date.now() < waitUntil) {
    // 极端环境回退
  }
}

function tryAcquireLockFile(lockPath, staleMs) {
  try {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, fatal: null };
  } catch (err) {
    if (err?.code !== "EEXIST") {
      return { acquired: false, fatal: err };
    }
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > staleMs) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // 锁已被其他进程释放，下一轮重试
    }
    return { acquired: false, fatal: null };
  }
}

function releaseLockFile(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // 忽略释放失败
  }
}

/**
 * 轻量跨进程文件互斥锁（同步版，默认 fail-closed：超时抛出 LOCK_TIMEOUT，使用 Atomics.wait 零 CPU 空转）
 * @param {string} lockName
 * @param {() => any} fn
 * @param {{ timeoutMs?: number, staleMs?: number, failOpen?: boolean }} [opts]
 */
export function withFileLock(lockName, fn, { timeoutMs = 1500, staleMs = 15000, failOpen = false } = {}) {
  const safeName = String(lockName || "global").replace(/[^a-zA-Z0-9_.-]/g, "_");
  const lockDir = path.join(getLedgerMemoryHome(), ".locks");
  ensureDir(lockDir);
  const lockPath = path.join(lockDir, `${safeName}.lock`);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let fatalErr = null;

  while (Date.now() <= deadline) {
    const attempt = tryAcquireLockFile(lockPath, staleMs);
    if (attempt.acquired) {
      acquired = true;
      break;
    }
    if (attempt.fatal) {
      fatalErr = attempt.fatal;
      break;
    }
    const jitter = 8 + Math.floor(Math.random() * 14);
    sleepSyncSafe(jitter);
  }

  if (!acquired && !failOpen) {
    const err = new Error(
      fatalErr
        ? `文件锁 [${safeName}] 获取异常：${fatalErr.message}`
        : `文件锁 [${safeName}] 获取超时（>${timeoutMs}ms），为防多端竞态覆盖已中止写入，请稍后重试。`
    );
    err.code = "LOCK_TIMEOUT";
    throw err;
  }

  try {
    return fn();
  } finally {
    if (acquired) releaseLockFile(lockPath);
  }
}

/**
 * 异步非阻塞跨进程文件互斥锁（供 Daemon HTTP/MCP 路径使用，采用指数退避 setTimeout 绝不冻结事件循环）
 * @param {string} lockName
 * @param {() => Promise<any> | any} fn
 * @param {{ timeoutMs?: number, staleMs?: number, failOpen?: boolean }} [opts]
 */
export async function withFileLockAsync(lockName, fn, { timeoutMs = 2000, staleMs = 15000, failOpen = false } = {}) {
  const safeName = String(lockName || "global").replace(/[^a-zA-Z0-9_.-]/g, "_");
  const lockDir = path.join(getLedgerMemoryHome(), ".locks");
  ensureDir(lockDir);
  const lockPath = path.join(lockDir, `${safeName}.lock`);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let fatalErr = null;
  let delay = 10;

  while (Date.now() <= deadline) {
    const attempt = tryAcquireLockFile(lockPath, staleMs);
    if (attempt.acquired) {
      acquired = true;
      break;
    }
    if (attempt.fatal) {
      fatalErr = attempt.fatal;
      break;
    }
    const jitter = Math.floor(Math.random() * 12);
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay + jitter, 80)));
    delay = Math.min(delay * 2, 60);
  }

  if (!acquired && !failOpen) {
    const err = new Error(
      fatalErr
        ? `异步文件锁 [${safeName}] 获取异常：${fatalErr.message}`
        : `异步文件锁 [${safeName}] 获取超时（>${timeoutMs}ms），为防多端竞态覆盖已中止写入，请稍后重试。`
    );
    err.code = "LOCK_TIMEOUT";
    throw err;
  }

  try {
    return await fn();
  } finally {
    if (acquired) releaseLockFile(lockPath);
  }
}

/** 规范化路径用于跨平台比较（Windows 盘符统一小写 + 正斜杠） */
export function normalizePathKey(p) {
  const resolved = resolveRealSafe(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Synchronous only. A block archive calls writeActiveLedger inside the same transaction.
const activeWriters = new Set();
export function withProjectWriter(root, fn) {
  const key = `writer-${shaHex(normalizePathKey(root))}`;
  if (activeWriters.has(key)) return fn();
  return withFileLock(key, () => {
    activeWriters.add(key);
    try { return fn(); } finally { activeWriters.delete(key); }
  }, { timeoutMs: 5000, staleMs: 120000 });
}

/** 统计文本行数 */
export function countLines(text) {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

/** 计算指定日期属于当月第几周（week1..week5） */
export function getArchiveSubdir(date = new Date(), mode = "month") {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  if (mode === "iso") {
    const tmp = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = tmp.getUTCDay() || 7;
    tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
    return `${y}-${m}/week${weekNo}`;
  }
  const weekOfMonth = Math.ceil(date.getDate() / 7);
  return `${y}-${m}/week${weekOfMonth}`;
}
