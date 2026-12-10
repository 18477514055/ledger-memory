/**
 * 跨平台工具使用流水与实时审计中心（~/.ledger-memory/tool-usage.jsonl）
 *
 * - 只追加 JSONL（超过 4 MiB 自动轮转为 tool-usage.prev.jsonl，永不无限膨胀）
 * - 同时承接：MCP 工具调用（23+ 工具）、各平台 Hook 拦截（原则防线 / Stop 追回 / 报错）
 * - 支持按 platform / projectRoot / tool / onlyBlocked / query 检索、统计排行与 CSV/JSON 导出
 */
import fs from "node:fs";
import path from "node:path";
import { formatLocalTime, getLedgerMemoryHome, ensureDir, withFileLock } from "@ledger-memory/core";

const MAX_BYTES = 4 * 1024 * 1024;
let auditCache = { filePath: "", mtimeMs: -1, size: -1, parsed: [] };

export function toolUsageLogPath() {
  return path.join(getLedgerMemoryHome(), "tool-usage.jsonl");
}

function rotateIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= MAX_BYTES) return;
    withFileLock(
      "audit-log-rotate",
      () => {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_BYTES) {
          const prev = filePath.replace(/\.jsonl$/, ".prev.jsonl");
          try {
            if (fs.existsSync(prev)) fs.unlinkSync(prev);
          } catch {
            // 忽略
          }
          fs.renameSync(filePath, prev);
          auditCache = { filePath: "", mtimeMs: -1, size: -1, parsed: [] };
        }
      },
      { timeoutMs: 250, failOpen: true }
    );
  } catch {
    // 忽略轮转异常
  }
}

/** 追加一条工具或 Hook 审计记录（全程吞错，绝不拖慢主流程） */
export function recordToolUsage({
  platform = "generic",
  source = "mcp",
  tool = "unknown",
  conversationId = null,
  projectRoot = null,
  durationMs = 0,
  ok = true,
  blocked = false,
  error = null,
  summary = "",
} = {}) {
  try {
    const filePath = toolUsageLogPath();
    ensureDir(path.dirname(filePath));
    rotateIfNeeded(filePath);
    const now = Date.now();
    const record = {
      ts: now,
      time: formatLocalTime(now, true),
      platform: String(platform || "generic").toLowerCase(),
      source,
      tool: String(tool || "unknown"),
      conversationId: conversationId ? String(conversationId).slice(0, 48) : null,
      projectRoot: projectRoot ? String(projectRoot) : null,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      ok: Boolean(ok),
      blocked: Boolean(blocked),
      error: error ? String(error).slice(0, 260) : null,
      summary: summary ? String(summary).slice(0, 240) : "",
    };
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");
    return record;
  } catch {
    return null;
  }
}

/** 读取并筛选工具使用流水 + 聚合统计 */
export function queryToolUsage({
  platform = "",
  projectRoot = "",
  query = "",
  onlyBlocked = false,
  limit = 120,
} = {}) {
  const filePath = toolUsageLogPath();
  if (!fs.existsSync(filePath)) {
    return {
      ok: true,
      total: 0,
      items: [],
      stats: { byPlatform: {}, byTool: {}, blockedCount: 0, errorCount: 0 },
    };
  }
  const st = fs.statSync(filePath);
  let all;
  if (auditCache.filePath === filePath && auditCache.mtimeMs === st.mtimeMs && auditCache.size === st.size) {
    all = auditCache.parsed;
  } else {
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    all = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        all.push(JSON.parse(lines[i]));
      } catch {
        // 跳过损坏行
      }
    }
    auditCache = { filePath, mtimeMs: st.mtimeMs, size: st.size, parsed: all };
  }

  const byPlatform = {};
  const byTool = {};
  let blockedCount = 0;
  let errorCount = 0;

  for (const r of all) {
    byPlatform[r.platform] = (byPlatform[r.platform] || 0) + 1;
    byTool[r.tool] = (byTool[r.tool] || 0) + 1;
    if (r.blocked) blockedCount++;
    if (!r.ok) errorCount++;
  }

  const qLower = String(query || "").trim().toLowerCase();
  const pLower = String(platform || "").trim().toLowerCase();
  const rootNorm = String(projectRoot || "").trim().toLowerCase().replace(/\\/g, "/");

  const filtered = all.filter((r) => {
    if (pLower && r.platform !== pLower) return false;
    if (onlyBlocked && !r.blocked && r.ok) return false;
    if (rootNorm) {
      const rr = String(r.projectRoot || "").toLowerCase().replace(/\\/g, "/");
      if (!rr.includes(rootNorm)) return false;
    }
    if (qLower) {
      const hay = `${r.tool} ${r.platform} ${r.summary || ""} ${r.error || ""} ${r.projectRoot || ""}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const cap = Math.max(1, Math.min(500, Number(limit) || 120));
  return {
    ok: true,
    total: filtered.length,
    totalAll: all.length,
    items: filtered.slice(0, cap),
    stats: {
      byPlatform,
      byTool: Object.fromEntries(Object.entries(byTool).sort((a, b) => b[1] - a[1]).slice(0, 12)),
      blockedCount,
      errorCount,
    },
  };
}

/** 导出工具流水为 CSV 文本（含防 Excel/WPS 公式注入转义） */
export function exportToolUsageCsv(filter = {}) {
  const res = queryToolUsage({ ...filter, limit: 500 });
  const esc = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = "时间,平台,来源,工具/事件,项目路径,耗时(ms),状态,拦截,摘要,错误";
  const rows = res.items.map((r) =>
    [
      r.time,
      r.platform,
      r.source,
      r.tool,
      r.projectRoot || "",
      r.durationMs,
      r.ok ? "OK" : "ERR",
      r.blocked ? "BLOCKED" : "",
      r.summary || "",
      r.error || "",
    ]
      .map(esc)
      .join(",")
  );
  return [header, ...rows].join("\n");
}
