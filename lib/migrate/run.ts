// `plangraph maintain migrate`: apply the ordered steps of lib/migrate/steps.ts to the source-of-truth files of a graph directory.
// Safety, in order: nothing is read for writing before the store lock is held; the whole new state is computed in memory first (a step that throws
// writes nothing); a backup exists before anything is applied (a git commit in the graph repository, or a copy of the affected files); every rewrite
// and the format.json bump are one staged transaction (lib/store2/txn.ts: temp files, a journal, atomic renames, rolled forward or back by the next
// writer); the index is rebuilt last. A file is never deleted. A second run finds the format current and changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { FORMAT_FILE, FORMAT_VERSION, formatText, readFormat } from '../store.ts';
import { readDataCapped } from '../jsonl.ts';
import { makeGit } from '../gitsafe.ts';
import { withTxn } from '../store2/txn.ts';
import { STEPS, checkSteps, oldestSupported } from './steps.ts';
import type { MigrationStep } from './steps.ts';

export type MigrateCode = 'NO_GRAPH' | 'TOO_NEW' | 'NO_PATH' | 'BAD_TARGET' | 'NEEDS_BACKUP' | 'BACKUP_FAILED' | 'TOO_BIG';
export class MigrateError extends Error { declare code: MigrateCode; constructor(code: MigrateCode, msg: string) { super(msg); this.code = code; } }

export interface MigrateOptions {
  /** The registry; tests inject synthetic steps. */
  steps?: readonly MigrationStep[];
  /** The format this tool writes (default FORMAT_VERSION). */
  latest?: number;
  /** Stop at this format (default: the latest). */
  to?: number;
  dryRun?: boolean;
  /** Copy the affected files here instead of committing in git; the directory must be absent or empty and outside the graph directory. */
  backupDir?: string;
  /** The index rebuild after a migration; default `buildIndex`. */
  rebuild?: (dir: string) => void | Promise<void>;
  /** Largest total size of rewritten text staged in one transaction (default 512 MiB). */
  maxBytes?: number;
}
export interface StepReport { id: string; from: number; to: number; summary: string; files: string[] }
export interface MigrateReport {
  status: 'current' | 'dry-run' | 'migrated';
  from: number;
  to: number;
  steps: StepReport[];
  /** What the backup was: `git commit <hash>` or `copy <dir>`; null for a dry run or nothing to do. */
  backup: string | null;
  /** Files that were skipped because they are symlinks or unreadable. */
  skipped: string[];
  /** Set when the index could not be rebuilt after the data was migrated. */
  indexNote: string | null;
}

const TOP_DIRS = ['nodes', 'events', 'runs', 'schedules', 'history'];
const FILE_CAP = 64 * 1024 * 1024;
const DEFAULT_MAX = 512 * 1024 * 1024;

/** The source-of-truth files of a graph directory (graph-relative, sorted): the five data directories and the top-level .json and .jsonl files except format.json. Symlinks are reported, not followed. */
export function sourceFiles(dir: string): { files: string[]; skipped: string[] } {
  const files: string[] = [], skipped: string[] = [];
  const walk = (rel: string): void => {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const r = `${rel}/${e.name}`; if (e.isDirectory()) walk(r); else if (e.isFile()) files.push(r); else skipped.push(r); }
  };
  for (const d of TOP_DIRS) walk(d);
  let top: fs.Dirent[] = []; try { top = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* checked by the caller */ }
  for (const e of top) if ((e.name.endsWith('.json') || e.name.endsWith('.jsonl')) && e.name !== FORMAT_FILE) { if (e.isFile()) files.push(e.name); else skipped.push(e.name); }
  return { files: files.sort(), skipped: skipped.sort() };
}

interface Plan { chain: MigrationStep[]; steps: StepReport[]; writes: Map<string, string>; skipped: string[] }
/** Runs the chain over every source file in memory. Nothing is written. */
function plan(dir: string, chain: MigrationStep[], maxBytes: number): Plan {
  const { files, skipped } = sourceFiles(dir), steps: StepReport[] = chain.map((s) => ({ id: s.id, from: s.from, to: s.to, summary: s.summary, files: [] }));
  const writes = new Map<string, string>(); let bytes = 0;
  for (const rel of files) {
    let text: string;
    try { text = readDataCapped(path.join(dir, rel), FILE_CAP); } catch { skipped.push(rel); continue; }
    let cur = text;
    chain.forEach((s, i) => {
      if (!s.select(rel)) return;
      const next = s.transform(rel, cur);
      if (typeof next !== 'string') throw new TypeError(`migration step ${s.id}: transform of ${rel} did not return text`);
      if (next !== cur) { (steps[i] as StepReport).files.push(rel); cur = next; }
    });
    if (cur !== text) {
      bytes += Buffer.byteLength(cur);
      if (bytes > maxBytes) throw new MigrateError('TOO_BIG', `the migration would rewrite more than ${Math.floor(maxBytes / 1048576)} MiB in one transaction; nothing was written`);
      writes.set(rel, cur);
    }
  }
  return { chain, steps, writes, skipped: skipped.sort() };
}

/** The backup that exists before the first write: a git commit when the graph is in a git repository and its files are all committed, else a copy to `backupDir`. */
function backUp(dir: string, from: number, to: number, writes: ReadonlyMap<string, string>, backupDir: string | undefined): string {
  if (backupDir !== undefined) {
    const dest = path.resolve(backupDir), here = path.resolve(dir);
    if (dest === here || dest.startsWith(here + path.sep)) throw new MigrateError('BACKUP_FAILED', '--backup DIR must be outside the graph directory');
    let present: string[] = []; try { present = fs.readdirSync(dest); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new MigrateError('BACKUP_FAILED', '--backup DIR is not a directory'); }
    if (present.length) throw new MigrateError('BACKUP_FAILED', '--backup DIR must be empty or not exist yet: it is never overwritten');
    for (const rel of [...writes.keys(), FORMAT_FILE]) { const to2 = path.join(dest, rel); fs.mkdirSync(path.dirname(to2), { recursive: true }); fs.copyFileSync(path.join(dir, rel), to2); }
    return `copy ${backupDir}`;
  }
  const git = makeGit(dir);
  const refuse = (why: string): never => { throw new MigrateError('NEEDS_BACKUP', `${why}: commit your graph, or pass --backup DIR to copy the files that change; nothing was written`); };
  let inside = false; try { inside = git('rev-parse', '--is-inside-work-tree').trim() === 'true'; } catch { /* not a repository */ }
  if (!inside) return refuse('the graph directory is not in a git repository');
  let dirty = ''; try { dirty = git('status', '--porcelain', '--', '.', ':(exclude).txn'); } catch { return refuse('git could not read the state of the graph directory'); }
  if (dirty.trim()) return refuse('the graph directory has uncommitted changes');
  let staged = ''; try { staged = git('diff', '--cached', '--name-only'); } catch { return refuse('git could not read the staging area'); }
  if (staged.trim()) return refuse('files are staged in the repository, and a restore point must not commit them');
  try {
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--no-verify', '-q', '-m', `plangraph: restore point before migrating the graph from format ${from} to ${to}`);
    return `git commit ${git('rev-parse', '--short', 'HEAD').trim()}`;
  } catch { return refuse('git could not make the backup commit (is user.name and user.email set?)'); }
}

/** Migrate the graph directory `dir`. Throws MigrateError for a refusal (nothing written) and FormatError for a damaged format.json. */
export async function migrateGraph(dir: string, opts: MigrateOptions = {}): Promise<MigrateReport> {
  const steps = opts.steps ?? STEPS, latest = opts.latest ?? FORMAT_VERSION;
  checkSteps(steps);
  const info = readFormat(dir);
  if (info.format_version === 0) throw new MigrateError('NO_GRAPH', 'no format.json here: there is nothing to migrate (plangraph setup init starts a new graph)');
  const v = info.format_version;
  if (v > latest) throw new MigrateError('TOO_NEW', `data format ${v} is newer than this tool supports (${latest}): upgrade the plangraph tool; nothing was changed`);
  const target = opts.to ?? latest;
  if (!Number.isInteger(target) || target < v || target > latest) throw new MigrateError('BAD_TARGET', `--to ${String(opts.to)} is not between the graph's format ${v} and the latest ${latest}`);
  const done = (status: MigrateReport['status']): MigrateReport => ({ status, from: v, to: v, steps: [], backup: null, skipped: [], indexNote: null });
  if (v === target) return done('current');
  const oldest = oldestSupported(steps, latest);
  if (v < oldest) throw new MigrateError('NO_PATH', `data format ${v} is older than the oldest format this plangraph migrates (${oldest}): there is no migration path; rebuild the graph from its sources with plangraph setup takeover`);
  const chain = steps.filter((s) => s.from >= v && s.to <= target), maxBytes = opts.maxBytes ?? DEFAULT_MAX;
  if (!chain.length || (chain.at(-1) as MigrationStep).to !== target) throw new MigrateError('NO_PATH', `no migration path from format ${v} to ${target}; rebuild the graph from its sources with plangraph setup takeover`);
  if (opts.dryRun) { const p = plan(dir, chain, maxBytes); return { ...done('dry-run'), to: target, steps: p.steps, skipped: p.skipped }; }

  let report: MigrateReport | undefined;
  withTxn(dir, (tx) => {
    // under the store lock: re-read the format (another writer may have migrated meanwhile), plan, back up, then stage
    const now = readFormat(dir).format_version;
    if (now !== v) throw new MigrateError('NO_PATH', `the graph changed format while waiting for the lock (now ${now}); run the command again`);
    const p = plan(dir, chain, maxBytes);
    const backup = backUp(dir, v, target, p.writes, opts.backupDir);
    for (const [rel, text] of p.writes) tx.write(rel, text);
    const minReader = Math.max(info.min_reader, ...chain.map((s) => s.minReader ?? 0));
    tx.write(FORMAT_FILE, formatText({ ...info, format_version: target, min_reader: minReader }));
    report = { status: 'migrated', from: v, to: target, steps: p.steps, backup, skipped: p.skipped, indexNote: null };
  });
  const out = report as unknown as MigrateReport; // set by the callback, which ran to its end or threw
  try { await (opts.rebuild ?? (async (d: string) => { (await import('../../src/db.ts')).buildIndex({ dir: d }); }))(dir); }
  catch (e) { out.indexNote = `the data was migrated but the index could not be rebuilt (${(e as Error).message}); run plangraph maintain build`; }
  return out;
}
