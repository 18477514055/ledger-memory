// Adapted from dsh-ledger-memory (MIT). Refresh with scripts/import-dsh-v5.mjs.
import crypto from "node:crypto";
export const FP_VERSION = 1;

/** 前缀（用于"这行是不是指纹行"的快速判定，不解析） */
export const FP_MARK = "<!-- dsh-ledger-fp:";

/**
 * ★★★ 唯一的识别正则 —— **整个插件认指纹只有这一处**。
 * 判据纪律：同一个事实只能有一个出口；两套正则会分叉。
 * 字段顺序固定：v → kind → project → key → check → seal。
 */
const FP_RE =
  /<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):\s*v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+check=([0-9a-f]{8})\s+seal=([0-9a-f]{8})\s*-->/;

/** 旧格式（只有 sha8，没有 check/seal）—— 读到时**视为无 check**，仍可认出身份 */
const FP_RE_LEGACY =
  /<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):\s*v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+sha8=([0-9a-f]{8})\s*-->/;

/** 生成一个 16 位十六进制项目 id（2^64，单机项目量级碰撞可忽略） */
export function newProjectId() {
  return crypto.randomBytes(8).toString("hex");
}

/** 内容校验位 */
export function sha8Of(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

/**
 * ★★★★ 身份自证位：`v|kind|project|key` 的哈希。
 * ★ 不含内容 ⇒ 正文随便改，这个位不变 ⇒ 身份稳定。
 * ★ 扫描时用它验证"指纹没被改坏"（防事故，不防伪造）。
 */
export function identityCheck(v, kind, project, key) {
  return sha8Of(`${v}|${kind}|${project}|${key}`);
}

const KIND_RE = /^[a-z][a-z0-9_-]*$/;
const PROJ_RE = /^[0-9a-f]{16}$/;
const SHA8_RE = /^[0-9a-f]{8}$/;
/**
 * ★★★ `key` 的合法字符集（D357 实测修正）。
 *
 * 🔴 原写法 `/^[A-Za-z0-9_./-]+$/` —— **只允许 ASCII**，
 *   而真实文件名里有中文：`_handoff/2026-10-10-1323-发布就绪审计-+-确认新构建已在真内核生效.md`
 *   ⇒ 铺指纹时**直接抛异常**（`指纹 key 非法`），全库铺不进去。
 *   ★ 这是"拿想象中的字符集去卡真实数据"的典型 —— 本机文件树大量中文。
 *
 * ★ 但 `key` 里有**空格**也不行：指纹行是"空格分隔的字段序列"，
 *   空格会让 `key=(\S+?)` 提前截断。实测本库确有 **3 个**带空格的文件名
 *   （`_ledger-archive/.../2026-10-14-迁移前快照-DECISIONS.md（203 卡之来源）.md`）。
 *   ⇒ **不改文件名**（它们是归档真源），改用 **百分号编码**：空格 → `%20`。
 *
 * ★★ 编码只动"会破坏格式"的字符，其余原样保留（保证可读、可人眼核对）：
 *   `%`→`%25`（必须第一个做，否则二次编码）· 空格→`%20` · `<`→`%3C` · `>`→`%3E`
 *   · 控制字符→`%XX`。解码是**唯一逆运算**，无歧义。
 */
export function encodeKey(raw) {
  let s = String(raw ?? "");
  s = s.replace(/%/g, "%25"); // ★ 必须先做
  s = s.replace(/ /g, "%20").replace(/</g, "%3C").replace(/>/g, "%3E");
  s = s.replace(/[\u0000-\u001f\u007f]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  return s;
}
export function decodeKey(enc) {
  return String(enc ?? "").replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
/** 编码后必须**不含空白与尖括号**且非空 —— 这是"能被正则无歧义切分"的充要条件。 */
function keyIsSafe(key) {
  return typeof key === "string" && key !== "" && !/[\s<>]|-->|[\u0000-\u001f\u007f]/.test(key);
}

/** 拼一行指纹。★ 纯函数。非法输入抛错（生成侧也守门） */
export function renderFingerprintLine(f) {
  const v = Number.isFinite(f?.v) ? f.v : FP_VERSION;
  const kind = String(f?.kind ?? "");
  const project = String(f?.project ?? "");
  const key = String(f?.key ?? "-") || "-";
  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(key)) throw new Error(`指纹 key 非法（含空白/尖括号/控制字符）: ${key}`);
  const check = identityCheck(v, kind, project, key);
  const seal = SHA8_RE.test(String(f?.seal ?? "")) ? String(f.seal) : sha8Of("");
  const tag = f?.brand === "v4" ? "ledger-memory-fp" : "dsh-ledger-fp";
  return `<!-- ${tag}: v=${v} kind=${kind} project=${project} key=${key} check=${check} seal=${seal} -->`;
}

/** 这行文本是不是指纹行（不解析字段；兼容 V4 中立前缀与 V3 DSH 前缀） */
export function isFingerprintLine(line) {
  return typeof line === "string" && (line.includes(FP_MARK) || line.includes("<!-- ledger-memory-fp:"));
}

export function isFingerprintLinkLine(line) {
  if (typeof line !== "string") return false;
  return /^\s*\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\s/.test(line);
}

const INLINE_KEY = "([^\\s<>]+?)";
const INLINE_RE = new RegExp(`<!--(?:dsh-id|ledger-id):([0-9a-f]{16}):${INLINE_KEY}-->`);
const INLINE_MARK = "<!--dsh-id:";
export function isInlineBeaconIn(line) {
  return typeof line === "string" && (line.includes(INLINE_MARK) || line.includes("<!--ledger-id:"));
}

/**
 * ★★★ 解析指纹。**机械、确定性、零判断**。
 * 只看**前 8 行** —— 扫描整文件会把正文里偶然出现的同样字符串误认，
 * 那是"尺子把被测对象自己的文本当成标记"的经典错。
 *
 * @returns {{ok:true, fp:{v,kind,project,key,check,seal|null,legacy:boolean},
 *            checkOk:boolean, line:number, raw:string, warning?:string}
 *          |{ok:false, reason:string}}
 */
export function parseFingerprint(text, headLines = 8) {
  if (typeof text !== "string" || text === "") return { ok: false, reason: "空文本" };
  const lines = text.split("\n", headLines);

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(FP_RE);
    if (m !== null) {
      const fp = {
        v: Number(m[1]),
        kind: m[2],
        project: m[3],
        key: m[4],
        check: m[5],
        seal: m[6],
        legacy: false,
      };
      const want = identityCheck(fp.v, fp.kind, fp.project, fp.key);
      const checkOk = want === fp.check;
      return {
        ok: true,
        fp,
        checkOk,
        line: i,
        raw: m[0],
        ...(checkOk ? {} : { warning: `身份自证位不符（存 ${fp.check}，实算 ${want}）⇒ 指纹被改坏过` }),
      };
    }
    // 旧格式兼容：认得出来，但没有 check ⇒ checkOk 记 true 并标注 legacy
    const lm = lines[i].match(FP_RE_LEGACY);
    if (lm !== null) {
      const fp = {
        v: Number(lm[1]),
        kind: lm[2],
        project: lm[3],
        key: lm[4],
        check: null,
        seal: lm[5],
        legacy: true,
      };
      return {
        ok: true,
        fp,
        checkOk: true,
        line: i,
        raw: lm[0],
        warning: "旧格式指纹（无 check 位），建议重写升级",
      };
    }
  }
  return { ok: false, reason: "头部无指纹" };
}

/**
 * ★★★ 把指纹写入文本（幂等：已有指纹则替换那一行，绝不叠加）。
 *
 * ★ 幂等为什么重要：`ledger_write` 每次重写整份文件，
 *   若每次追加一行，长会话下来文件头会堆几百行指纹 —— 直接吃掉注入预算。
 * ★★ BOM 必须当成"整份文件的前缀"处理（D352 实测抓到的 bug：
 *   原实现让 BOM 跟着第一行走 ⇒ 摘指纹时连 BOM 一起摘 ⇒ 两次结果不同 = 幂等被破坏）。
 */
export function applyFingerprint(text, id, opts = {}) {
  const src = typeof text === "string" ? text : "";
  const strip = opts.strip === true;

  const hasBom = src.startsWith("\uFEFF");
  const bodyIn = hasBom ? src.slice(1) : src;

  // ① 先摘掉**所有**已存在的指纹行
  const lines = bodyIn.split("\n");
  const kept = [];
  let removed = 0;
  for (const line of lines) {
    if (isFingerprintLine(line)) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  const body = kept.join("\n");

  if (strip) return { text: hasBom ? `\uFEFF${body}` : body, removed, added: false };

  // ② seal 按**去掉指纹后的正文**算 —— 指纹自己不影响校验位
  const seal = sha8Of(body);
  const line = renderFingerprintLine({
    kind: id?.kind,
    project: id?.project,
    key: id?.key,
    seal,
  });

  const out = `${line}\n${body}`;
  return { text: hasBom ? `\uFEFF${out}` : out, removed, added: true };
}

/** 校验内容：正文与指纹声明的 seal 是否一致（= 内容有没有被换过；同时兼容三载体与旧版单载体） */
export function verifySeal(text, parsed) {
  const p =
    parsed !== undefined
      ? parsed
      : (() => {
          const r3 = readFingerprint3(text);
          return r3.ok === true ? r3 : parseFingerprint(text);
        })();
  if (p?.ok !== true) return { ok: false, reason: "无指纹可校验" };
  const wantSeal = p?.fp?.seal ?? p?.seal;
  if (typeof wantSeal !== "string" || wantSeal === "") {
    return { ok: false, reason: "无内容校验位（可能是旧格式或仅剩行内信标）" };
  }
  const isLegacySingle =
    (p?.fp !== undefined && !Array.isArray(p?.sources)) ||
    (Array.isArray(p?.sources) && p.sources.length === 1 && p.sources[0] === "legacy");
  if (Array.isArray(p?.seals) && p.seals.length >= 2) {
    for (const sItem of p.seals) {
      if (sItem.seal !== wantSeal) {
        return {
          ok: false,
          reason: `多载体内容校验位不一致（${p.seals.map((x) => `${x.src}:${x.seal}`).join(" vs ")}）⇒ 正文或载体被部分改过`,
        };
      }
    }
  }
  let stripped;
  if (isLegacySingle) {
    stripped = applyFingerprint(text, undefined, { strip: true }).text;
  } else {
    stripped = applyFingerprint3(text, undefined, { strip: true, forSeal: true }).text;
  }
  const body = stripped.startsWith("\uFEFF") ? stripped.slice(1) : stripped;
  const want = sha8Of(body);
  if (want !== wantSeal) {
    return { ok: false, reason: `内容校验位不符（存 ${wantSeal}，实 ${want}）⇒ 正文被改过` };
  }
  return { ok: true };
}

/* ══════════════════════════════════════════════════════════════════════════
 * ★★★★★ 三载体（D354/D355）—— 抗洗能力从 2/6 提到 7/8
 * ══════════════════════════════════════════════════════════════════════════
 *
 * 三处同时写，任一处存活即可认出：
 *
 *   ① YAML frontmatter      `dsh-fp-front: <payload>`        ← 抗 strip 注释
 *   ② 行内信标（第一行末）   `<!--dsh-id:<project>:<key>-->`  ← 抗整体缩进/CRLF
 *   ③ 链接引用定义（文末）   `[dsh-fp-link]: dsh-ledger-fp <payload>` ← 抗 MD→HTML→MD
 *
 * ★ 为什么必须三处而不是一处：三种洗法各灭一处，实测没有单点能全活（D354 §二）。
 * ★★ 为什么不能更多处：每处都会进每回合注入（实测三者合计 ≈239 字符 ≈139 tok/次），
 *   再加就是拿上下文税换覆盖率，不划算。
 * ★★★ 冲突处理是必备件：三处不一致时**必须报冲突并回显全部来源**，不许取第一个 ——
 *   那会把"文件被两个来源改过"这种真事故伪装成"一切正常"。
 */

/** 三载体的 payload（不含 HTML 注释包装） */
function fpPayload(v, kind, project, key, check, seal) {
  return `v=${v} kind=${kind} project=${project} key=${key} check=${check} seal=${seal}`;
}

const PAYLOAD_RE =
  /v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+check=([0-9a-f]{8})\s+seal=([0-9a-f]{8})/;

function parsePayload(s) {
  const m = PAYLOAD_RE.exec(s ?? "");
  if (m === null) return null;
  return { v: Number(m[1]), kind: m[2], project: m[3], key: m[4], check: m[5], seal: m[6] };
}

/**
 * ★★★★ 三载体写入（**幂等**：先摘掉全部旧载体，再写三处）。
 *
 * @param {string} text 原全文
 * @param {{kind:string, project:string, key:string, v?:number}} id
 * @param {{strip?:boolean}} opts strip=true ⇒ 只摘除，不写入
 */
export function applyFingerprint3(text, id, opts = {}) {
  const src = typeof text === "string" ? text : "";
  const strip = opts.strip === true;
  const hasBom = src.startsWith("\uFEFF");
  let s = (hasBom ? src.slice(1) : src).replace(/\r\n/g, "\n");

  // ── ① 摘掉全部旧载体（含旧版单载体注释，便于平滑升级）──
  let removed = 0;
  // frontmatter：整段摘（仅当文件最开头）
  const fmM = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(s);
  let fmInner = "";
  if (fmM !== null && fmM[1].split("\n").some((l) => { const t = l.trimStart(); return t.startsWith("dsh-fp-front:") || t.startsWith("ledger-fp-front:"); })) {
    fmInner = fmM[1];
    s = s.slice(fmM[0].length);
    removed += 1;
  }
  // 链接定义行 / 行内信标 / 旧版单载体注释（跳过代码块围栏，且仅清理摘除行内信标那一行的尾空白，保住正文双空格换行）
  {
    const rawLines = s.split("\n");
    const fencedSet = computeFencedLineSetForFp(rawLines);
    const keptLines = [];
    const inlineWithSp = new RegExp(`[ \\t]?${INLINE_RE.source}`, "g");
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const l = rawLines[idx];
      if (fencedSet.has(idx)) {
        if (/^\s*(`{3,}|~{3,})/.test(l)) {
          keptLines.push(
            l.replace(inlineWithSp, () => {
              removed += 1;
              return "";
            }),
          );
        } else {
          keptLines.push(l);
        }
        continue;
      }
      if (/^\[(?:dsh-fp-link|ledger-fp-link)\]:.*$/.test(l)) {
        removed += 1;
        continue;
      }
      if (/^\s*<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->\s*$/.test(l)) {
        removed += 1;
        continue;
      }
      // ★★★★ 2026-10-29（D365 · 补丁回归修复）：**只摘「一个空格 + 信标」，不再清行尾**。
      let nextL = l.replace(inlineWithSp, () => {
        removed += 1;
        return "";
      });
      keptLines.push(nextL);
    }
    s = keptLines.join("\n");
  }
  // ★★★ 2026-10-29（D364）：这里原来写 `.replace(/\s+$/, "")` —— 它把**末尾换行也吃掉**，
  //   实测原文 `"第一行笔记\n第二行\n"` strip 后变 `"第一行笔记\n第二行"`（少一个 \n）。
  //
  //   ★★★★ 但**我第一版修法把幂等改坏了**（实测：不带尾换行的文件 `幂等? false`、
  //     `seal1.ok false`）—— 因为我在"剥离前"测 `hadTrailingNl`，而那时末尾是**指纹行**，
  //     永远有 \n ⇒ 一律补回一个 \n ⇒ 本来没尾换行的文件多出一个。
  //   ⇒ **回退到原样，这个问题记进 D364，不在这一轮顺手改** —— 它属于「写入侧收尾策略」，
  //     与「要不要支持非 md 格式」是两件事，混在一起改就是假修（D362 教训）。
  s = s.replace(/^\n+/, "").replace(/\s+$/, "");

  if (strip) {
    if (opts.forSeal === true) return { text: s, removed, added: false };
    // frontmatter 里可能还有**别人的**键（用户的 YAML）⇒ 只摘我们那一行，其余原样留回
    const keep = fmInner.split("\n").filter((l) => { const t = l.trimStart(); return l.trim() !== "" && !t.startsWith("dsh-fp-front:") && !t.startsWith("ledger-fp-front:"); });
    const head = keep.length > 0 ? `---\n${keep.join("\n")}\n---\n` : "";
    const out = `${head}${s}`;
    return { text: hasBom ? `\uFEFF${out}` : out, removed, added: false };
  }

  // ── ② 算 check / seal ──
  const v = Number.isFinite(id?.v) ? id.v : FP_VERSION;
  const kind = String(id?.kind ?? "");
  const project = String(id?.project ?? "");
  const key = String(id?.key ?? "-") || "-";
  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(key)) throw new Error(`指纹 key 非法（含空白/尖括号/控制字符）: ${key}`);
  const check = identityCheck(v, kind, project, key);
  const seal = sha8Of(s);
  const isV4Brand = opts.brand === "v4";
  const inlineTag = isV4Brand ? "ledger-id" : "dsh-id";
  const frontKey = isV4Brand ? "ledger-fp-front" : "dsh-fp-front";
  const linkKey = isV4Brand ? "ledger-fp-link" : "dsh-fp-link";
  const linkTag = isV4Brand ? "ledger-memory-fp" : "dsh-ledger-fp";
  const payload = fpPayload(v, kind, project, key, check, seal);

  // ── ③ 行内信标：嵌在**第一个非围栏的非空行**末尾（若全文均在围栏内则退回首个非空行）──
  const lines = s.split("\n");
  const bodyFencedSet = computeFencedLineSetForFp(lines);
  let placed = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === "" || bodyFencedSet.has(i)) continue;
    // ★★★★ 2026-10-29（D365 · 补丁回归修复）：信标必须插在**行尾空白之前**。
    //   🔴 019 补丁把无差别的 `l.replace(/\s+$/, "")` 去掉后，这里仍然先清行尾再贴信标
    //     ⇒ **首行的双空格硬换行（`  \n`）被吃掉，而 strip 回不来**。
    //     更糟的是 seal 是在清之前算的 ⇒ 实测 `verifySeal` 直接报
    //     「内容校验位不符（存 0385777c，实 61f8655a）⇒ 正文被改过」
    //     —— **一次正常写入被当成"文件被外部改坏"**，这是最坏的一种假警报。
    //   ★ 修法：`内容 + 一个空格 + 信标 + 原来的行尾空白`。Markdown 的硬换行看的是
    //     **行末**，所以空白留在最后照样生效；而 strip 侧把「空格+信标」整段摘掉，
    //     就能**逐字**还原（不再需要"摘完信标再清一次行尾"那个不可逆动作）。
    //   ★ 判据：**凡是"为了塞进元数据而改动正文"的地方，必须能逐字还原** ——
    //     否则 seal 与 strip 两条路径必然对不上（这一轮就是这么撞出来的）。
    const mTrail = /[ \t]*$/.exec(lines[i]);
    const trail = mTrail === null ? "" : mTrail[0];
    const content = lines[i].slice(0, lines[i].length - trail.length);
    lines[i] = `${content} <!--${inlineTag}:${project}:${key}-->${trail}`;
    placed = true;
    break;
  }
  if (!placed) {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() === "") continue;
      const mTrail = /[ \t]*$/.exec(lines[i]);
      const trail = mTrail === null ? "" : mTrail[0];
      const content = lines[i].slice(0, lines[i].length - trail.length);
      lines[i] = `${content} <!--${inlineTag}:${project}:${key}-->${trail}`;
      placed = true;
      break;
    }
  }
  let body = lines.join("\n");
  if (!placed) body = `<!--${inlineTag}:${project}:${key}-->`;

  // ── ④ 拼三处（frontmatter 保留用户其它键）──
  const keep = fmInner.split("\n").filter((l) => { const t = l.trimStart(); return l.trim() !== "" && !t.startsWith("dsh-fp-front:") && !t.startsWith("ledger-fp-front:"); });
  const fmLines = [...keep, `${frontKey}: ${payload}`];
  const out = `---\n${fmLines.join("\n")}\n---\n${body}\n\n[${linkKey}]: ${linkTag} ${payload}\n`;
  return { text: hasBom ? `\uFEFF${out}` : out, removed, added: true };
}

/**
 * ★★★★ 三载体读取：**返回全部来源，冲突必须报**。
 *
 * @returns {{ok:true, id, sources:string[], seal?:string}
 *          |{ok:false, reason:string, all?:Array}}
 */
function computeFencedLineSetForFp(lines) {
  let bodyEnd = lines.length;
  while (bodyEnd > 0) {
    const tail = lines[bodyEnd - 1];
    if (tail.trim() === "" || /^\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\b/.test(tail)) {
      bodyEnd -= 1;
    } else {
      break;
    }
  }
  const fenced = new Set();
  let openFence = null;
  for (let i = 0; i < bodyEnd; i += 1) {
    const l = lines[i];
    if (openFence === null) {
      const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(l);
      if (m !== null && (m[1][0] !== "`" || !m[2].includes("`"))) {
        openFence = { ch: m[1][0], len: m[1].length };
        fenced.add(i);
      }
    } else {
      fenced.add(i);
      const closeRe = new RegExp(`^\\s*${openFence.ch}{${openFence.len},}\\s*$`);
      if (closeRe.test(l)) {
        openFence = null;
      }
    }
  }
  return fenced;
}

function stripFencedCodeForFp(s) {
  const lines = s.split("\n");
  const fencedSet = computeFencedLineSetForFp(lines);
  const inlineOnlyRe = new RegExp(INLINE_RE.source);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (fencedSet.has(i)) {
      const mInl = /^\s*(`{3,}|~{3,})/.test(l) ? inlineOnlyRe.exec(l) : null;
      out.push(mInl !== null ? mInl[0] : "");
      continue;
    }
    const stripped = l.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
    out.push(stripped);
  }
  return out.join("\n");
}

export function readFingerprint3(text, opts = {}) {
  const t = (typeof text === "string" ? text : "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const found = [];
  const corrupt = [];

  // ① frontmatter
  const fmM = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(t);
  let afterFm = t;
  if (fmM !== null) {
    const line = fmM[1].split("\n").find((l) => { const s = l.trimStart(); return s.startsWith("dsh-fp-front:") || s.startsWith("ledger-fp-front:"); });
    if (line !== undefined) {
      const p = parsePayload(line.slice(line.indexOf(":") + 1));
      if (p !== null) found.push({ src: "frontmatter", id: p });
      else corrupt.push("frontmatter");
      afterFm = t.slice(fmM[0].length);
    }
  }
  const unfenced = stripFencedCodeForFp(afterFm);
  // ② 链接定义（同时支持 V4 ledger-fp-link 与 V3 dsh-fp-link）
  const lm = /^\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)(?:\s+(.*))?$/m.exec(unfenced);
  if (lm !== null) {
    const p = parsePayload(lm[1]);
    if (p !== null) found.push({ src: "link", id: p });
    else corrupt.push("link");
  }
  // ③ 行内（只有 project + key）
  const im = INLINE_RE.exec(unfenced);
  if (im !== null) found.push({ src: "inline", id: { project: im[1], key: im[2] } });
  else if (unfenced.split("\n", 8).some((l) => (l.includes(INLINE_MARK) || l.includes("<!--ledger-id:")) && l.includes("-->"))) corrupt.push("inline");
  // ④ 旧版单载体注释（平滑兼容）
  const om = FP_RE.exec(unfenced);
  if (om !== null) {
    found.push({ src: "legacy", id: { v: Number(om[1]), kind: om[2], project: om[3], key: om[4], check: om[5], seal: om[6] } });
  } else {
    const oml = FP_RE_LEGACY.exec(unfenced);
    if (oml !== null) {
      found.push({ src: "legacy", id: { v: Number(oml[1]), kind: oml[2], project: oml[3], key: oml[4], check: undefined, seal: oml[5] } });
    } else if (/<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->/.test(unfenced)) {
      corrupt.push("legacy");
    }
  }

  if (corrupt.length > 0) {
    return {
      ok: false,
      reason: `载体格式损坏或身份自证位不符（${corrupt.join(" / ")}）⇒ 指纹被外部改坏，拒绝据此认身份`,
      corrupt,
      all: found,
    };
  }

  if (found.length === 0) return { ok: false, reason: "三处载体都没有" };

  // ── 冲突判定：凡带 kind 的（完整身份）之间必须完全一致 ──
  const full = found.filter((x) => x.id.kind !== undefined);
  if (full.length >= 2) {
    const ref = full[0].id;
    for (const x of full.slice(1)) {
      if (x.id.kind !== ref.kind || x.id.project !== ref.project || x.id.key !== ref.key) {
        return {
          ok: false,
          reason: `多载体身份不一致（${full.map((y) => `${y.src}:${y.id.kind}/${y.id.key}`).join(" vs ")}）`,
          all: found,
        };
      }
    }
  }
  // 行内必须与完整身份一致
  const inl = found.find((x) => x.src === "inline");
  const ref = full[0]?.id;
  if (inl !== undefined && ref !== undefined && (inl.id.project !== ref.project || inl.id.key !== ref.key)) {
    return {
      ok: false,
      reason: `行内信标与其它载体不一致（inline:${inl.id.key} vs ${ref.kind}/${ref.key}）`,
      all: found,
    };
  }

  // ★★★★★ 2026-10-28（D356）**补上一个安全漏洞**：
  //   🔴 病：这里原来**只比"三处是否一致"，从不验证 `check` 位**。
  //     实测后果（`_probe-d356-diag2.mjs`）：把三处 project 一起改成 `0000…`（check 位不动），
  //     `readFingerprint3` 照样返回 `ok:true` ⇒ **假身份被当成真的**。
  //     ⇒ 那 `check` 位等于白写了，而它是"防指纹被改坏"的唯一判据。
  //   ★ 修法：**每一个带 check 的来源都要各自验一遍**（不能只验第一个）。
  //   ★★ 为什么三处一起改也算"被改坏"：用户的手滑/工具的事故**不会去重算 check**；
  //     能重算的只有我们自己的写入路径。所以 check 不符 = 这个文件被**外部**动过。
  if (opts?.verifyCheck !== false) for (const x of found) {
    if (typeof x.id.check !== "string") continue; // 旧格式 / 行内（无 check）
    const want = identityCheck(x.id.v, x.id.kind, x.id.project, x.id.key);
    if (want !== x.id.check) {
      return {
        ok: false,
        reason:
          `身份自证位不符（${x.src} 存 ${x.id.check}，实算 ${want}）` +
          `⇒ 指纹被外部改过，拒绝据此认身份`,
        all: found,
      };
    }
  }

  return {
    ok: true,
    id: ref ?? inl.id,
    sources: found.map((x) => x.src),
    seal: ref?.seal,
    seals: full.map((x) => ({ src: x.src, seal: x.id.seal })).filter((x) => typeof x.seal === "string"),
  };
}
