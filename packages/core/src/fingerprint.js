/**
 * 跨代双品牌文件指纹模块（V4 中立协议 ledger-fp-* ⇄ V3/V2 协议 dsh-fp-* 100% 双向兼容）
 *
 * 三处载体（任一处存活即可认回，两代品牌校验算法完全一致）：
 * - V4 中立品牌（brand: "v4"）：
 *   1. YAML Frontmatter: ledger-fp-front: v=1 kind=... project=<16hex> key=... check=<8hex> seal=<8hex>
 *   2. 行内信标: <!--ledger-id:<16hex>:<key>-->
 *   3. 末尾链接定义: [ledger-fp-link]: ledger-memory-fp v=1 kind=... project=<16hex> key=... check=<8hex> seal=<8hex>
 * - V3/V2 历史品牌（brand: "v3"）：
 *   1. YAML Frontmatter: dsh-fp-front: v=1 kind=... project=<16hex> key=... check=<8hex> seal=<8hex>
 *   2. 行内信标: <!--dsh-id:<16hex>:<key>-->
 *   3. 末尾链接定义: [dsh-fp-link]: dsh-ledger-fp v=1 kind=... project=<16hex> key=... check=<8hex> seal=<8hex>
 *
 * 硬约束：只作用于记忆目录内的文件，严禁写入用户项目源码或 README。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isUnderReal, writeFileAtomic } from "./utils.js";

export const FP_VERSION = 1;
export const FP_MARK_V4 = "<!-- ledger-memory-fp:";
export const FP_MARK_V3 = "<!-- dsh-ledger-fp:";
export const FP_MARK = FP_MARK_V4;

const KIND_RE = /^[a-z][a-z0-9_-]*$/;
const PROJ_RE = /^[0-9a-f]{16}$/;
const SHA8_RE = /^[0-9a-f]{8}$/;

const FP_FIELDS_PATTERN =
  "v=(\\d+)\\s+kind=([a-z][a-z0-9_-]*)\\s+project=([0-9a-f]{16})\\s+key=(\\S+?)\\s+check=([0-9a-f]{8})\\s+seal=([0-9a-f]{8})";

// 同时匹配 V4 中立前缀与 V3/V2 历史前缀
const FP_COMMENT_RE = new RegExp(`<!--\\s*(ledger-memory-fp|dsh-ledger-fp):\\s*${FP_FIELDS_PATTERN}\\s*-->`);
const FP_FRONT_RE = new RegExp(`^(ledger-fp-front|dsh-fp-front):\\s*${FP_FIELDS_PATTERN}\\s*$`, "m");
const FP_LINK_RE = new RegExp(
  `^\\s*\\[(ledger-fp-link|dsh-fp-link)\\]:\\s*(ledger-memory-fp|dsh-ledger-fp)\\s+${FP_FIELDS_PATTERN}\\s*$`,
  "m"
);
const FP_LEGACY_RE =
  /<!--\s*(?:ledger-memory-fp|dsh-ledger-fp):\s*v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+sha8=([0-9a-f]{8})\s*-->/;
const INLINE_RE = /<!--(ledger-id|dsh-id):([0-9a-f]{16}):([^\s<>]+?)-->/;
const INLINE_RE_GLOBAL = /\s*<!--(?:ledger-id|dsh-id):[0-9a-f]{16}:[^\s<>]+?-->/g;

/** 生成 16 位十六进制项目 ID */
export function newProjectId() {
  return crypto.randomBytes(8).toString("hex");
}

/** 计算 8 位 SHA-256 校验位 */
export function sha8Of(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 8);
}

/** 身份自证位：sha8(v|kind|project|key)，跨 V3/V4 品牌保持完全一致 */
export function identityCheck(v, kind, project, key) {
  return sha8Of(`${v}|${kind}|${project}|${key}`);
}

/** 编码 key 中的空白、尖括号、百分号与控制字符 */
export function encodeKey(raw) {
  let s = String(raw ?? "");
  s = s.replace(/%/g, "%25");
  s = s.replace(/ /g, "%20").replace(/</g, "%3C").replace(/>/g, "%3E");
  s = s.replace(/[\u0000-\u001f\u007f]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  return s;
}

/** 解码 key */
export function decodeKey(enc) {
  return String(enc ?? "").replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function keyIsSafe(key) {
  return typeof key === "string" && key !== "" && !/[\s<>]|-->|[\u0000-\u001f\u007f]/.test(key);
}

function resolveBrand(brand) {
  return brand === "v3" || brand === "dsh" ? "v3" : "v4";
}

/** 判断某行是否为指纹相关行（同时兼容 V4 与 V3/V2） */
export function isFingerprintLine(line) {
  if (typeof line !== "string") return false;
  return (
    line.includes(FP_MARK_V4) ||
    line.includes(FP_MARK_V3) ||
    /^\s*(?:ledger-fp-front|dsh-fp-front):\s*v=\d+/.test(line) ||
    /^\s*\[(?:ledger-fp-link|dsh-fp-link)\]:\s*(?:ledger-memory-fp|dsh-ledger-fp)\s/.test(line)
  );
}

export function isFingerprintLinkLine(line) {
  return (
    typeof line === "string" &&
    /^\s*\[(?:ledger-fp-link|dsh-fp-link)\]:\s*(?:ledger-memory-fp|dsh-ledger-fp)\s/.test(line)
  );
}

export function isInlineBeaconIn(line) {
  return typeof line === "string" && (line.includes("<!--ledger-id:") || line.includes("<!--dsh-id:"));
}

/**
 * 剥离文本中的全部三处指纹载体（V4 + V3/V2 均彻底剥离），返回纯净正文
 */
export function stripFingerprints(rawText) {
  let text = String(rawText ?? "").replace(/^\uFEFF/, "");

  // 1. 剥离顶部 YAML frontmatter 中的指纹键
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fmMatch && FP_FRONT_RE.test(fmMatch[1])) {
    const restLines = fmMatch[1]
      .split(/\r?\n/)
      .filter((l) => !/^\s*(?:ledger-fp-front|dsh-fp-front):\s*/.test(l));
    const after = text.slice(fmMatch[0].length);
    if (restLines.length === 0) {
      text = after;
    } else {
      text = `---\n${restLines.join("\n")}\n---\n${after}`;
    }
  }

  // 2. 剥离独立指纹注释行与末尾链接引用定义行
  const lines = text.split(/\r?\n/);
  const cleaned = [];
  for (const line of lines) {
    if (FP_COMMENT_RE.test(line) || FP_LEGACY_RE.test(line) || isFingerprintLinkLine(line)) {
      continue;
    }
    // 3. 剥离行内信标
    cleaned.push(line.replace(INLINE_RE_GLOBAL, ""));
  }

  return cleaned.join("\n").replace(/\n+$/, "\n").replace(/^\n+/, "");
}

/** 渲染独立注释指纹行 */
export function renderFingerprintLine(f) {
  const v = Number.isFinite(f?.v) ? f.v : FP_VERSION;
  const kind = String(f?.kind ?? "");
  const project = String(f?.project ?? "");
  const key = String(f?.key ?? "-") || "-";
  const brand = resolveBrand(f?.brand);
  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(key)) throw new Error(`指纹 key 非法: ${key}`);
  const check = identityCheck(v, kind, project, key);
  const seal = SHA8_RE.test(String(f?.seal ?? "")) ? String(f.seal) : sha8Of("");
  const tag = brand === "v3" ? "dsh-ledger-fp" : "ledger-memory-fp";
  return `<!-- ${tag}: v=${v} kind=${kind} project=${project} key=${key} check=${check} seal=${seal} -->`;
}

/**
 * 为 Markdown 记忆文本写入三处指纹载体（幂等，支持 brand: "v4" | "v3"）
 */
export function stampFingerprint(rawText, meta) {
  const v = Number.isFinite(meta?.v) ? meta.v : FP_VERSION;
  const kind = String(meta?.kind ?? "");
  const project = String(meta?.project ?? "");
  const encodedKey = encodeKey(meta?.key ?? "-");
  const brand = resolveBrand(meta?.brand);

  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(encodedKey)) throw new Error(`指纹 key 非法: ${encodedKey}`);

  const body = stripFingerprints(rawText);
  const check = identityCheck(v, kind, project, encodedKey);
  const seal = sha8Of(body);
  const fields = `v=${v} kind=${kind} project=${project} key=${encodedKey} check=${check} seal=${seal}`;

  const inlinePrefix = brand === "v3" ? "dsh-id" : "ledger-id";
  const frontKey = brand === "v3" ? "dsh-fp-front" : "ledger-fp-front";
  const linkKey = brand === "v3" ? "dsh-fp-link" : "ledger-fp-link";
  const linkTag = brand === "v3" ? "dsh-ledger-fp" : "ledger-memory-fp";

  // 载体 2：行内信标附在首个非空正文行末尾
  const bodyLines = body.split("\n");
  let beaconPlaced = false;
  for (let i = 0; i < bodyLines.length; i++) {
    if (bodyLines[i].trim() !== "" && !bodyLines[i].startsWith("---")) {
      bodyLines[i] = `${bodyLines[i]} <!--${inlinePrefix}:${project}:${encodedKey}-->`;
      beaconPlaced = true;
      break;
    }
  }
  const bodyWithBeacon = bodyLines.join("\n").replace(/\n+$/, "");

  const frontmatter = `---\n${frontKey}: ${fields}\n---`;
  const linkLine = `[${linkKey}]: ${linkTag} ${fields}`;

  if (!beaconPlaced) {
    return `${frontmatter}\n${renderFingerprintLine({ v, kind, project, key: encodedKey, seal, brand })}\n\n${linkLine}\n`;
  }
  return `${frontmatter}\n${bodyWithBeacon}\n\n${linkLine}\n`;
}

function parseMatchedFields(m, offset, source, brandToken) {
  const v = Number(m[offset]);
  const kind = m[offset + 1];
  const project = m[offset + 2];
  const encodedKey = m[offset + 3];
  const check = m[offset + 4];
  const seal = m[offset + 5];
  const expectedCheck = identityCheck(v, kind, project, encodedKey);
  const brand = String(brandToken || "").startsWith("dsh") ? "v3" : "v4";
  return {
    v,
    kind,
    project,
    key: decodeKey(encodedKey),
    encodedKey,
    check,
    seal,
    brand,
    valid: check === expectedCheck,
    source,
  };
}

/**
 * 从文本中提取并校验三处指纹载体（自动识别 V4 与 V3/V2 两种品牌）
 */
export function extractFingerprint(rawText) {
  const text = String(rawText ?? "");
  const body = stripFingerprints(text);
  const actualSeal = sha8Of(body);

  const candidates = [];
  const fmMatch = text.match(FP_FRONT_RE);
  if (fmMatch) candidates.push(parseMatchedFields(fmMatch, 2, "frontmatter", fmMatch[1]));

  const linkMatch = text.match(FP_LINK_RE);
  if (linkMatch) candidates.push(parseMatchedFields(linkMatch, 3, "link", linkMatch[1]));

  const commentMatch = text.match(FP_COMMENT_RE);
  if (commentMatch) candidates.push(parseMatchedFields(commentMatch, 2, "comment", commentMatch[1]));

  const validFull = candidates.find((c) => c.valid);
  if (validFull) {
    return {
      ...validFull,
      sealMatches: validFull.seal === actualSeal,
      carriersFound: candidates.length + (INLINE_RE.test(text) ? 1 : 0),
    };
  }

  // 若已存在完整指纹载体但自证位全部不符，明确判定为损坏/篡改，绝不降级信任无校验位的行内信标
  if (candidates.length > 0) {
    return {
      ...candidates[0],
      valid: false,
      tampered: true,
      sealMatches: false,
      carriersFound: candidates.length,
    };
  }

  const legacyMatch = text.match(FP_LEGACY_RE);
  if (legacyMatch) {
    return {
      v: Number(legacyMatch[1]),
      kind: legacyMatch[2],
      project: legacyMatch[3],
      key: decodeKey(legacyMatch[4]),
      encodedKey: legacyMatch[4],
      check: null,
      seal: legacyMatch[5],
      brand: text.includes("ledger-memory-fp") ? "v4" : "v3",
      valid: true,
      legacy: true,
      sealMatches: legacyMatch[5] === actualSeal,
      source: "legacy-comment",
      carriersFound: 1,
    };
  }

  const inlineMatch = text.match(INLINE_RE);
  if (inlineMatch) {
    return {
      v: FP_VERSION,
      kind: "unknown",
      project: inlineMatch[2],
      key: decodeKey(inlineMatch[3]),
      encodedKey: inlineMatch[3],
      check: null,
      seal: null,
      brand: inlineMatch[1] === "dsh-id" ? "v3" : "v4",
      valid: true,
      partial: true,
      sealMatches: null,
      source: "inline-beacon",
      carriersFound: 1,
    };
  }

  return null;
}

/** 扫描记忆目录，通过指纹反查所有记忆文件（支持改名、搬家、清单丢失恢复） */
export function scanFingerprints(scanRoot, expectedProjectId = null) {
  const results = [];
  const rejected = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (!isUnderReal(scanRoot, full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 2 * 1024 * 1024) continue;
          const text = fs.readFileSync(full, "utf8");
          const fp = extractFingerprint(text);
          if (!fp) continue;
          const rel = path.relative(scanRoot, full).replace(/\\/g, "/");
          if (!fp.valid) {
            rejected.push({ path: rel, reason: "check_mismatch", fp });
            continue;
          }
          if (expectedProjectId && fp.project !== expectedProjectId) {
            rejected.push({ path: rel, reason: "project_mismatch", fp });
            continue;
          }
          results.push({ path: rel, absPath: full, fp });
        } catch {
          // 忽略不可读文件
        }
      }
    }
  }

  walk(scanRoot);
  return { found: results, rejected };
}

/** 对记忆目录内指定文件安全写入指纹（严禁越界到记忆目录外） */
export function stampFileIfInMemoryRoot(memoryRoot, filePath, meta) {
  if (!isUnderReal(memoryRoot, filePath)) {
    throw new Error(`安全拒绝：目标文件不在记忆目录内 (${filePath})`);
  }
  const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const stamped = stampFingerprint(raw, meta);
  writeFileAtomic(filePath, stamped);
  return stamped;
}
