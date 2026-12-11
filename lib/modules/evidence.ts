// Code evidence for modules: the ticket keys that commits carry, with the files each commit changed. Commit text is untrusted: a subject is cut and
// stripped of control characters, keys are matched by a fixed pattern, and nothing else from a message is kept.
import { makeGit } from '../gitsafe.ts';

/** A ticket key in running text (Jira style: project letters, a dash, digits). */
const KEY_RE = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const MAX_KEYS = 5, SUBJECT = 200, BODY = 4000;
export interface CommitFact { sha: string; subject: string; date: string; keys: string[]; files: string[] }
const clean = (s: string, n: number): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/** Parses `git log --name-only --format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1d` output: one fact per commit, at most 5 keys each. */
export function commitFacts(log: string): CommitFact[] {
  const out: CommitFact[] = [];
  for (const chunk of log.split('\x1e').slice(1)) {
    const end = chunk.indexOf('\x1d');
    if (end < 0) continue;
    const [sha = '', date = '', subject = '', ...body] = chunk.slice(0, end).split('\x1f');
    if (!/^[0-9a-f]{7,64}$/.test(sha)) continue;
    const text = `${subject}\n${body.join('\x1f').slice(0, BODY)}`.replace(/\u0000/g, ' '), keys: string[] = [];
    for (const m of text.matchAll(KEY_RE)) { if (!keys.includes(m[0])) keys.push(m[0]); if (keys.length >= MAX_KEYS) break; }
    const files = chunk.slice(end + 1).split('\n').map((l) => l.trim()).filter(Boolean);
    out.push({ sha, subject: clean(subject, SUBJECT), date: clean(date, 40), keys, files });
  }
  return out;
}

/** key -> files of the commits that carry it (sorted, unique). A commit with more than `maxFilesPerCommit` files (a merge, a mass rename) is no evidence. */
export function filesByKey(commits: readonly CommitFact[], maxFilesPerCommit = 60): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const c of commits) {
    if (c.files.length > maxFilesPerCommit) continue;
    for (const k of c.keys) { const s = out.get(k) ?? new Set<string>(); for (const f of c.files) s.add(f); out.set(k, s); }
  }
  return new Map([...out].map(([k, s]) => [k, [...s].sort()]));
}

/** The commits of the repository at `ctx.root`, newest first, merges left out, through the hardened git runner. Not a repository, or no commit: nothing. */
export function readCommitFacts(ctx: { root: string }, since?: string): CommitFact[] {
  const args = ['-c', 'core.quotepath=false', 'log', '--no-merges', '--name-only', '--format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1d', '-n', '20000'];
  if (since !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(since)) args.push(`--since=${since}`);
  try { return commitFacts(makeGit(ctx.root, { timeoutMs: 60000 })(...args)); } catch { return []; }
}
