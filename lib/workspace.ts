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
  run('add', '-A');
  const n = { added: 0, changed: 0, gone: 0 };
  for (const line of run('diff', '--cached', '--name-status', '--no-renames').split('\n')) { const s = line[0]; if (s === 'A') n.added++; else if (s === 'D') n.gone++; else if (s !== undefined) n.changed++; }
  if (n.added + n.changed + n.gone === 0) return null;
  const configured = (key: string): boolean => { try { return run('config', '--get', key).trim() !== ''; } catch { return false; } };
  const who = configured('user.name') && configured('user.email') ? [] : ['-c', 'user.name=plangraph', '-c', 'user.email=plangraph@localhost'];
  const message = `plangraph: ${command} (${n.added} added, ${n.changed} changed, ${n.gone} gone)`;
  run('-c', 'commit.gpgsign=false', ...who, 'commit', '-q', '--no-verify', '-m', message);
  return { ...n, message };
}
