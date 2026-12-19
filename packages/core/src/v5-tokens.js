// Adapted from dsh-ledger-memory (MIT). Refresh with scripts/import-dsh-v5.mjs.
export function tokenize(text) {
  const out = [];
  const s = String(text ?? "").toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_][a-z0-9_.$-]{1,}/g)) {
    if (m[0].length >= 2) out.push(m[0]);
  }
  // CJK：连续汉字段内取 bigram（单字段则取单字），既能命中"压缩线"也能命中"压缩"
  for (const seg of s.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const cs = [...seg[0]];
    if (cs.length === 1) out.push(cs[0]);
    for (let i = 0; i + 1 < cs.length; i += 1) out.push(cs[i] + cs[i + 1]);
  }
  return out;
}

/**
 * 从**查询**里抽"硬线索"（符号锚点）。
 *
 * ★ 为什么单独一类：本项目里能回答"为什么是 70%"的那些卡，靠的几乎都是
 *   `70%` / `maxTokens` / `compactLineReport` / `gates.js` / `D240` 这类**精确符号**，
 *   而不是"压缩 水位 阈值"这类通用词 —— 后者在几百张卡里到处都是，区分力反而低。
 */
export function anchorsOf(text) {
  const s = String(text ?? "");
  const set = new Set();
  for (const m of s.matchAll(/\bD\d{1,3}\b/g)) set.add(m[0].toLowerCase());
  for (const m of s.matchAll(/[A-Za-z_][A-Za-z0-9_.$-]{2,}/g)) set.add(m[0].toLowerCase());
  for (const m of s.matchAll(/\d+(?:\.\d+)?\s*(?:%|k|K|token|tok)(?![a-z])/g)) {
    set.add(m[0].replace(/\s+/g, "").toLowerCase());
    // `70%` 也记一份裸数字 + 百分号分离的写法，避免"70 %"漏掉
    const n = m[0].match(/^(\d+(?:\.\d+)?)/);
    if (n) set.add(`${n[1]}%`);
  }
  return [...set].filter((x) => x.length >= 2 && x.length <= 64);
}
