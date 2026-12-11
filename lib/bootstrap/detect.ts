// lib/bootstrap/detect.ts: what the repository root looks like, from file names and lstat only. Nothing is executed and no repository text is returned:
// every string in the result is a fixed word of this file. Caps: 2,000 directory entries, depth 3 (root, apps/, packages/), no symlink followed, files over 1 MiB are ignored.
import fs from 'node:fs';
import path from 'node:path';

interface Detected { git: boolean; planDir: 'committed' | 'none' | 'unsafe'; moduleSignals: string[]; off: boolean }
const MAX_ENTRIES = 2000, MAX_FILE = 1 << 20;
const ROOT_FILES = ['pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json', 'go.work', 'CODEOWNERS'] as const;
const HOME_DIRS = ['apps', 'packages'] as const;

const lstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

/** Directory entry names (at most the cap), never following a link; a directory that cannot be read is empty. */
function names(dir: string): string[] {
  const out: string[] = [];
  try { using d = { it: fs.opendirSync(dir), [Symbol.dispose]() { try { this.it.closeSync(); } catch { /* closed */ } } }; for (let e = d.it.readSync(); e !== null && out.length < MAX_ENTRIES; e = d.it.readSync()) out.push(e.name); } catch { /* unreadable: no entries */ }
  return out;
}

export function detect(root: string): Detected {
  const git = lstat(path.join(root, '.git')) !== null;
  const pg = lstat(path.join(root, '.plangraph'));
  const planDir: Detected['planDir'] = pg === null ? 'none' : pg.isSymbolicLink() || !pg.isDirectory() ? 'unsafe' : 'committed';
  const off = lstat(path.join(root, '.plangraph-off')) !== null;
  const signals: string[] = [], top = new Set(names(root));
  for (const f of ROOT_FILES) { const st = top.has(f) ? lstat(path.join(root, f)) : null; if (st?.isFile()) signals.push(f); }
  if (top.has('.github')) { const st = lstat(path.join(root, '.github', 'CODEOWNERS')); if (st?.isFile() && !signals.includes('CODEOWNERS')) signals.push('CODEOWNERS'); }
  if (top.has('package.json')) {
    const f = path.join(root, 'package.json'), st = lstat(f);
    if (st?.isFile() && st.size <= MAX_FILE) {
      try { const j = JSON.parse(fs.readFileSync(f, 'utf8')) as { workspaces?: unknown } | null; if (j !== null && typeof j === 'object' && j.workspaces !== undefined && typeof j.workspaces === 'object') signals.push('package.json workspaces'); } catch { /* not JSON: no signal */ }
    }
  }
  for (const d of HOME_DIRS) { const st = top.has(d) ? lstat(path.join(root, d)) : null; if (st?.isDirectory() && names(path.join(root, d)).length > 0) signals.push(`${d}/`); }
  return { git, planDir, moduleSignals: signals, off };
}
