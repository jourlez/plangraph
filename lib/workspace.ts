// lib/workspace.ts: the workspace graph of plangraph 3.0 (docs/superpowers/specs/2026-12-15-plangraph-3-0-workspace-graph-design.md section 4).
import fs from 'node:fs';
import path from 'node:path';
import { gitBytes } from './gitsafe.ts';
import { applyExclude, planExcludeBlock } from './bootstrap/exclude.ts';

type Env = Readonly<Record<string, string | undefined>>;

const isFile = (p: string): boolean => { try { return fs.lstatSync(p).isFile(); } catch { return false; } };

/** The workspace root of `cwd`: walking up, the first directory that holds `.plangraph/format.json` or a `.plangraphrc`; a cwd inside a `.plangraph`
 * directory (one that holds format.json) resolves to that directory's parent. Real path; null when nothing marks a workspace (the caller then falls back
 * to the nearest `.git`, then the cwd). A symlinked marker is not a marker. */
export function findWorkspaceRoot(cwd: string): string | null {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const inside = path.basename(d) === '.plangraph' && isFile(path.join(d, 'format.json'));
    if (inside || isFile(path.join(d, '.plangraph', 'format.json')) || isFile(path.join(d, '.plangraphrc'))) {
      try { return fs.realpathSync.native(inside ? path.dirname(d) : d); } catch { return null; }
    }
    if (path.dirname(d) === d) return null;
  }
}

const lstat = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

/** True when `dir` holds its own `.git` DIRECTORY (a workspace graph, made by `setup init --workspace`). A `.git` file or link is not one. */
export function isWorkspaceGraph(dir: string): boolean { return lstat(path.join(dir, '.git'))?.isDirectory() === true; }

// Every git call on a graph repository is pinned to it: a GIT_DIR (or GIT_WORK_TREE, GIT_INDEX_FILE ...) in the caller's environment, as a hook of the parent
// repository sets, would otherwise send `add` and `commit` into ANOTHER repository (lib/gitsafe.ts passes those names through). The caller's HOME and
// identity variables are forwarded so the user's own git identity is used, and the three switches that only turn configuration off (tests isolate with them).
function pinned(dir: string, env: Env): Record<string, string> {
  const g = path.join(dir, '.git'), out: Record<string, string> = { GIT_DIR: g, GIT_WORK_TREE: dir, GIT_INDEX_FILE: path.join(g, 'index'), GIT_COMMON_DIR: g, GIT_OBJECT_DIRECTORY: path.join(g, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: '', GIT_NAMESPACE: '' };
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE']) { const v = env[k]; if (typeof v === 'string' && v !== '') out[k] = v; }
  if (env.GIT_CONFIG_GLOBAL === '/dev/null') out.GIT_CONFIG_GLOBAL = '/dev/null';
  if (env.GIT_CONFIG_SYSTEM === '/dev/null') out.GIT_CONFIG_SYSTEM = '/dev/null';
  if (env.GIT_CONFIG_NOSYSTEM === '1' || env.GIT_CONFIG_NOSYSTEM === 'true') out.GIT_CONFIG_NOSYSTEM = env.GIT_CONFIG_NOSYSTEM;
  return out;
}

/** `git init` inside the graph directory. 'present' when it already is a repository; refuses a `.git` that is a file or a link. */
export function initGraphRepo(dir: string, env: Env = process.env): 'created' | 'present' {
  const st = lstat(path.join(dir, '.git'));
  if (st?.isDirectory()) return 'present';
  if (st !== null) throw Object.assign(new Error('the graph directory has a .git that is not a directory'), { code: 'NOT_A_REPO' });
  gitBytes(dir, ['init', '-q'], { env: pinned(dir, env) });
  return 'created';
}

/** Appends `/.plangraph/` to the workspace root's `.git/info/exclude` (local, never a tracked file) through the one marked block of lib/bootstrap/exclude.ts.
 * 'no-repo': the root has no `.git`; 'unsafe': it is a file or link, or `info` or `exclude` is not a plain file; nothing was written then. */
export function excludeFromParent(root: string): 'added' | 'present' | 'no-repo' | 'unsafe' {
  if (lstat(path.join(root, '.git')) === null) return 'no-repo';
  const plan = planExcludeBlock(root, 'add');
  if (plan === null) return 'unsafe';
  let now: string | null = null; try { now = fs.readFileSync(plan.file, 'utf8'); } catch { now = null; }
  if (now === plan.text) return 'present';
  return applyExclude(root, 'add') ? 'added' : 'unsafe';
}

export interface GraphCommit { added: number; changed: number; gone: number; message: string }
// A git run that is killed (a timeout, a closed session) leaves index.lock behind, and every later commit fails. No command here runs git for an hour, so an
// older lock in this private repository has no owner. A large first commit can take minutes, hence the long timeout.
const GIT_MS = 600_000, STALE_LOCK_MS = 3_600_000;
function dropStaleLock(file: string): void {
  const st = lstat(file);
  if (st?.isFile() && Date.now() - st.mtimeMs > STALE_LOCK_MS) fs.rmSync(file, { force: true });
}

/** ONE commit in the graph's own repository with everything that changed (derived files are in its .gitignore): `plangraph: <command> (<a> added, <c> changed,
 * <g> gone)`. null when `dir` is not a workspace graph or nothing changed. The author is the user's git identity, else `plangraph <plangraph@localhost>`;
 * signing is off and hooks never run (lib/gitsafe.ts); nothing is pushed. Throws what git throws. */
export function commitGraph(dir: string, command: string, env: Env = process.env): GraphCommit | null {
  if (!isWorkspaceGraph(dir)) return null;
  const pin = pinned(dir, env), run = (...a: string[]): string => gitBytes(dir, a, { env: pin, timeoutMs: GIT_MS }).toString('utf8');
  dropStaleLock(path.join(dir, '.git', 'index.lock'));
  dropStaleLock(path.join(dir, '.git', 'objects', 'maintenance.lock')); // left by a killed `git maintenance`: while it is there, git skips every later automatic run without a word
  run('add', '-A');
  const n = { added: 0, changed: 0, gone: 0 };
  for (const line of run('diff', '--cached', '--name-status', '--no-renames').split('\n')) { const s = line[0]; if (s === 'A') n.added++; else if (s === 'D') n.gone++; else if (s !== undefined) n.changed++; }
  if (n.added + n.changed + n.gone === 0) return null;
  const configured = (key: string): boolean => { try { return run('config', '--get', key).trim() !== ''; } catch { return false; } };
  const who = configured('user.name') && configured('user.email') ? [] : ['-c', 'user.name=plangraph', '-c', 'user.email=plangraph@localhost'];
  const message = `plangraph: ${command} (${n.added} added, ${n.changed} changed, ${n.gone} gone)`;
  run('-c', 'commit.gpgsign=false', ...NO_AUTO_PACK, ...who, 'commit', '-q', '--no-verify', '-m', message);
  return { ...n, message };
}

// git packs a repository by itself at the end of a commit, once about 6,700 loose objects exist. Where git cannot go to the background (Windows) that work runs inside
// the commit, with no message; killed there (a hook has a time limit of seconds) it leaves objects/maintenance.lock, and from then on git skips the packing for good:
// measured, 36,874 loose objects and no pack after 789 commits. So a commit here never packs (NO_AUTO_PACK), and packGraph does it as a step of its own.
const NO_AUTO_PACK: readonly string[] = Object.freeze(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']);
/** When the graph repository is packed: from PACK_LOOSE loose objects on (git's own default for gc.auto), or from PACK_PACKS packs on (git's default for gc.autoPackLimit). */
export const PACK_LOOSE = 6700, PACK_PACKS = 50;
/** The most one run packs: PACK_BATCH_OBJECTS objects or PACK_BATCH_BYTES of loose files, whichever comes first, so one run is short and a killed run loses one batch. */
const PACK_BATCH_OBJECTS = 20_000, PACK_BATCH_BYTES = 128 << 20;
/** After a `git gc` that did not bring the packs under the limit (packs with a .keep file, a failure, a kill) the next one waits this long: GC_MARK in .git holds the time. */
const GC_WAIT_MS = 86_400_000, GC_MARK = 'plangraph-gc';
const FAN = /^[0-9a-f]{2}$/, LOOSE = /^[0-9a-f]{38}(?:[0-9a-f]{24})?$/, LISTED = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)(?: |$)/;
const names = (p: string): string[] => { try { return fs.readdirSync(p); } catch { return []; } };

/** How many loose objects and how many packs the graph's own repository holds; null when `dir` is not a workspace graph. Reads directory names only. */
export function graphObjects(dir: string): { loose: number; packs: number } | null {
  if (!isWorkspaceGraph(dir)) return null;
  const obj = path.join(dir, '.git', 'objects');
  let loose = 0;
  for (const d of names(obj)) if (FAN.test(d)) for (const f of names(path.join(obj, d))) if (LOOSE.test(f)) loose++;
  return { loose, packs: names(path.join(obj, 'pack')).filter((f) => f.endsWith('.pack')).length };
}

/** What git names a file of a pack it is still writing (`tmp_pack_`, `tmp_idx_` and the like, then six characters). */
const PACK_TEMP = /^tmp_(?:pack|idx|rev|mtimes|bitmap)_[A-Za-z0-9]{6}$/;
/** Removes the temp files a killed packing left in objects/pack: they can be as large as the batch, and only `git gc` would remove them, after two weeks. No command here runs git
 * for an hour, so an older one in this private repository has no writer (dropStaleLock: a regular file only, by name and age). One that cannot be removed is left. */
function dropPackTemps(obj: string): void {
  const dir = path.join(obj, 'pack');
  if (lstat(dir)?.isDirectory() !== true) return;
  for (const f of names(dir)) if (PACK_TEMP.test(f)) try { dropStaleLock(path.join(dir, f)); } catch { /* the next run tries again */ }
}

export interface GraphPack { how: 'pack' | 'gc'; loose: number; packs: number; packed: number }
export interface PackOptions { loose?: number; packs?: number; batchObjects?: number; batchBytes?: number; say?: (found: { loose: number; packs: number; how: 'pack' | 'gc' }) => void }
/** Keeps the object store of the graph's own repository bounded. Under `loose` loose objects and under `packs` packs: nothing, null. From `loose` loose objects on: one batch
 * of the objects that are not in a pack yet, newest commit first (`git rev-list --objects --unpacked`, the list `git repack` itself packs from, with the path of each file so
 * that versions of one file are stored as differences), goes into one new pack (`git pack-objects`), and `git prune-packed` removes the loose copies of what is now in a pack.
 * A batch ends at `batchObjects` objects or `batchBytes` of loose files, so a run is short and the next writing command takes the next batch. The commits go into the batch
 * that takes the last of the files: git lists the unpacked files of a commit only while the commit itself is not in a pack. Else, from `packs` packs on:
 * `git gc` makes one pack of all (git's own collection: it also drops unreachable objects older than two weeks). Neither removes anything a commit, the index or the reflog
 * names. First, whatever the counts, the temp files of a packing killed more than an hour ago are removed (dropPackTemps). A `git gc` that leaves the packs at the limit, or fails, is not run again for a day (GC_WAIT_MS). `say` is called before the slow part, with what was found. null when `dir` is not a workspace graph, nothing was to do, or git cannot list the objects. Throws what
 * git throws while it packs: the caller decides. */
export function packGraph(dir: string, env: Env = process.env, opts: PackOptions = {}): GraphPack | null {
  const found = graphObjects(dir);
  if (found === null) return null;
  const { loose = PACK_LOOSE, packs = PACK_PACKS, batchObjects = PACK_BATCH_OBJECTS, batchBytes = PACK_BATCH_BYTES } = opts;
  const pin = pinned(dir, env), obj = path.join(dir, '.git', 'objects'), git = (args: string[], input?: string): string => gitBytes(dir, args, { env: pin, timeoutMs: GIT_MS, ...(input === undefined ? {} : { input }) }).toString('utf8');
  dropPackTemps(obj);
  if (found.loose >= loose) {
    const batch: string[] = [], commits: string[] = [];
    let bytes = 0, full = false, listed = '';
    // a git that cannot list them (older than 2.2, or a repository it cannot read): nothing is tried and nothing is said; `setup doctor` warns when the loose objects pile up
    try { listed = git(['rev-list', '--objects', '--unpacked', '--all', '--reflog', '--indexed-objects']); } catch { return null; }
    for (const line of listed.split('\n')) {
      const id = LISTED.exec(line)?.[1];
      if (id === undefined) continue; // not a line of the list (a file name that holds a line break): never handed on
      if (line.length === id.length) { commits.push(line); continue; } // a commit: its line is the id alone (a tree or a file has a path after it, the root tree an empty one)
      if (full) continue;
      try { bytes += fs.statSync(path.join(obj, id.slice(0, 2), id.slice(2))).size; } catch { continue; } // no loose file of that name: nothing to pack
      batch.push(line);
      full = batch.length >= batchObjects || bytes >= batchBytes;
    }
    if (!full) for (const line of commits) if (fs.existsSync(path.join(obj, line.slice(0, 2), line.slice(2)))) batch.push(line);
    if (batch.length > 0) {
      opts.say?.({ ...found, how: 'pack' });
      git([...NO_AUTO_PACK, 'pack-objects', '-q', path.join(obj, 'pack', 'pack')], `${batch.join('\n')}\n`);
      git(['prune-packed', '-q']);
      return { how: 'pack', ...found, packed: batch.length };
    }
  }
  if (found.packs < packs) return null;
  const mark = path.join(dir, '.git', GC_MARK), last = lstat(mark);
  if (last !== null && Math.abs(Date.now() - last.mtimeMs) < GC_WAIT_MS) return null;
  opts.say?.({ ...found, how: 'gc' });
  fs.rmSync(mark, { force: true }); fs.writeFileSync(mark, '', { flag: 'wx' }); // before the run, so that a killed one waits too
  git(['gc', '--quiet']);
  if ((graphObjects(dir)?.packs ?? 0) < packs) fs.rmSync(mark, { force: true });
  return { how: 'gc', ...found, packed: 0 };
}
