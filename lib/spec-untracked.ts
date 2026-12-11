// Spec lines that changed since a ref and that no tracked requirement owns (2.7.0, P0-5). The change-impact report names a requirement whose text
// changed; every other changed line of a spec (a numbered rule, a need row, a heading, a paragraph) would otherwise change nothing in the report.
// This lists them, so an edit is never silent.
import { checkRef, checkRepoPath } from './gitsafe.ts';

export interface UntrackedLine { file: string; text: string }

/** The `+` lines of a zero-context unified diff of one file, trimmed, blank and pure-markup lines dropped. */
function addedLines(diff: string): string[] {
  const out: string[] = [];
  for (const l of diff.split('\n')) {
    if (!l.startsWith('+') || l.startsWith('+++')) continue;
    const t = l.slice(1).trim();
    if (t === '' || /^[-|:\s]+$/.test(t)) continue; // blank lines and table rules (`|---|---|`)
    out.push(t);
  }
  return out;
}

const TOKEN = /[A-Za-z0-9][A-Za-z0-9._-]*/g;
/** A line is tracked when it names the id or ref of a stored requirement (a table row or an EARS line starts with it). */
function isTracked(line: string, owned: ReadonlySet<string>): boolean {
  for (const m of line.matchAll(TOKEN)) if (owned.has(m[0])) return true;
  return false;
}

/** `git diff -U0 REF -- FILE` for each spec file; `git` is a `makeGit` runner. A file git cannot diff is skipped (the caller said so elsewhere). */
/** `owned`: per spec file, the ids and refs of its requirements that a ticket satisfies (`CA1` is a different criterion in every spec). */
export function untrackedSpecLines(git: (...a: string[]) => string, ref: string, files: readonly string[], owned: ReadonlyMap<string, ReadonlySet<string>>): UntrackedLine[] {
  const out: UntrackedLine[] = [];
  const r = checkRef(ref);
  for (const file of [...new Set(files)].sort()) {
    let diff: string;
    try { diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', r, '--', checkRepoPath(file)); } catch { continue; }
    const mine = owned.get(file) ?? new Set<string>();
    for (const text of addedLines(diff)) if (!isTracked(text, mine)) out.push({ file, text });
  }
  return out;
}
