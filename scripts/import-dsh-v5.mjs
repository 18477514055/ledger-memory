// Refresh from a reviewed DSH lib checkout, never from project data. No network or runtime dependency.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const lib = process.argv[2];
if (!lib || path.basename(path.resolve(lib)) !== 'lib') throw Error('Expected path to dsh-ledger-memory/lib');
const dest = fileURLToPath(new URL('../packages/core/src/',import.meta.url));
const read = name => fs.readFileSync(path.join(lib, name), 'utf8').replaceAll('\r\n','\n');
const between = (text, start, end) => {
  const a = text.indexOf(start), b = text.indexOf(end, a+1);
  if (a < 0 || b < 0) throw Error(`Upstream section changed: ${start} .. ${end}`);
  return text.slice(a,b).trimEnd();
};
const files = new Map();
// Only the pure on-disk fingerprint codec; DSH's project discovery and runtime are not portable.
const fp = read('fingerprint.js');
files.set('v5-codec.js', 'import crypto from "node:crypto";\n'+between(fp,'export const FP_VERSION', '\n}\n\n\n/**\n * ★★★★ 扫描目录')+'\n}\n');
files.set('v5-tokens.js',between(read('search.js'),'export function tokenize(', '\n/** 读一份文件的前')+'\n');
for (const name of ['v5-protocol.js','v5-state.js','v5-cooling.js','v5-recall.js']) {
  const text = read(name).replace(/^(import .* from )"\.\/(base|backup|fingerprint|search)\.js";$/gm,
    (_,prefix,dep) => `${prefix}"./${dep==='search'?'v5-tokens':'v5-io'}.js";`);
  // Shared directories can contain a card belonging to a different project. Do not push it.
  const cardScan = name === 'v5-recall.js' || name === 'v5-state.js';
  const portable = cardScan ? 'import { readLocalCard } from "./v5-io.js";\n' +
    text.replace(name === 'v5-recall.js' ? 'const raw = readTextSafe(abs);' : 'const txt = readTextSafe(abs);',
      name === 'v5-recall.js' ? 'const raw = readLocalCard(abs, info, a.kind);' : 'const txt = readLocalCard(abs, info, d.kind + "s");') : text;
  if (cardScan && !portable.includes('readLocalCard(abs,')) throw Error(`Card reader changed: ${name}`);
  files.set(name, portable);
}
for (const [name,text] of files) {
  const target = path.join(dest,name);
  const source = '// Adapted from dsh-ledger-memory (MIT). Refresh with scripts/import-dsh-v5.mjs.\n'+text;
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(target,'utf8').replaceAll('\r\n','\n') !== source) throw Error(`Baseline drift: ${name}`);
  } else fs.writeFileSync(target,source);
  console.log(name, Buffer.byteLength(source));
}
