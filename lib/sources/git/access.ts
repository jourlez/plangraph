// What the git and docs sources both do to a clone: find clones, name them, list refs and the tree of the default branch, read blobs. Everything goes
// through the injected GitExec; the only direct file-system call is the folder walk that finds clones (injectable too).
import fs from 'node:fs';
import path from 'node:path';
import { tryText } from './exec.ts';
import type { GitExec } from './exec.ts';
import { parseBatch, parseRefs, parseTree, REF_FORMAT } from './parse.ts';
import type { RefInfo, TreeEntry } from './parse.ts';
import { hasControl, isSecretFile } from './paths.ts';
import { repoIdentity } from './remote.ts';
import type { RepoIdentity } from './remote.ts';
import type { Watermarks } from './watermark.ts';

/** A clone folder: a working copy (`.git` folder or file) or a bare repository. */
function isClone(dir: string): boolean {
  // fs.existsSync answers false on any error and never throws
  if (fs.existsSync(path.join(dir, '.git'))) return true;
  return fs.existsSync(path.join(dir, 'HEAD')) && fs.existsSync(path.join(dir, 'objects')) && fs.existsSync(path.join(dir, 'refs'));
}
const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj']);
/** The clones under `root` (`root` itself when it is one), found by walking at most `depth` folders down and not descending into a clone. Sorted. */
export function discoverClones(root: string, depth = 4): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number): void => {
    if (isClone(dir)) { out.push(dir); return; }
    if (left === 0) return;
    let names: fs.Dirent[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names.sort((a, b) => (a.name < b.name ? -1 : 1))) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), left - 1);
  };
  walk(root, depth);
  return out;
}

export interface CloneOptions {
  /** Clone folders, or folders that hold clones. */
  roots: readonly string[];
  exec?: GitExec;
  /** Finds the clones under a root (default: a folder walk). */
  discover?: (root: string) => readonly string[];
}

/** Where a repository's files come from and how it is named. */
export interface RepoRef { dir: string; identity: RepoIdentity }

/** The identity of the clone at `dir` from its `origin` url (another remote when there is no origin; the folder name when there is no remote at all). */
async function identityOf(exec: GitExec, dir: string): Promise<RepoIdentity> {
  let url = (await tryText(exec, dir, ['config', '--get', 'remote.origin.url']))?.trim();
  if (!url) {
    const list = await tryText(exec, dir, ['config', '--get-regexp', '^remote\\..*\\.url$']);
    url = list?.split('\n').map((l) => l.trim().split(/\s+/)[1]).find(Boolean);
  }
  return repoIdentity(url, path.basename(dir));
}

/** How a plan that loads only some repositories finds them: `only` are the repository ids wanted, `marks` remembers under `<prefix><repository id>` the folder the last whole plan read each repository from. */
export interface ClonePick { only?: readonly string[] | undefined; marks?: Watermarks | undefined; prefix: string }

/** The clones to load: one unit per repository id. A second clone of the same repository is reported in `duplicates` and skipped (the first, in path order, wins).
 *  Naming a clone costs one git process each. With `pick.only`, the folders remembered for those ids are asked alone (one process per repository wanted): the answer is theirs
 *  when every one of them is still a clone under the roots and still has that id. Otherwise (an id never seen, a folder that moved, no memory) every clone is named as before. */
export async function planClones(o: CloneOptions, exec: GitExec, pick?: ClonePick): Promise<{ repos: RepoRef[]; duplicates: string[] }> {
  const find = o.discover ?? ((r: string) => discoverClones(r)), dirs: string[] = [], seenDir = new Set<string>();
  for (const root of o.roots) for (const dir of find(root)) { const abs = path.resolve(dir); if (!seenDir.has(abs)) { seenDir.add(abs); dirs.push(abs); } }
  const byId = new Map<string, RepoRef>(), duplicates: string[] = [], sorted = (): RepoRef[] => [...byId.values()].sort((a, b) => (a.identity.id < b.identity.id ? -1 : 1));
  if (pick?.marks !== undefined && pick.only !== undefined && pick.only.length > 0) {
    let known = true;
    for (const id of new Set(pick.only)) {
      const dir = await pick.marks.get(pick.prefix + id);
      const identity = dir !== undefined && seenDir.has(dir) ? await identityOf(exec, dir) : undefined;
      if (dir === undefined || identity?.id !== id) { known = false; break; }
      byId.set(id, { dir, identity });
    }
    if (known) return { repos: sorted(), duplicates };
    byId.clear();
  }
  for (const abs of dirs) {
    const identity = await identityOf(exec, abs);
    if (byId.has(identity.id)) { duplicates.push(abs); continue; }
    byId.set(identity.id, { dir: abs, identity });
  }
  if (pick?.marks !== undefined) for (const r of byId.values()) await pick.marks.set(pick.prefix + r.identity.id, r.dir);
  return { repos: sorted(), duplicates };
}

export interface RefState {
  refs: RefInfo[];
  /** The default branch: `origin/HEAD`, else the branch checked out, else `main`/`master`/`develop`. */
  defaultBranch: string | undefined;
  /** What to read the tree from: the default branch's tip commit (a sha), else HEAD's. undefined for a repository without commits. */
  treeRef: string | undefined;
  /** false when git could not list the refs: an empty list then means nothing (the clone may be damaged), never an empty repository. */
  ok: boolean;
}
export async function readRefs(exec: GitExec, dir: string): Promise<RefState> {
  const listing = await tryText(exec, dir, ['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
  const refs = parseRefs(listing ?? '');
  const sym = refs.find((r) => r.kind === 'remote' && r.name.endsWith('/HEAD') && r.symref);
  let def: string | undefined = sym ? sym.symref.replace(/^refs\/remotes\/[^/]+\//, '') : refs.find((r) => r.kind === 'branch' && r.head)?.short;
  const branches = new Set(refs.filter((r) => r.kind !== 'tag').map((r) => r.short));
  if (!def || !branches.has(def)) def = ['main', 'master', 'develop', 'trunk'].find((b) => branches.has(b)) ?? def;
  const tip = def ? (refs.find((r) => r.kind === 'remote' && r.short === def && !r.name.endsWith('/HEAD')) ?? refs.find((r) => r.kind === 'branch' && r.short === def))?.tip : undefined;
  return { refs, defaultBranch: def && branches.has(def) ? def : undefined, treeRef: tip ?? refs.find((r) => r.kind !== 'tag')?.tip, ok: listing !== null };
}

/** Every file of the tree of `ref` (path, blob id, size); submodule entries and unreadable names are left out. */
export async function readTree(exec: GitExec, dir: string, ref: string): Promise<TreeEntry[]> {
  const text = await tryText(exec, dir, ['ls-tree', '-r', '-z', '-l', ref]);
  return text === null ? [] : parseTree(text).filter((e) => e.type === 'blob' && !hasControl(e.path));
}

/** The text of the given blobs (id -> utf8), one `cat-file --batch` call. A blob with a NUL byte is binary and left out; a secret file is never asked for, but for a path `allow` names (an example of a `.env` file, read for its setting names). */
export async function readBlobs(exec: GitExec, dir: string, entries: readonly TreeEntry[], allow: (path: string) => boolean = () => false): Promise<Map<string, string>> {
  const want = [...new Map(entries.filter((e) => !isSecretFile(e.path) || allow(e.path)).map((e) => [e.oid, e])).values()];
  const out = new Map<string, string>();
  if (!want.length) return out;
  const raw = parseBatch(await exec(dir, ['cat-file', '--batch'], { input: `${want.map((e) => e.oid).join('\n')}\n`, maxBytes: 256 * 1024 * 1024 }));
  for (const [oid, buf] of raw) if (!buf.includes(0)) out.set(oid, buf.toString('utf8'));
  return out;
}
