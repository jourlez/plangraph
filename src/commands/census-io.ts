// The command-side half of the census (lib/ingest/census.ts is pure): lists the repository's files with git (argument arrays, never a shell
// string), reads the first 2 KiB of each text file, stores the rows in the derived cache .plangraph/cache/census.json (git-ignored, 0600, written
// atomically, a symlinked cache directory or file refused) and prints the per-role table. Repository text is untrusted: a path is printed
// only inside a fence.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readCapped } from '../../lib/jsonl.ts';
import { writeAtomicSafe, assertInside } from '../../lib/fsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { HEAD_BYTES, ROLES, summarize, collectMentions } from '../../lib/ingest/census.ts';
import type { CensusInput, CensusRow, CensusSummary } from '../../lib/ingest/census.ts';
import { PlangraphError } from '../errors.ts';
import { fenceBlock, usage } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { PlanStore } from '../../lib/planstore.ts';

const CENSUS_FILE = 'census.json';
const CACHE_MAX = 256 * 1024 * 1024;
const LISTED = 20; // paths printed per list without -v

const gitZ = (root: string, args: string[]): Buffer[] => {
  let out: Buffer;
  try { out = execFileSync('git', ['-C', root, ...args], { maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }); } // raw bytes: a name that is not UTF-8 must stay itself
  catch { throw usage('census needs a git repository: `git ls-files` failed here'); }
  const names: Buffer[] = []; let at = 0;
  for (let i = out.indexOf(0, at); i >= 0; i = out.indexOf(0, at)) { if (i > at) names.push(out.subarray(at, i)); at = i + 1; }
  if (at < out.length) names.push(out.subarray(at));
  return names;
};

const STRICT = new TextDecoder('utf-8', { fatal: true });
const hex = (b: number): string => `\\x${b.toString(16).padStart(2, '0')}`;
/**
 * The printable form of a path as git gave it: valid UTF-8 stays as is; an invalid byte, a control character (a newline in a name) and a
 * backslash become `\xNN` (the backslash as `\\`), so two different names never print alike and a name never carries a line break.
 */
export function escapeName(raw: Buffer): string {
  let out = '';
  for (let i = 0; i < raw.length;) {
    const c = raw[i] as number;
    if (c < 0x80) { out += c < 0x20 || c === 0x7f ? hex(c) : c === 0x5c ? '\\\\' : String.fromCharCode(c); i++; continue; }
    const n = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc2 ? 2 : 0;
    let ok = n > 0 && i + n <= raw.length;
    if (ok) { try { out += STRICT.decode(raw.subarray(i, i + n)); } catch { ok = false; } } // overlong, surrogate and stray continuation bytes fail here
    if (ok) i += n; else { out += hex(c); i++; }
  }
  return out;
}

/** A listed path: `path` is the printable form (rows, output, mentions), `raw` the bytes git gave, used for every file system call. */
export interface Listed extends CensusInput { raw: Buffer }
const SLASH = 0x2f;
const parentOf = (raw: Buffer): Buffer => { const i = raw.lastIndexOf(SLASH); return i < 0 ? Buffer.alloc(0) : raw.subarray(0, i); };

/** File system access confined to the repository: the real path of a file's parent directory must sit under the real path of the root, so a directory replaced by a symlink out of the tree is never followed. */
export function repoFs(root: string) {
  const rootReal = fs.realpathSync(root, { encoding: 'buffer' }), rootB = Buffer.from(root);
  const under = Buffer.concat([rootReal, Buffer.from('/')]);
  const verdict = new Map<string, boolean | 'gone'>(); // parent directory (bytes, latin1 key) -> inside the root, outside, or gone
  const abs = (raw: Buffer): Buffer => Buffer.concat([rootB, Buffer.from('/'), raw]);
  const inside = (raw: Buffer): boolean | 'gone' => {
    const parent = parentOf(raw), key = parent.toString('latin1');
    let v = verdict.get(key);
    if (v === undefined) {
      try { const real = fs.realpathSync(parent.length ? abs(parent) : rootB, { encoding: 'buffer' }); v = real.equals(rootReal) || real.subarray(0, under.length).equals(under); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') v = 'gone'; else throw e; }
      verdict.set(key, v);
    }
    return v;
  };
  const refuse = (): never => { throw Object.assign(new Error('path escapes the repository'), { code: 'ESCAPE' }); };
  return {
    /** lstat of the file itself (never through an outside directory): null when it is gone. */
    lstat(raw: Buffer): fs.Stats | null {
      const v = inside(raw); if (v === 'gone') return null; if (!v) refuse();
      try { return fs.lstatSync(abs(raw)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
    },
    /** The first 2 KiB of a regular file as text; null for a binary file (a NUL byte), a file gone from the working tree, or one that is not regular (a FIFO or device is never opened blocking). Other failures throw: the row is then unaccounted. */
    head(raw: Buffer): string | null {
      const v = inside(raw); if (v === 'gone') return null; if (!v) refuse();
      const file = abs(raw);
      let st: fs.Stats; try { st = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
      if (!st.isFile()) return null;
      let fd: number;
      try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0)); } // NONBLOCK: a file swapped for a FIFO after the lstat must not hang
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
      try {
        if (!fs.fstatSync(fd).isFile()) return null;
        const buf = Buffer.alloc(HEAD_BYTES), n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
        return buf.subarray(0, n).includes(0) ? null : buf.subarray(0, n).toString('utf8');
      } finally { fs.closeSync(fd); }
    },
  };
}

/** The names of every path of the repository, no file read: tracked, untracked and not ignored, then ignored ones (a directory once, with a trailing `/`). The census cache itself is left out, so a second run sees the same names. */
export function listNames(root: string, cacheRel: string): Array<{ path: string; raw: Buffer; ignored: boolean }> {
  const cacheDir = `${cacheRel.slice(0, cacheRel.lastIndexOf('/'))}/`;
  const tracked = gitZ(root, ['ls-files', '-z']), others = gitZ(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  const ignored = gitZ(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  // the cache directory as git lists it (ignored, once) is left out while it holds only census files: the first run would otherwise not list it and the second would
  const onlyCensus = (): boolean => { try { return fs.readdirSync(path.join(root, cacheDir)).every((n) => n === CENSUS_FILE || n.startsWith(`${CENSUS_FILE}.tmp-`)); } catch { return true; } };
  const seen = new Set<string>(), out: Array<{ path: string; raw: Buffer; ignored: boolean }> = [];
  const add = (raw: Buffer, ign: boolean): void => {
    const key = raw.toString('latin1'); // the bytes, not the printable form: two names that differ in an invalid byte are two files
    if (seen.has(key)) return;
    seen.add(key);
    const p = escapeName(raw);
    if (p === cacheRel || p.startsWith(`${cacheRel}.tmp-`) || (p === cacheDir && onlyCensus())) return;
    out.push({ path: p, raw, ignored: ign });
  };
  for (const r of tracked) add(r, false);
  for (const r of others) add(r, false);
  for (const r of ignored) add(r, true);
  return out;
}

/** Every path with its size and kind (symlink, submodule, special file, ignored), sorted by printable path. */
export function listFiles(root: string, cacheRel: string, rfs = repoFs(root)): Listed[] {
  const out: Listed[] = [];
  for (const n of listNames(root, cacheRel)) {
    let kind: CensusInput['kind'] | undefined = n.ignored ? 'ignored' : undefined, bytes = 0;
    if (!n.ignored) {
      try {
        const st = rfs.lstat(n.raw);
        if (st?.isSymbolicLink()) kind = 'symlink'; else if (st?.isDirectory()) kind = 'submodule'; else if (st && !st.isFile()) kind = 'special'; else if (st) bytes = st.size;
      } catch (e) { if ((e as { code?: unknown } | null)?.code !== 'ESCAPE') throw e; /* the row's head read raises it again: unaccounted */ }
    }
    out.push({ path: n.path, raw: n.raw, bytes, ...(kind ? { kind } : {}) });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The head reader for buildCensus over a listing: the printable path finds the raw bytes. */
export function headReader(root: string, files: readonly Listed[], rfs = repoFs(root)): (p: string) => string | null {
  const raw = new Map(files.map((f) => [f.path, f.raw] as const));
  return (p) => rfs.head(raw.get(p) as Buffer); // every path buildCensus asks for came from this listing
}

export const cachePaths = (ctx: Ctx): { dir: string; file: string; rel: string } => {
  const dir = path.join(ctx.dir, 'cache'), file = path.join(dir, CENSUS_FILE);
  return { dir, file, rel: path.relative(ctx.root, file).split(path.sep).join('/') };
};

/** Stores the rows (no timestamp: two runs on one tree write the same bytes). */
export function writeCensus(ctx: Ctx, rows: readonly CensusRow[]): void {
  const { dir, file } = cachePaths(ctx);
  assertInside(ctx.root, dir); // before any mkdir: a plan directory or cache directory that is a symlink out of the repository is refused
  try { if (fs.lstatSync(dir).isSymbolicLink()) throw new PlangraphError('DATA', 'cache: is a symlink, not a directory'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomicSafe(file, `${JSON.stringify({ version: 1, rows })}\n`, { root: ctx.root, mode: 0o600 });
}

/** The stored rows: undefined when no census was built, null when the cache cannot be read (damaged, a symlink, too large). */
export function readCensus(ctx: Ctx): CensusRow[] | null | undefined {
  const { file } = cachePaths(ctx);
  let text: string;
  try { text = readCapped(file, CACHE_MAX, { follow: false }); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null; }
  try {
    const j = JSON.parse(text) as { version?: unknown; rows?: unknown };
    if (j.version !== 1 || !Array.isArray(j.rows)) return null;
    const ok = (r: unknown): r is CensusRow => { const x = r as CensusRow | null; return !!x && typeof x.path === 'string' && typeof x.bytes === 'number' && typeof x.why === 'string' && typeof x.mined === 'boolean' && (x.role === 'unaccounted' || (ROLES as readonly string[]).includes(x.role)) && !!x.mentionedBy; };
    return j.rows.every(ok) ? (j.rows as CensusRow[]) : null;
  } catch { return null; }
}

/** The ids that name each repo path, from the criteria, decisions and plan refs of the store. */
export function readMentions(store: PlanStore, known?: ReadonlySet<string>): ReturnType<typeof collectMentions> {
  const [reqs, decs, refs] = store.readKinds(['requirement', 'decision', 'ref'], { defaults: false });
  const idOf = (r: Record<string, unknown>): string => (typeof r.id === 'string' ? r.id : '');
  return collectMentions({
    requirements: (reqs ?? []).filter((r) => r.status !== 'dropped').map((r) => ({ id: idOf(r), source: r.source })),
    decisions: (decs ?? []).map((r) => ({ id: idOf(r), source: r.source })),
    refs: (refs ?? []).map((r) => ({ key: typeof r.key === 'string' ? r.key : '', files: r.files, plans: r.plans })),
    ...(known ? { known } : {}),
  });
}

/** Counts per role (mined / indexed only / nothing in the graph names it), `unaccounted: N`, then the listed paths inside a fence. */
export function printCensus(ctx: Ctx, rows: readonly CensusRow[], all: boolean): CensusSummary {
  const s = summarize(rows), out = ctx.io.out;
  const own = s.byRole.graph, repo = Object.entries(s.byRole).filter(([role]) => role !== 'graph').map(([, c]) => c); // plangraph's own store is the output: its size grows with every run, so the headline is the repository
  out(`census: ${s.total - (own?.files ?? 0)} file(s), ${repo.reduce((n, c) => n + c.mined, 0)} mined, ${repo.reduce((n, c) => n + c.indexed, 0)} indexed only`);
  for (const [role, c] of Object.entries(s.byRole)) out(`  ${role.padEnd(10)} ${String(c.files).padStart(6)} files  ${role === 'graph' ? "plangraph's own store, not counted above" : `${c.mined} mined, ${c.indexed} indexed only, ${c.unmentioned} not named by the graph`}`);
  out(`unaccounted: ${s.unaccounted.length}`);
  const lines = [...s.unaccounted.map((u) => `UNACCOUNTED ${oneLine(u.path, 200)} (${oneLine(u.why, 80)})`), ...(all ? s.noRole.map((p) => `NO_ROLE ${oneLine(p, 200)}`) : [])]; // files with role `other` are counted in the table; only -v lists them, so a plain run stays inside the 40-line output
  const shown = all ? lines : lines.slice(0, LISTED);
  if (shown.length) ctx.io.outBlock(fenceBlock('census', shown)); // paths come from the repository: fenced
  if (lines.length > shown.length) out(`... ${lines.length - shown.length} more (-v prints all)`);
  return s;
}
