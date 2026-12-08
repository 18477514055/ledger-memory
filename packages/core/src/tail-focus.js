/**
 * 压前末尾 16% 尾段焦点提取、D177 主动回想四问（不打断工作）与台账陈旧横幅只读冲突检测
 *
 * 设计契约（与用户 2 轮 9 问对齐并严守底线）：
 * 1. 末尾 16% 高权重（TAIL_RATIO = 0.16）+ 48% 黄金预留预算（TAIL_BUDGET_RATIO = 0.48）
 * 2. 所有移除/折叠内容严格只留在视图层面：磁盘 LEDGER.md / L4 / capsules / _stash 100% 完整可恢复
 * 3. 原版 D177 四问（对齐 DSH lib/part2.js:2826-2837）：压后第一拍内化对齐，绝不汇报、绝不打断工作
 * 4. 陈旧状态横幅检测：仅生成只读冲突警示气泡，绝不篡改用户 LEDGER.md 正文
 */
import fs from "node:fs";
import { formatLocalTime, formatTimeAgo } from "./utils.js";

export const TAIL_RATIO = 0.16;
export const TAIL_BUDGET_RATIO = 0.48;

const SHORT_CONTINUE_RE =
  /^(?:继续(?:工作|推进|干活|吧|修|开发)?|开工(?:吧|了)?|开始(?:吧)?|好的?|可以|行|没问题|照办|按你说的(?:做|修|改|推进)?|下一步|接着(?:做|干|推进)?|go|ok|yes|continue|proceed|done)[。！!,.，\s]*$/i;

function unwrapUserRequest(rawContent = "") {
  const s = String(rawContent || "").trim();
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const inner = (m ? m[1] : s).trim();
  return inner.replace(/\s+/g, " ").trim();
}

function parseEventTimeMs(ev) {
  const raw = ev?.created_at;
  if (raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function isRealUserEvent(ev) {
  if (!ev) return false;
  const src = String(ev.source || "").toUpperCase();
  const tp = String(ev.type || "").toUpperCase();
  if (src === "USER_EXPLICIT" || tp === "USER_INPUT") {
    const txt = unwrapUserRequest(ev.content);
    if (!txt || /^\/compact\b/i.test(txt)) return false;
    return true;
  }
  return false;
}

function isCheckpointEvent(ev) {
  if (!ev) return false;
  const tp = String(ev.type || "").toUpperCase();
  return (
    tp === "CHECKPOINT" ||
    tp.includes("COMPACT") ||
    (ev.source === "SYSTEM" && String(ev.content || "").includes("Conversation compacted"))
  );
}

/**
 * 从 transcript.jsonl 提取当前周期末尾 16% 尾段实录与唯一活跃焦点
 * @param {string|null} transcriptPath
 * @param {object} [options]
 */
export function extractCycleTailFocus(
  transcriptPath,
  { justCompacted = false, nowMs = Date.now(), tailRatio = TAIL_RATIO, touchedFiles = [] } = {}
) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { available: false, substantiveRequests: [], tailUserRequests: [], recentFiles: touchedFiles.slice(-8) };
  }

  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { available: false, substantiveRequests: [], tailUserRequests: [], recentFiles: touchedFiles.slice(-8) };
  }

  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      events.push(obj);
    } catch {
      // 跳过损坏行
    }
  }
  if (events.length === 0) {
    return { available: false, substantiveRequests: [], tailUserRequests: [], recentFiles: touchedFiles.slice(-8) };
  }

  // 定位全部非子代理 CHECKPOINT 索引
  const cpIndices = [];
  for (let i = 0; i < events.length; i++) {
    if (isCheckpointEvent(events[i]) && !String(events[i].content || "").startsWith("# Browser Session Checkpoint")) {
      cpIndices.push(i);
    }
  }

  // 确定当前工作周期的切片范围：
  // 若刚刚发生压缩（justCompacted），需要聚焦「紧邻刚落下的 CHECKPOINT 之前那一周期 + 压后新输入（如有）」
  let cycleStartIdx = 0;
  let cycleEndIdx = events.length - 1;
  let postCpStartIdx = events.length;

  if (cpIndices.length > 0) {
    const lastCp = cpIndices[cpIndices.length - 1];
    if (justCompacted && events.length - 1 - lastCp <= 12) {
      cycleStartIdx = cpIndices.length >= 2 ? cpIndices[cpIndices.length - 2] + 1 : 0;
      cycleEndIdx = Math.max(cycleStartIdx, lastCp - 1);
      postCpStartIdx = lastCp + 1;
    } else {
      cycleStartIdx = lastCp + 1;
      cycleEndIdx = events.length - 1;
    }
  }

  const cycleEvents = events.slice(cycleStartIdx, cycleEndIdx + 1);
  const postCpEvents = postCpStartIdx < events.length ? events.slice(postCpStartIdx) : [];
  const totalCycleLen = cycleEvents.length;
  const tailCount = Math.max(8, Math.ceil(totalCycleLen * Math.max(0.05, Math.min(0.5, tailRatio))));
  const tailStartLocal = Math.max(0, totalCycleLen - tailCount);

  const cycleStartSeq = events[cycleStartIdx]?.step_index ?? cycleStartIdx;
  const cycleEndSeq = events[cycleEndIdx]?.step_index ?? cycleEndIdx;
  const tailStartSeq = cycleEvents[tailStartLocal]?.step_index ?? cycleStartSeq;

  // 提取全部周期内真实用户输入（附真实时间戳、距今多久、是否处于最后 16% 尾段）
  const allUserRequests = [];
  const collectUser = (ev, inTail, postCp = false) => {
    if (!isRealUserEvent(ev)) return;
    const text = unwrapUserRequest(ev.content);
    const ts = parseEventTimeMs(ev);
    const seq = ev.step_index ?? 0;
    allUserRequests.push({
      seq,
      ts,
      time: ts ? formatLocalTime(ts, true) : "",
      age: ts ? formatTimeAgo(ts, nowMs) : "",
      text,
      isShortContinue: SHORT_CONTINUE_RE.test(text),
      inTail16: inTail || postCp,
      postCheckpoint: postCp,
    });
  };

  for (let i = 0; i < cycleEvents.length; i++) {
    collectUser(cycleEvents[i], i >= tailStartLocal, false);
  }
  for (const ev of postCpEvents) {
    collectUser(ev, true, true);
  }

  // 若用户最近输入均为短确认词，向上穿透全周期追溯实质性指令
  const tailUserRequests = allUserRequests.filter((u) => u.inTail16);
  const substantiveAll = allUserRequests.filter((u) => !u.isShortContinue);
  const tailSubstantive = tailUserRequests.filter((u) => !u.isShortContinue);

  let selectedRequests = [];
  let penetratedFrom84 = false;
  if (tailSubstantive.length > 0) {
    selectedRequests = tailSubstantive.slice(-3);
  } else if (substantiveAll.length > 0) {
    selectedRequests = substantiveAll.slice(-2);
    penetratedFrom84 = true;
  } else if (allUserRequests.length > 0) {
    selectedRequests = allUserRequests.slice(-2);
  }
  const latestRawUser = allUserRequests.length > 0 ? allUserRequests[allUserRequests.length - 1] : null;

  // 提取最后 16% 尾段内最后一次模型实质输出与工具活动（兜底 L1 断层）
  let lastModelReply = null;
  const tailSlice = [...cycleEvents.slice(tailStartLocal), ...postCpEvents];
  for (let i = tailSlice.length - 1; i >= 0; i--) {
    const ev = tailSlice[i];
    if (String(ev.type || "").toUpperCase() === "PLANNER_RESPONSE" && String(ev.content || "").trim()) {
      const ts = parseEventTimeMs(ev);
      lastModelReply = {
        seq: ev.step_index ?? 0,
        ts,
        time: ts ? formatLocalTime(ts, true) : "",
        age: ts ? formatTimeAgo(ts, nowMs) : "",
        snippet: String(ev.content).replace(/\s+/g, " ").trim().slice(0, 320),
      };
      break;
    }
  }

  const latestTs = Math.max(
    latestRawUser?.ts || 0,
    lastModelReply?.ts || 0,
    ...tailSlice.map(parseEventTimeMs)
  );

  return {
    available: true,
    cycleStartSeq,
    cycleEndSeq,
    tailStartSeq,
    totalCycleSteps: totalCycleLen,
    tailSteps: tailSlice.length,
    tailUserRequests,
    substantiveRequests: selectedRequests,
    latestRawUser,
    penetratedFrom84,
    lastModelReply,
    recentFiles: Array.isArray(touchedFiles) ? touchedFiles.slice(-8) : [],
    latestActivityMs: latestTs,
    prefix84Range: tailStartSeq > cycleStartSeq ? { fromSeq: cycleStartSeq, toSeq: tailStartSeq - 1 } : null,
  };
}

/**
 * 渲染压前末尾 16% 尾段唯一活跃焦点（受预算保护）
 */
export function renderTailFocusSection(focus, { maxChars = 4200, maxItemChars = 480 } = {}) {
  if (!focus?.available) return "";

  const lines = [
    `### 🎯 压前末尾 16% 尾段唯一活跃焦点（高权重置顶 · seq ${focus.tailStartSeq}–${focus.cycleEndSeq}，共 ${focus.tailSteps}/${focus.totalCycleSteps} 步）`,
    "> **时间权重规则**：下方记录已按真实发生时间从近到远/带「距今多久」标明；涉及多任务冲突时，**尾段最新实质指令权重最高**。",
  ];

  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

  if (focus.latestRawUser && focus.latestRawUser.isShortContinue) {
    lines.push(
      `- **用户最后发言**（\`${focus.latestRawUser.time || "?"}\`${focus.latestRawUser.age ? ` · ${focus.latestRawUser.age}` : ""} · seq ${focus.latestRawUser.seq}）：\`${focus.latestRawUser.text}\`（短指令 → 已自动向上穿透定位原需求）`
    );
  }

  if (focus.substantiveRequests.length > 0) {
    lines.push("- **本轮正在推进的核心需求（倒序，最新在最上）**：");
    const rev = [...focus.substantiveRequests].reverse();
    for (let i = 0; i < rev.length; i++) {
      const req = rev[i];
      const tag = i === 0 ? "★ 当前焦点" : focus.penetratedFrom84 ? "穿透原需求" : "尾段前续";
      const timePart = req.time ? `\`${req.time}\`（${req.age}）` : `seq ${req.seq}`;
      lines.push(`  - [${tag} · ${timePart}] ${clip(req.text, maxItemChars)}`);
    }
  }

  if (focus.lastModelReply) {
    const r = focus.lastModelReply;
    lines.push(
      `- **压前模型最后进度实录（L1 滞后自动补位 · ${r.time || `seq ${r.seq}`}${r.age ? ` · ${r.age}` : ""}）**：${clip(r.snippet, 260)}`
    );
  }

  if (focus.recentFiles && focus.recentFiles.length > 0) {
    lines.push(`- **压前末尾正在改动的文件（${focus.recentFiles.length}）**：${focus.recentFiles.map((f) => `\`${f}\``).join(" · ")}`);
  }

  if (focus.prefix84Range) {
    lines.push(
      `- **前 84% 已折叠区间（严格可恢复）**：\`seq ${focus.prefix84Range.fromSeq}–${focus.prefix84Range.toSeq}\`（按 \`ledger_recall({mode:"index", fromSeq:${focus.prefix84Range.fromSeq}, toSeq:${focus.prefix84Range.toSeq}})\` 或 \`ledger_log({view:"users"})\` 随时读回原文）。`
    );
  }

  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars - 36) + "\n…（尾段焦点按预算收紧；原文在 L4）";
  }
  return out;
}

/**
 * 原 DSH D177「主动回想四问（不汇报、不打断工作）」+ D35「防官方摘要误导声明」
 */
export function renderPostCompactionFourQuestions({ isSessionStart = false, gapDesc = "" } = {}) {
  if (isSessionStart) {
    return [
      "### ★ 开局焦点快速校准（不汇报 · 不打断工作）",
      `当前会话恢复自既有项目上下文${gapDesc ? `（${gapDesc}）` : ""}。请在开始响应时心里过一遍这四问（**不必写成汇报，也不要停下来问用户，直接干活**）：`,
      "1. **眼下这一轮目标**是什么？（优先核对用户当前这句话与最新活跃焦点，勿误重启已完成旧事）",
      "2. **上次做到哪一步**？（对应哪个文件/哪个状态）",
      "3. **有哪些红线/约束**不可违反？",
      "4. **下一步动作**是什么？（答不上来请立刻 `ledger_read` / `ledger_search` / `ledger_recall` 查原件，禁凭印象猜）",
    ].join("\n");
  }

  return [
    "### ★ 先做一次「主动回想」（对齐四问 —— 不汇报、不打断工作）",
    "你刚才经历了一次上下文压缩。**这不是让你向用户汇报，而是让你先把焦点对齐**。请直接按下面四问在心里过一遍（可用 1–2 行极简内化，**严禁停下来等用户确认、严禁把旧已解决的问题当成新任务重修**）：",
    "1. **我现在的目标**是什么？（不是项目历史，是**压前末尾 16% 尾段与用户最新指令**这一轮要推进什么）",
    "2. **我手上正做到哪一步**？（改到哪个文件、哪个函数、验证到哪了）",
    "3. **有哪些约束 / 底线**是不能违反的？",
    "4. **下一步具体动作**是什么？",
    "- ★ 若四问里有任何一条答不上来：立即用 `ledger_read` / `ledger_search` / `ledger_recall` 读回原件（完整历史在日志与归档里），**绝不凭印象脑补**。",
    "- ⚠️ **防官方摘要误导声明（D35）**：官方 `# Resuming from a compaction` 中的早期 `# User Requests` 与旧问题描述可能**早已完成或被后续指令取代**；一切工作重心必须以本重注顶部的 **「末尾 16% 尾段焦点」** 与用户此刻真实指令为准，禁止回退重做「最近的工作（L1）」与 `[x]` 中已经完结的工作。",
  ].join("\n");
}

/**
 * 只读检测 LEDGER.md 顶部/总纲里的陈旧状态横幅与最近活跃时间的冲突（绝不改写 LEDGER.md 原文）
 */
export function detectStaleLedgerBanners(activeContent, { latestActivityMs = 0, nowMs = Date.now() } = {}) {
  const src = String(activeContent || "");
  if (!src.trim()) return { hasConflict: false, warnings: [] };

  const topLines = src.split(/\r?\n/).slice(0, 40);
  const warnings = [];
  const staleStatusRe = /(维护期|暂停(?:大改|开发|功能)?|冻结|停止更新|不再新增|仅小修|只做发布)/;

  // 从全文（含近期条目标记）找出最新日期，确保即便 L1 为空也能发现台账底部比顶部横幅更新
  const allDates = [...src.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)]
    .map((m) => Date.parse(`${m[1]}T23:59:59`))
    .filter(Number.isFinite);
  const refLatestMs = Math.max(latestActivityMs || 0, ...allDates, 0);

  for (let i = 0; i < topLines.length; i++) {
    const line = topLines[i].trim();
    if (!line || /^-\s*\[x\]/i.test(line)) continue;
    if (!staleStatusRe.test(line)) continue;

    // 尝试同句或近邻 2 行提取日期
    const nearby = topLines.slice(Math.max(0, i - 1), Math.min(topLines.length, i + 2)).join(" ");
    const dm = nearby.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    if (!dm) continue;
    const bannerDateMs = Date.parse(`${dm[1]}T00:00:00`);
    if (!Number.isFinite(bannerDateMs)) continue;

    // 若存在至少 18 小时之后的最新开发活动或更新记录，即判定顶部横幅与当前阶段可能冲突
    if (refLatestMs > bannerDateMs + 18 * 3600 * 1000) {
      const refStr = formatLocalTime(refLatestMs, false).slice(0, 10);
      const age = formatTimeAgo(bannerDateMs, nowMs);
      warnings.push({
        lineNumber: i + 1,
        bannerDate: dm[1],
        bannerAge: age,
        latestActivityDate: refStr,
        snippet: line.slice(0, 100),
        message: `台账第 ${i + 1} 行顶部存在日期为 \`${dm[1]}\`（${age}）的状态横幅「${line.slice(0, 60)}${line.length > 60 ? "…" : ""}」，但最新进展/活动已推进至 \`${refStr}\`。若新阶段已重启开发，请勿被该陈旧横幅误导停工；插件坚持只读告警，绝不擅自改动 LEDGER.md 原文。`,
      });
    }
  }

  return {
    hasConflict: warnings.length > 0,
    warnings,
  };
}
