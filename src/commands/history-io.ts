// The command-side half of requirement history (lib/ingest/history.ts is pure): lists the tracked spec files, runs `git log --follow` and
// `git cat-file --batch` with argument arrays, first-parent only, (never a shell string), parses every revision with the criteria parser, stores the result in the
// derived cache .plangraph/cache/req-history.json (git-ignored, 0600, written atomically, a symlinked cache directory or file refused) and
// prints counts and tables. Repository text is untrusted: stems, refs, names and ids are printed only inside a fence, never commit messages.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readCapped } from '../../lib/jsonl.ts';
import { writeAtomicSafe, assertInside } from '../../lib/fsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { roleOf } from '../../lib/ingest/census.ts';
import { CHANGES, PAIR_BUDGET, changedSince, fileHistoryBuilder, own, stemOf } from '../../lib/ingest/history.ts';
import type { Change, HistoryOpts, RenumberCandidate, Revision } from '../../lib/ingest/history.ts';
import { readHistoryIds } from '../../lib/ingest/formats.ts';
import { PlangraphError } from '../errors.ts';
import { fenceBlock, sayBadConfig, usage } from './shared.ts';
import type { Ctx } from '../context.ts';

export const HISTORY_FILE = 'req-history.json';
export const MAX_FILES = 200, MAX_REVISIONS = 2000, CHUNK = 50;
export const CACHE_MAX = 256 * 1024 * 1024;
const BLOB_MAX = 1024 * 1024, LISTED = 20;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Keyed by the full repository path of the spec file, so two files with one stem never overwrite each other. */
export interface SpecEntry { path: string; criteria: Record<string, Revision[]>; candidates: RenumberCandidate[] }
export interface HistoryCache { version: 1; cut: { files: number; revisions: string[] }; specs: Record<string, SpecEntry> }
export interface HistoryResult { cache: HistoryCache | null; problems: string[] }
export interface Limits { files?: number; revisions?: number; pairs?: number; chunk?: number }

// GIT_NO_LAZY_FETCH: a partial clone never fetches a missing object over the network from here (cat-file would otherwise).
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
const git = (root: string, args: string[], input?: string): Buffer => {
  try { return execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', ...args], { maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], env, ...(input !== undefined ? { input } : {}) }); }
  catch (e) {
    const x = e as NodeJS.ErrnoException & { stderr?: Buffer };
    if (x.code === 'ENOBUFS') throw new PlangraphError('DATA', 'history: a git answer is over the 256 MiB buffer: narrow the spec folder or lower the revision bound');
    if (x.code === 'ENOENT') throw usage('history needs git on the PATH');
    if (/not a git repository/i.test(String(x.stderr ?? ''))) throw usage('history needs a git repository: `git` failed here');
    throw new PlangraphError('DATA', `history: git ${oneLine(args.find((a) => !a.startsWith('-')) ?? '', 20)} failed: ${oneLine(String(x.stderr ?? '').split('\n')[0] ?? 'no message', 120)}`);
  }
};
const gitOk = (root: string, args: string[]): boolean => { try { execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', env }); return true; } catch { return false; } };

/** Tracked spec files as git names them (a name that is not valid UTF-8 is left out), sorted. Control characters are fine: names are printed through oneLine and passed as arguments. */
export function specFiles(root: string): string[] {
  const out: string[] = [];
  for (const raw of git(root, ['ls-files', '-z']).toString('latin1').split('\0')) {
    const p = Buffer.from(raw, 'latin1').toString('utf8');
    if (p && /\.(?:md|feature)$/.test(p) && !p.includes('�') && roleOf(p).role === 'spec') out.push(p);
  }
  return out.sort();
}

export interface Entry { commit: string; date: string; by: string; message: string; path: string; deleted: boolean }
const iso = (s: string): string | null => { const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z'); };
const RECORD = /\x1e(?=[0-9a-f]{40,64}\x1f)/; // a record starts with a commit id: a control character inside a name or message cannot forge one

/** Commits of the first-parent line that changed the file (a merge counts when it changed it against its first parent), with the path the file had in each: oldest first.
 * `-z` keeps every name raw (no quoting); the author date is the revision date. `cut` when more than `max` exist (the oldest are dropped). */
export function logOf(root: string, file: string, max: number): { entries: Entry[]; cut: boolean } {
  const text = git(root, ['log', '-z', '-m', '--first-parent', '--follow', '--name-status', '-M', `--max-count=${max + 1}`, '--format=%x1e%H%x1f%aI%x1f%an%x1f%B%x1f', '--', file]).toString('utf8');
  const entries: Entry[] = [];
  for (const rec of text.split(RECORD)) {
    const end = rec.indexOf('\x1f\0\n');
    if (end < 0) continue;
    const f = rec.slice(0, end).replace(/^\x1e/, '').split('\x1f'), tok = rec.slice(end + 3).split('\0');
    if (!OID.test(f[0] as string)) continue;
    let p: string | undefined, st = '';
    for (let i = 0; i < tok.length && tok[i];) { st = tok[i] as string; if (st[0] === 'R' || st[0] === 'C') { p = tok[i + 2]; i += 3; } else { p = tok[i + 1]; i += 2; } }
    const date = iso(f[1] as string);
    if (!date || !p || p.includes('�')) continue;
    entries.push({ commit: f[0] as string, date, by: f[2] as string, message: f.slice(3).join('\x1f'), path: p, deleted: st === 'D' });
  }
  const cut = entries.length > max;
  return { entries: entries.slice(0, max).reverse(), cut };
}

/** The blobs of `commit:path` specs, text or null (absent, not a blob, over the size cap, binary). A path with a line break cannot go through the line protocol of
 * `cat-file --batch` and is read one by one. A non-blob answer (a path that became a directory, a submodule) still has its body skipped, so later answers stay in step. */
export function blobs(root: string, specs: readonly string[]): Array<string | null> {
  const res: Array<string | null> = specs.map(() => null), plain = specs.map((x, i) => (x.includes('\n') ? -1 : i)).filter((i) => i >= 0);
  const text = (b: Buffer): string | null => (b.length <= BLOB_MAX && !b.includes(0) ? b.toString('utf8') : null);
  for (const i of specs.keys()) if (!plain.includes(i) && specs[i]) { try { res[i] = text(git(root, ['cat-file', 'blob', specs[i] as string])); } catch { res[i] = null; } }
  if (!plain.length) return res;
  const out = git(root, ['cat-file', '--batch'], `${plain.map((i) => specs[i]).join('\n')}\n`);
  let at = 0;
  for (const i of plain) {
    const nl = out.indexOf(10, at);
    if (nl < 0) break;
    const head = out.subarray(at, nl).toString('latin1').split(' ');
    at = nl + 1;
    if (head.length !== 3) continue; // `<spec> missing` or `ambiguous`: no body
    const size = Number(head[2]);
    if (!Number.isInteger(size) || size < 0) break;
    if (head[1] === 'blob') res[i] = text(out.subarray(at, at + size));
    at += size + 1;
  }
  return res;
}

export function isShallow(root: string): boolean { return git(root, ['rev-parse', '--is-shallow-repository']).toString().trim() === 'true'; }

/** Walk the first-parent history of every spec file. A shallow clone gives `SHALLOW` and no cache; an unborn HEAD gives an empty cache; a file with no commit is skipped;
 * cuts (files, revisions, pairs) are reported, never silent. Blobs are read and parsed in chunks, so a long history never sits in memory at once. */
export function collectHistory(root: string, opts: HistoryOpts, limits: Limits = {}): HistoryResult {
  if (isShallow(root)) return { cache: null, problems: ['SHALLOW the clone is shallow: history is incomplete; run `git fetch --unshallow` and repeat'] };
  const maxFiles = limits.files ?? MAX_FILES, maxRevs = limits.revisions ?? MAX_REVISIONS, chunk = limits.chunk ?? CHUNK;
  const cache: HistoryCache = { version: 1, cut: { files: 0, revisions: [] }, specs: Object.create(null) as Record<string, SpecEntry> };
  const problems: string[] = [];
  if (!gitOk(root, ['rev-parse', '--verify', '-q', 'HEAD'])) { problems.push('NO_COMMITS the repository has no commit yet: nothing to read'); return { cache, problems }; }
  const all = specFiles(root), files = all.slice(0, maxFiles);
  cache.cut.files = all.length - files.length;
  for (const file of files) {
    const { entries, cut } = logOf(root, file, maxRevs);
    if (!entries.length) continue; // staged or untracked-in-history: no commit to read
    const b = fileHistoryBuilder(file, opts, limits.pairs ?? PAIR_BUDGET);
    for (let at = 0; at < entries.length; at += chunk) {
      const part = entries.slice(at, at + chunk), live = part.filter((e) => !e.deleted), texts = blobs(root, live.map((e) => `${e.commit}:${e.path}`));
      let k = 0;
      for (const e of part) b.add({ commit: e.commit, date: e.date, by: e.by, message: e.message, path: e.path, text: e.deleted ? null : (texts[k++] ?? null) });
    }
    const h = b.done();
    if (cut) cache.cut.revisions.push(file);
    problems.push(...h.problems);
    cache.specs[file] = { path: file, criteria: h.criteria, candidates: h.candidates };
  }
  return { cache, problems };
}

const cachePath = (ctx: Ctx): { dir: string; file: string } => { const dir = path.join(ctx.dir, 'cache'); return { dir, file: path.join(dir, HISTORY_FILE) }; };

/** The cache as written (no timestamp: two runs on one history give the same bytes), or null when it would be over `max` bytes: a cache that reads back as damaged is never written. */
export function serializeHistory(cache: HistoryCache, max: number = CACHE_MAX): string | null {
  const text = `${JSON.stringify(cache)}\n`;
  return Buffer.byteLength(text) > max ? null : text;
}

export function writeHistory(ctx: Ctx, text: string): void {
  const { dir, file } = cachePath(ctx);
  assertInside(ctx.root, dir);
  try { if (fs.lstatSync(dir).isSymbolicLink()) throw new PlangraphError('DATA', 'cache: is a symlink, not a directory'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomicSafe(file, text, { root: ctx.root, mode: 0o600 });
}

/** The stored history: undefined when none was built, null when the cache cannot be read (damaged, a symlink, too large, wrong shape). */
export function readHistory(ctx: Ctx): HistoryCache | null | undefined {
  let text: string;
  try { text = readCapped(cachePath(ctx).file, CACHE_MAX, { follow: false }); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null; }
  try {
    const j = JSON.parse(text) as Partial<HistoryCache> | null;
    if (!j || j.version !== 1 || typeof j.specs !== 'object' || j.specs === null || Array.isArray(j.specs) || !j.cut || !Array.isArray(j.cut.revisions)) return null;
    for (const s of Object.values(j.specs)) {
      if (!s || typeof s.path !== 'string' || typeof s.criteria !== 'object' || s.criteria === null || !Array.isArray(s.candidates)) return null;
      for (const revs of Object.values(s.criteria)) if (!Array.isArray(revs) || !revs.every((r) => r && typeof r.date === 'string' && typeof r.commit === 'string' && (CHANGES as readonly string[]).includes(r.change))) return null;
    }
    return j as HistoryCache;
  } catch { return null; }
}

const line = (s: unknown, n = 60): string => oneLine(s, n);
const lastLive = (revs: readonly Revision[]): boolean => revs.at(-1)?.change !== 'removed';

/** Counts per change, the criteria changed in the last `days` days, cuts and renumbering candidates. `criteria` counts the refs that exist now (last revision not `removed`). Free text sits inside a fence. */
export function printBuild(ctx: Ctx, cache: HistoryCache, days: number, all: boolean, extra: readonly string[] = []): { criteria: number; revisions: number; byChange: Record<Change, number>; recent: number } {
  const byChange = Object.fromEntries(CHANGES.map((c) => [c, 0])) as Record<Change, number>;
  let criteria = 0, revisions = 0, recent = 0;
  const since = new Date(ctx.now().getTime() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (const s of Object.values(cache.specs)) {
    recent += changedSince(s.criteria, since).length;
    for (const revs of Object.values(s.criteria)) { revisions += revs.length; if (lastLive(revs)) criteria++; for (const r of revs) byChange[r.change]++; }
  }
  const out = ctx.io.out;
  out(`history: ${Object.keys(cache.specs).length} spec file(s), ${criteria} criteria now, ${revisions} revision(s)`);
  out(`  ${CHANGES.map((c) => `${c} ${byChange[c]}`).join(', ')}`);
  out(`changed in the last ${days} day(s): ${recent} criteria`);
  if (cache.cut.files) out(`CUT_FILES ${cache.cut.files} spec file(s) over the ${MAX_FILES}-file bound were not read`);
  const lines = [...cache.cut.revisions.map((k) => `CUT_REVISIONS ${line(k, 100)} (more than ${MAX_REVISIONS} revisions: the oldest are not read)`), ...extra.map((x) => line(x, 200)),
    ...Object.values(cache.specs).flatMap((s) => s.candidates.map((c) => `RENUMBER_CANDIDATE ${line(c.spec, 100)} ${line(c.from, 64)} -> ${line(c.to, 64)} similarity ${c.similarity} commit ${c.commit.slice(0, 12)}`))];
  const shown = all ? lines : lines.slice(0, LISTED);
  if (shown.length) ctx.io.outBlock(fenceBlock('history', shown));
  if (lines.length > shown.length) out(`... ${lines.length - shown.length} more (-v prints all)`);
  return { criteria, revisions, byChange, recent };
}

/** The spec keys (full paths) a `--spec` value selects: the full path, or every file with that stem. */
export const specMatches = (cache: HistoryCache, spec: string | undefined): string[] => Object.keys(cache.specs).filter((k) => spec === undefined || k === spec || stemOf(k) === spec).sort();

/** The revisions of one criterion as a table, one section per spec that holds it. Several specs matching `--spec` by stem is AMBIGUOUS_SPEC. Returns the number of specs shown. */
export function printShow(ctx: Ctx, cache: HistoryCache, ref: string, spec: string | undefined): number {
  const sel = specMatches(cache, spec);
  if (spec !== undefined && sel.length > 1) {
    ctx.io.out(`AMBIGUOUS_SPEC ${sel.length} spec files have the stem ${line(spec, 64)}: pass the full path with --spec`);
    ctx.io.outBlock(fenceBlock('history', sel.map((k) => line(k, 200))));
    throw usage('--spec matches more than one spec file');
  }
  const hits = sel.filter((k) => own((own(cache.specs, k) as SpecEntry).criteria, ref));
  if (!hits.length) { ctx.io.out(`no history for ${line(ref, 64)}${spec === undefined ? '' : ` in ${line(spec, 64)}`} (renumbered or never read? plangraph ingest history-reqs lists the candidates)`); return 0; }
  for (const key of hits) {
    const rows = (own((own(cache.specs, key) as SpecEntry).criteria, ref) as Revision[]).map((r) => {
      const why = [r.tickets?.length ? `tickets ${r.tickets.join(',')}` : '', r.decisions?.length ? `decisions ${r.decisions.join(',')}` : '', r.from_ref ? `from ${r.from_ref}` : ''].filter(Boolean).join('; ');
      return line(`${r.date} ${r.commit.slice(0, 8)} ${r.change.padEnd(10)} ${r.prev_hash ? `${r.prev_hash.slice(0, 8)} -> ` : ''}${r.text_hash.slice(0, 8)}${r.by ? `  ${r.by}` : ''}${why ? `  [${why}]` : ''}`, 220);
    });
    ctx.io.out(`${line(key, 100)} ${line(ref, 64)}: ${rows.length} revision(s)`);
    ctx.io.outBlock(fenceBlock('history', rows));
  }
  return hits.length;
}

const CRIT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
type HistOpts = { spec?: string; since?: number; prune?: boolean; verbose?: boolean; json?: boolean };

/** `ingest history-reqs`: rebuild the cache (the only write, in the derived cache) and print counts; `history-reqs CRITERION [--spec STEM]`: print one criterion from the cache, no git run. */
export async function historyReqs(ctx: Ctx, args: { values: HistOpts; positionals: string[] }): Promise<number> {
  const [, ref, extra] = args.positionals;
  if (extra !== undefined) throw usage('usage: plangraph ingest history-reqs [CRITERION [--spec STEM]] [--since DAYS]');
  if (args.values.prune) throw usage('--prune goes with `ingest requirements DOC`');
  const all = Boolean(args.values.verbose || args.values.json);
  if (ref !== undefined) {
    if (!CRIT.test(ref)) throw usage('history-reqs CRITERION: a criterion id of letters, digits and . _ - (at most 64), such as CA12');
    const cache = readHistory(ctx);
    if (cache === undefined) { ctx.io.out('no history built: run `plangraph ingest history-reqs`'); return 0; }
    if (cache === null) throw new PlangraphError('DATA', 'history cache is damaged: run `plangraph ingest history-reqs` to rebuild it');
    const n = printShow(ctx, cache, ref, args.values.spec);
    const specs: Record<string, Revision[]> = {};
    for (const k of specMatches(cache, args.values.spec)) { const r = own((own(cache.specs, k) as SpecEntry).criteria, ref); if (r) Object.defineProperty(specs, k, { value: r, enumerable: true, writable: true, configurable: true }); }
    ctx.io.data?.({ criterion: ref, specs, shown: n });
    return 0;
  }
  if (args.values.spec !== undefined) throw usage('--spec goes with a criterion: `ingest history-reqs CA12 --spec STEM`');
  const { needBrain } = await import('./shared.ts');
  needBrain(ctx);
  const sec = (ctx.config() as { requirements?: unknown }).requirements as { criteria_heading?: unknown; id_pattern?: unknown } | null | undefined;
  const hid = readHistoryIds(ctx.config());
  sayBadConfig(ctx, hid.bad); // once per run: the key name only, the default is used
  const opts: HistoryOpts = { ids: hid, ...(typeof sec?.criteria_heading === 'string' ? { headingPattern: sec.criteria_heading } : {}), ...(typeof sec?.id_pattern === 'string' ? { idPattern: sec.id_pattern } : {}) };
  const { cache, problems } = collectHistory(ctx.root, opts);
  if (!cache) { for (const p of problems) ctx.io.out(line(p, 200)); ctx.io.data?.({ shallow: true }); return 0; } // no history in a shallow clone: a plain problem, nothing written
  const days = args.values.since ?? 30, text = serializeHistory(cache);
  if (text !== null) writeHistory(ctx, text);
  const s = printBuild(ctx, cache, days, all, problems);
  if (text === null) ctx.io.out(`CUT_CACHE the history is over ${CACHE_MAX / 1024 / 1024} MiB: not written (the previous cache, if any, is kept)`);
  ctx.io.data?.({ specs: Object.keys(cache.specs).length, ...s, days, cut: cache.cut, written: text !== null });
  return 0;
}
