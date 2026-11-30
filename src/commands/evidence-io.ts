// The command-side half of the whole-repository evidence (lib/ingest/evidence-repo.ts is pure): lists the files with git (argument arrays, never a
// shell string), reads them confined to the repository (a directory replaced by a symlink out of the tree is never followed), and finds the files
// of the commits that mention a ticket key. Repository text and ticket keys are untrusted: a key is passed to git only when it is key-shaped.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { listFiles, repoFs, cachePaths } from './census-io.ts';
import { EVIDENCE_MAX_BYTES } from '../../lib/ingest/evidence.ts';
import type { RepoFile } from '../../lib/ingest/evidence-repo.ts';
import type { Ctx } from '../context.ts';

export const INFERRED_COMMITS = 5000, INFERRED_FILES = 50, GIT_LOG_MS = 60000; // commits read in one pass, files kept per key, time allowed
const KEY_SHAPE = /^[A-Za-z][A-Za-z0-9]{0,15}-[0-9]{1,9}$/; // a Jira-style key: letters, hyphen, number
const KEY_TOKEN = /(?<![A-Za-z0-9_-])[A-Za-z][A-Za-z0-9]{0,15}-[0-9]{1,9}(?![A-Za-z0-9_])/g;
export const isKeyShaped = (k: string): boolean => KEY_SHAPE.test(k);

/**
 * The regular files of the repository (tracked and untracked, not ignored) with their sizes, and a reader confined to it: the bytes git gave are
 * the path used (a name that is not UTF-8 stays itself), a parent directory that is a symlink out of the tree is refused, a file over 1 MiB or
 * with a NUL byte reads as null. `has` tells whether a printable path is in the listing. null when git cannot list.
 */
export function repoFiles(ctx: Ctx): { files: RepoFile[]; read: (rel: string) => string | null; has: (rel: string) => boolean } | null {
  try {
    const rfs = repoFs(ctx.root), listed = listFiles(ctx.root, cachePaths(ctx).rel, rfs), rootB = Buffer.from(ctx.root);
    const files = listed.filter((f) => f.kind === undefined).map((f) => ({ path: f.path, bytes: f.bytes }));
    const raw = new Map(listed.filter((f) => f.kind === undefined).map((f) => [f.path, f.raw] as const));
    const read = (rel: string): string | null => {
      const r = raw.get(rel);
      if (!r) return null;
      try {
        const st = rfs.lstat(r); // throws when a parent directory leads out of the repository
        if (!st || !st.isFile() || st.isSymbolicLink() || st.size > EVIDENCE_MAX_BYTES) return null;
        const text = fs.readFileSync(Buffer.concat([rootB, Buffer.from('/'), r]), 'utf8');
        return text.includes('\0') ? null : text;
      } catch { return null; }
    };
    return { files, read, has: (rel) => raw.has(rel) };
  } catch { return null; }
}

/**
 * The files of the commits that name each wanted key, from one `git log` pass (at most INFERRED_COMMITS commits, GIT_LOG_MS ms): a message names a key
 * as a whole word. Per key at most INFERRED_FILES files, sorted. `cut` says why the pass was not complete (commit limit, time, git failure).
 */
export function commitFilesForKeys(root: string, wanted: ReadonlySet<string>): { byKey: Map<string, string[]>; cut: string | null } {
  const byKey = new Map<string, string[]>();
  if (!wanted.size) return { byKey, cut: null };
  let out: string;
  try { out = execFileSync('git', ['-C', root, 'log', '--no-merges', `--max-count=${INFERRED_COMMITS}`, '--format=%x1e%H%x1f%B%x1f', '--name-only', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: GIT_LOG_MS, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }); }
  catch { return { byKey, cut: 'git log failed or took longer than the time allowed' }; }
  const sets = new Map<string, Set<string>>();
  let commits = 0;
  for (const chunk of out.split('\x1e')) {
    const a = chunk.indexOf('\x1f'), b = chunk.indexOf('\x1f', a + 1);
    if (a < 0 || b < 0) continue;
    commits++;
    const keys = new Set((chunk.slice(a + 1, b).match(KEY_TOKEN) ?? []).filter((k) => wanted.has(k)));
    if (!keys.size) continue;
    const raw = chunk.slice(b + 1).split('\0'), at0 = raw.findIndex(Boolean), names = raw.map((n, i) => (i === at0 ? n.replace(/^\n/, '') : n)).filter(Boolean); // `--name-only -z` leaves the format's line break in front of the first name
    for (const k of keys) { const set = sets.get(k) ?? new Set<string>(); for (const n of names) set.add(n); sets.set(k, set); }
  }
  for (const [k, set] of sets) byKey.set(k, [...set].sort().slice(0, INFERRED_FILES));
  return { byKey, cut: commits >= INFERRED_COMMITS ? `only the newest ${INFERRED_COMMITS} commits were read for inferred files` : null };
}

export interface RepoReport {
  /** appended to the `evidence:` line: the three classes over the whole repository, and the inferred files */
  summary: string;
  /** budget notes (a cut scan, ...), one per line; empty when nothing was cut */
  cuts: string[];
  /** per criterion and per inferred task lines, printed only with -v or --json */
  verbose: string[];
}

/**
 * Whole-repository evidence for the covered criteria, split into code, test and doc, and files inferred from commits for tasks that list none.
 * Inferred files are never counted as listed: they are reported on their own. null when git cannot list the files.
 */
export async function repoEvidence(ctx: Ctx, input: { criteria: ReadonlyArray<{ id: string; ref: string; source?: string }>; covered: ReadonlySet<string>; links: ReadonlyArray<{ from: string; to: string }>; refOf: ReadonlyMap<string, string>; listedBy: ReadonlyMap<string, string[]>; show: (ref: string) => string; clean: (s: string, n: number) => string }): Promise<RepoReport | null> {
  const R = await import('../../lib/ingest/evidence-repo.ts'), E = await import('../../lib/ingest/evidence.ts');
  const repo = repoFiles(ctx);
  if (!repo) return null;
  const stemOfSource = (src: string | undefined): string => { if (!src) return ''; const i = src.indexOf('#'), f = i < 0 ? src : src.slice(0, i), b = f.slice(f.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };
  // every criterion is scanned (a bare ref another spec holds is then seen as shared); only the covered ones are counted
  const crit = input.criteria.map((c) => ({ id: c.id, ref: c.ref, stem: stemOfSource(c.source) }));
  const found = R.findRepoEvidence({ criteria: crit, files: repo.files, read: repo.read });
  const cuts: string[] = [], verbose: string[] = [];
  if (found.cut.files) cuts.push(`EVIDENCE_CUT repository scan read ${found.scanned} file(s), ${found.cut.files} not read (${Math.round(found.cut.bytes / 1024)} KiB): limits ${R.REPO_EVIDENCE_MAX_FILES} files, ${R.REPO_EVIDENCE_MAX_BYTES >> 20} MiB`);
  const n = { code: 0, test: 0, doc: 0, any: 0 }, counted = crit.filter((c) => input.covered.has(c.id));
  for (const c of counted) {
    const e = found.byCriterion.get(c.id);
    if (!e) continue;
    n.any++;
    for (const k of ['code', 'test', 'doc'] as const) if (e.n[k]) n[k]++;
    verbose.push(`CITED ${input.show(c.ref)} ${input.clean(c.stem, 60)} code ${e.n.code}, test ${e.n.test}, doc ${e.n.doc} (${(['code', 'test', 'doc'] as const).flatMap((k) => e[k].map((p) => input.clean(p, 100))).slice(0, 3).join(', ')})`);
  }
  // tasks that link criteria and list no file: the files of the commits that name their key (shown as inferred, never as listed)
  const unlisted = [...new Set(input.links.map((l) => l.from))].filter((k) => !(input.listedBy.get(k)?.length)).sort();
  const gl = commitFilesForKeys(ctx.root, new Set(unlisted.filter(isKeyShaped)));
  if (gl.cut) cuts.push(`EVIDENCE_CUT ${gl.cut}`);
  const inferred = new Map<string, string[]>();
  for (const [k, fs2] of gl.byKey) { const ok = fs2.filter((f) => repo.has(f)); if (ok.length) inferred.set(k, ok); } // existence from the listing: no read here
  // the inferred files are read once, under what is left of the byte budget
  let left = R.REPO_EVIDENCE_MAX_BYTES - found.scannedBytes, unread = 0;
  const budgeted = (p: string): string | null => { const t = repo.read(p); if (t === null) return null; if (t.length > left) { unread++; return null; } left -= t.length; return t; };
  const fromInferred = E.findEvidence({ root: ctx.root, links: input.links.filter((l) => inferred.has(l.from)).flatMap((l) => { const ref = input.refOf.get(l.to); return ref ? [{ from: l.from, to: l.to, ref }] : []; }), filesOf: (k) => inferred.get(k) ?? [], read: budgeted, exists: (f) => repo.has(f) });
  if (unread) cuts.push(`EVIDENCE_CUT ${unread} inferred file(s) not read: the byte budget of ${R.REPO_EVIDENCE_MAX_BYTES >> 20} MiB is used`);
  const infCited = [...fromInferred.perCriterion.values()].filter((x) => x === 'cited').length;
  for (const [k, fs2] of [...inferred].sort((a, b) => (a[0] < b[0] ? -1 : 1))) verbose.push(`INFERRED ${input.clean(k, 80)} ${fs2.length} file(s) from commits that name it, listed none (${fs2.slice(0, 3).map((p) => input.clean(p, 100)).join(', ')})`);
  const summary = `; repository: ${n.any} of ${counted.length} covered criteria are cited in files (code ${n.code}, test ${n.test}, doc ${n.doc}; ${found.scanned} files scanned); inferred from commits, not listed: ${inferred.size} of ${unlisted.length} task(s) without listed files, ${infCited} criteria cited there`;
  return { summary, cuts, verbose };
}
