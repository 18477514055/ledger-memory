// Refresh Core's same-source Phase 1-3 continuity & memory-map modules from a reviewed DSH lib checkout.
// No network, no project data: only pure storage / lock / index / evidence / work-item / map rules are copied.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.argv[2];
if (!lib || path.basename(path.resolve(lib)) !== 'lib') throw Error('Expected path to dsh-ledger-memory/lib');
const dest = fileURLToPath(new URL('../packages/core/src/', import.meta.url));
const only = process.argv.find(a => a.startsWith('--only='))?.slice('--only='.length);
const check = process.argv.includes('--check');

// source file in DSH lib -> Core module name. Core keeps its own io shim (v5-io.js).
const MODULES = new Map([
  ['continuity-cache.js', 'continuity-cache.js'],
  ['continuity-session.js', 'continuity-session.js'],
  ['continuity-sources.js', 'continuity-sources.js'],
  ['work-storage.js', 'work-storage.js'],
  ['work-items.js', 'work-items.js'],
  ['continuity-index.js', 'continuity-index.js'],
  ['search.js', 'continuity-search.js'],
  ['continuity-evidence.js', 'continuity-evidence.js'],
  ['recovery-state.js', 'recovery-state.js'],
  ['map-origin.js', 'map-origin.js'],
  ['map-relations.js', 'map-relations.js'],
  ['memory-map-store.js', 'map-store.js'],
  ['map-curation.js', 'map-curation.js'],
  ['memory-map-engine.js', 'map-engine.js'],
  ['memory-map-delivery.js', 'map-delivery.js'],
]);

// Rewrite DSH host-internal relative imports to Core's portable shim / sibling names.
const REWRITES = [
  ['./base.js', './v5-io.js'],
  ['./backup.js', './v5-io.js'],
  ['./fingerprint.js', './v5-io.js'],
  ['./card-ops.js', './v5-io.js'],
  ['./part1.js', './v5-io.js'],
  ['./defs.js', './v5-io.js'],
  ['./continuity-signals.js', './v5-io.js'],
  ['./search.js', './continuity-search.js'],
  ['./memory-map-store.js', './map-store.js'],
  ['./memory-map-engine.js', './map-engine.js'],
];

function rewrite(text) {
  let out = text;
  for (const [from, to] of REWRITES) {
    out = out.replaceAll(`from "${from}"`, `from "${to}"`).replaceAll(`from '${from}'`, `from '${to}'`);
  }
  return out;
}

let refreshed = 0;
for (const [source, target] of MODULES) {
  if (only && only !== target && only !== target.replace(/\.js$/, '')) continue;
  const src = path.join(lib, source);
  if (!fs.existsSync(src)) {
    console.log(`skip ${source} (not in this lib checkout)`);
    continue;
  }
  const text = rewrite(fs.readFileSync(src, 'utf8').replaceAll('\r\n', '\n'));
  const out = `// Adapted from dsh-ledger-memory (MIT) lib/${source}. Refresh with scripts/import-dsh-map.mjs.\n${text}`;
  const destFile = path.join(dest, target);
  if (check) {
    if (fs.readFileSync(destFile, 'utf8').replaceAll('\r\n', '\n') !== out) throw Error(`Baseline drift: ${target}`);
  } else {
    fs.writeFileSync(destFile, out);
  }
  refreshed++;
  console.log(target, Buffer.byteLength(out));
}
if (!refreshed) throw Error('Nothing refreshed: check --only= and the lib path');
