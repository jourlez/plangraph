// Code evidence for coverage links (spec "Code evidence"): a link from a task to a criterion is evidenced when a file the task lists under
// `Files:` exists in the working tree and holds the criterion's ref as a whole word (a test name, a comment). Pure apart from `read`, which the
// default implementation confines to the repository root. One read per distinct file and one scan per file: the cost does not grow with the
// number of criteria. Report only: nothing here proves the code does what the criterion says, only that it cites it.
import fs from 'node:fs';
import path from 'node:path';

export interface EvidenceLink { from: string; to: string; ref: string }
export interface EvidenceResult {
  /** `from\0to` of every link whose task's own files cite the ref */
  linkHits: Set<string>;
  /** criterion id -> 'cited' (some task's files cite it), 'uncited' (a listed file exists, none cites it), 'unbuilt' (tasks list files but none of them exists yet) or 'nofiles' (no task of it lists a file); best state wins in that order */
  perCriterion: Map<string, 'cited' | 'uncited' | 'unbuilt' | 'nofiles'>;
  /** criterion id -> the tasks whose existing files do not cite it ('uncited' criteria), and for 'unbuilt' ones the tasks whose files are all missing */
  uncitedTasks: Map<string, string[]>;
}

export const EVIDENCE_MAX_BYTES = 1 << 20;
const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether the real path of a file's parent directory is `root` or inside it: a directory that is a symlink out of the tree is never followed. */
function parentInside(root: string, abs: string): boolean {
  try {
    const real = fs.realpathSync(root), parent = fs.realpathSync(path.dirname(abs));
    return parent === real || parent.startsWith(real + path.sep);
  } catch { return false; }
}

/** Whether a repo-relative path is a regular file inside `root` (a symlink or a path that climbs out counts as absent). */
export function repoFileExists(root: string, rel: string): boolean {
  try {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return false;
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return false;
    if (!parentInside(root, abs)) return false;
    const st = fs.lstatSync(abs);
    return st.isFile() && !st.isSymbolicLink();
  } catch { return false; }
}

/** The text of a repo-relative file, or null: absent, not a regular file, over 1 MiB, binary, a symlink, or outside `root`. */
export function readRepoText(root: string, rel: string): string | null {
  try {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return null;
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    if (!parentInside(root, abs)) return null;
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > EVIDENCE_MAX_BYTES) return null;
    const text = fs.readFileSync(abs, 'utf8');
    return text.includes('\0') ? null : text;
  } catch { return null; }
}

export function findEvidence(input: { root: string; links: readonly EvidenceLink[]; filesOf: (key: string) => string[]; read?: (abs: string) => string | null; exists?: (rel: string) => boolean }): EvidenceResult {
  const read = input.read ?? ((rel: string) => readRepoText(input.root, rel));
  const exists = input.exists ?? (input.read ? (rel: string) => read(rel) !== null : (rel: string) => repoFileExists(input.root, rel));
  const refs = [...new Set(input.links.map((l) => l.ref))].sort((a, b) => b.length - a.length);
  const linkHits = new Set<string>(), perCriterion = new Map<string, 'cited' | 'uncited' | 'unbuilt' | 'nofiles'>(), uncitedTasks = new Map<string, string[]>();
  if (!refs.length) return { linkHits, perCriterion, uncitedTasks };
  const re = new RegExp(`(?<![A-Za-z0-9_-])(?:${refs.map(esc).join('|')})(?![A-Za-z0-9_])`, 'g');
  const cache = new Map<string, Set<string>>(); // file -> the refs it holds (empty when unreadable)
  const refsIn = (file: string): Set<string> => {
    let s = cache.get(file);
    if (!s) { s = new Set(); const t = read(file); if (t !== null) for (const m of t.matchAll(re)) s.add(m[0]); cache.set(file, s); }
    return s;
  };
  const RANK = { cited: 3, uncited: 2, unbuilt: 1, nofiles: 0 } as const;
  const raise = (id: string, st: keyof typeof RANK): void => { const cur = perCriterion.get(id); if (cur === undefined || RANK[st] > RANK[cur]) perCriterion.set(id, st); };
  const present = new Map<string, boolean>();
  const has = (f: string): boolean => { let v = present.get(f); if (v === undefined) { v = exists(f); present.set(f, v); } return v; };
  for (const l of input.links) {
    const files = input.filesOf(l.from);
    if (!files.length) { raise(l.to, 'nofiles'); continue; }
    if (files.some((f) => refsIn(f).has(l.ref))) { linkHits.add(`${l.from}\u0000${l.to}`); raise(l.to, 'cited'); continue; }
    raise(l.to, files.some(has) ? 'uncited' : 'unbuilt');
    const g = uncitedTasks.get(l.to) ?? []; g.push(l.from); uncitedTasks.set(l.to, g);
  }
  for (const [id, st] of perCriterion) if (st === 'cited') uncitedTasks.delete(id);
  return { linkHits, perCriterion, uncitedTasks };
}
