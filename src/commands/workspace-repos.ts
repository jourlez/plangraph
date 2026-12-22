// The repositories of a workspace: the folder itself when it is a clone, plus every clone below it (`<root>/<group>/<repo>`, at most DEPTH folders down). One list for
// takeover's scan, plans and docs. A second checkout of one repository (same origin url) is reported and skipped, the first in path order wins; the graph directory
// (it is a private git repository in workspace mode) and an owner-excluded folder are never listed.
import fs from 'node:fs';
import path from 'node:path';
import { readConfig } from '../../lib/model.ts';
import { discoverClones } from '../../lib/sources/git/access.ts';
import { repoIdentity } from '../../lib/sources/git/remote.ts';
import { makeGit } from '../../lib/gitsafe.ts';

const WORKSPACE_DEPTH = 3;
export interface WorkspaceRepos { repos: string[]; duplicates: Array<{ dir: string; of: string }>; excluded: string[] }

const within = (dir: string, parent: string): boolean => { const r = path.relative(parent, dir); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const originOf = (dir: string): string | undefined => { try { return makeGit(dir)('config', '--get', 'remote.origin.url').trim() || undefined; } catch { return undefined; } };

/** `exclude`: folders relative to `root` (or absolute); a clone under one is skipped. Paths of the result are absolute, sorted; the root itself is never in `repos` (it is scanned on its own). */
/** The folders the owner excluded before (`setup takeover --exclude`, kept as config.json `workspace.exclude`): every reader of the workspace honours them. */
export function excludedFolders(graphDir: string): string[] {
  try { const w = (readConfig(path.join(graphDir, 'config.json')) as { workspace?: { exclude?: unknown } }).workspace?.exclude; return Array.isArray(w) ? w.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}

/** The id each clone is stored under: its folder name; two clones with one folder name take their parent folder as a prefix. One rule for every step that names a repository. */
export function cloneIds(repos: readonly string[]): Map<string, string> {
  const out = new Map<string, string>(), used = new Set<string>();
  for (const dir of repos) { const base = path.basename(dir); const id = used.has(base) ? `${path.basename(path.dirname(dir))}-${base}` : base; used.add(id); out.set(dir, id); }
  return out;
}

export function workspaceRepos(root: string, graphDir: string, exclude: readonly string[] = [], depth = WORKSPACE_DEPTH): WorkspaceRepos {
  const ex = [...exclude, ...excludedFolders(graphDir)].map((e) => path.resolve(root, e)), out: WorkspaceRepos = { repos: [], duplicates: [], excluded: [] };
  const byId = new Map<string, string>();
  // discoverClones answers the folder itself when it is a clone and goes no deeper, so the root's children are walked one by one
  let kids: string[] = [];
  try { kids = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(root, e.name)).sort(); } catch { /* unreadable root: no clones */ }
  for (const dir of kids.flatMap((k) => discoverClones(k, depth - 1))) {
    if (path.resolve(dir) === path.resolve(root) || within(dir, graphDir)) continue;
    if (ex.some((e) => within(dir, e))) { out.excluded.push(dir); continue; }
    const id = repoIdentity(originOf(dir), path.basename(dir)).id, first = byId.get(id);
    if (first !== undefined) { out.duplicates.push({ dir, of: first }); continue; }
    byId.set(id, dir); out.repos.push(dir);
  }
  return out;
}
