// lib/bootstrap/exclude.ts: the one block the local graph adds to `.git/info/exclude` (git's own untracked ignore: nothing is shared or tracked), and its removal.
// Only for a real `.git` directory: a `.git` file (worktree pointer), a symlink, or an `info` that is not a real directory gives null. Every other byte of the file is kept.
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';

const BEGIN = '# plangraph-local begin', BEGIN_NL = '# plangraph-local begin (line end added)', END = '# plangraph-local end', LINE = '/.plangraph/';
const MAX = 1 << 20;
const BLOCK = `${BEGIN}\n${LINE}\n${END}\n`, BLOCK_NL = `\n${BEGIN_NL}\n${LINE}\n${END}\n`;
const lstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

/** The target file and its new text, or null when the exclude file cannot be touched safely. `add` is idempotent; `remove` deletes exactly the block (and the line end the add had to supply). */
export function planExcludeBlock(root: string, mode: 'add' | 'remove'): { file: string; text: string } | null {
  const git = path.join(root, '.git'), g = lstat(git);
  if (g === null || g.isSymbolicLink() || !g.isDirectory()) return null;
  const info = path.join(git, 'info'), i = lstat(info);
  if (i !== null && (i.isSymbolicLink() || !i.isDirectory())) return null;
  const file = path.join(info, 'exclude'), f = lstat(file);
  if (f !== null && (f.isSymbolicLink() || !f.isFile() || f.size > MAX)) return null;
  let text = ''; try { if (f !== null) text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  if (mode === 'add') {
    if (text.includes(`${BEGIN}\n`) || text.includes(`${BEGIN_NL}\n`)) return { file, text };
    return { file, text: text + (text === '' || text.endsWith('\n') ? BLOCK : BLOCK_NL) };
  }
  for (const b of [BLOCK_NL, BLOCK]) {
    const at = text.indexOf(b);
    if (at >= 0) return { file, text: text.slice(0, at) + text.slice(at + b.length) };
  }
  return { file, text };
}

/** Writes the planned text (creating `.git/info` inside a real `.git`). Returns false when nothing could be written. */
export function applyExclude(root: string, mode: 'add' | 'remove'): boolean {
  const plan = planExcludeBlock(root, mode);
  if (plan === null) return false;
  try {
    const info = path.dirname(plan.file);
    if (lstat(info) === null) fs.mkdirSync(info, { mode: 0o755 });
    writeAtomicSafe(plan.file, plan.text, { root, mode: 0o644 });
    return true;
  } catch { return false; }
}
