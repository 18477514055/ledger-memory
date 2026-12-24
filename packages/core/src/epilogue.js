/**
 * 选择性尾置自检钩子（完全对齐原 DSH lib/epilogue.js）
 *
 * 原则：
 * 1. 只扫描本回合用户真实输入（绝不扫描插件自己注入的文本，防自激循环）
 * 2. 四类高危触发信号：
 *    - correction（用户质疑/纠正/核实）
 *    - threshold（阈值/数字/口径核对，中文正则禁用 \b）
 *    - precedent（历史决策/为什么这么定/改架构）
 *    - compaction（刚刚发生压缩后的第一拍）
 * 3. 本回合已调用过任意 MEMORY_QUERY_TOOLS 即静默
 * 4. 同一回合最多触发一次，硬上限 EPILOGUE_MAX_CHARS = 420 字符
 * 5. 独立于常规注入去重，直接尾置追加在 PreInvocation 末尾
 */

export const EPILOGUE_MAX_CHARS = 420;

/** 本回合调过其中任意工具，即视为模型已主动回查记忆，尾钩静默 */
export const MEMORY_QUERY_TOOLS = new Set([
  "ledger_search",
  "ledger_read",
  "ledger_recall",
  "ledger_log",
  "ledger_extension",
  "ledger_goals",
  "ledger_lessons",
  "ledger_status",
  "ledger_map",
  "ledger_opinions",
]);

export const EPILOGUE_TRIGGERS = {
  correction: {
    id: "correction",
    label: "质疑/纠正",
    re: /(?:不对|错了|搞错了|说错了|不是这样|你确定|核实|查证|再查一下|有误|偏差|改口|前后矛盾|凭印象|瞎猜|编造)/i,
    hint: "用户质疑或要求核实：先用 `ledger_search` / `ledger_read` 读原件，不要凭印象辩解。",
  },
  threshold: {
    id: "threshold",
    label: "阈值/口径",
    re: /(?:阈值|上限|下限|比例|水位|默认(?:值|配置)?|多少|几[个条次步页段]|限制|配额|预算|硬顶|封顶|保底|\d+(?:\.\d+)?%(?![A-Za-z0-9])|(?:^|[^A-Za-z0-9])(?:limit|ratio|threshold|max|cap|budget|timeout)(?![A-Za-z0-9]))/i,
    hint: "涉及数字/阈值口径：先查台账或源码原件核对，未核实标注「未知/需复核」。",
  },
  precedent: {
    id: "precedent",
    label: "历史决策/改架构",
    re: /(?:为什么(?:当初|之前|原来|这么|这样)|当初|之前(?:怎么|决定|定过|改过|修过|讨论)|历史|决策(?:卡|记录)?|(?:^|[^A-Za-z0-9])D\d+(?![A-Za-z0-9])|之前.*(?:说过|做过|提过|拍板)|老版本|原版|改架构|重构)/i,
    hint: "涉及历史决策或架构演进：先查 `decisions/`（`ledger_search`）再决定是否沿用或推翻。",
  },
  compaction: {
    id: "compaction",
    label: "压后首拍",
    re: null,
    hint: "刚经历压缩：遇到细节拿不准请调 `ledger_recall` 读逐字原件，禁止凭摘要脑补。",
  },
};

/** 判断工具名是否属于记忆查询工具（兼容带 MCP 前缀如 agy-ledger-memory_ledger_read） */
export function isMemoryQueryTool(toolName = "") {
  const n = String(toolName || "").trim();
  if (!n) return false;
  if (MEMORY_QUERY_TOOLS.has(n)) return true;
  for (const base of MEMORY_QUERY_TOOLS) {
    if (n.endsWith(`_${base}`) || n.endsWith(`/${base}`) || n === base) {
      return true;
    }
  }
  return false;
}

/** 检测本回合用户输入是否命中 4 类高危触发信号 */
export function detectEpilogueTriggers(userText = "", { justCompacted = false } = {}) {
  const hits = [];
  const text = String(userText || "").trim();
  if (text) {
    for (const key of ["correction", "threshold", "precedent"]) {
      const spec = EPILOGUE_TRIGGERS[key];
      if (spec.re && spec.re.test(text)) {
        hits.push(spec);
      }
    }
  }
  if (justCompacted) {
    hits.push(EPILOGUE_TRIGGERS.compaction);
  }
  return hits;
}

/**
 * 渲染尾置自检钩子文本（未命中 / 已查记忆 / 本回合已发过 / 开关关闭时均返回 null）
 */
export function renderEpilogueHook({
  userText = "",
  enabled = true,
  queriedMemoryThisTurn = false,
  alreadySentThisTurn = false,
  justCompacted = false,
} = {}) {
  if (!enabled || queriedMemoryThisTurn || alreadySentThisTurn) return null;
  const hits = detectEpilogueTriggers(userText, { justCompacted });
  if (hits.length === 0) return null;

  const labels = hits.map((h) => h.label).join(" · ");
  const tips = hits.map((h) => `- ${h.hint}`).join("\n");
  let out = `> 🔍 **尾置回查自检（命中：${labels}）**\n${tips}`;
  if (out.length > EPILOGUE_MAX_CHARS) {
    out = out.slice(0, EPILOGUE_MAX_CHARS - 1) + "…";
  }
  return {
    text: out,
    triggers: hits.map((h) => h.id),
  };
}
