import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Explicit checkout wins. Never silently skip an incorrectly configured CI dependency.
export function agySource(relative) {
  const explicit = process.env.AGY_REPO_DIR;
  const roots = explicit ? [explicit] : ['agy-ledger-memory','01-工作环境'].map(dir => path.resolve(import.meta.dirname,'../..',dir));
  for (const root of roots) {
    const file = path.resolve(root, 'src', relative);
    if (fs.existsSync(file)) return pathToFileURL(file);
  }
  if (explicit) throw Error(`AGY_REPO_DIR: missing src/${relative}`);
  return null;
}
