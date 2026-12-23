// What the workspace holds: the files and the keyed commits of the folder itself (when it is a repository) and of every clone below it (the set `census` and
// takeover use). A plan path may carry the clone's folder (`group/repo/src/a.ts`) or not (`src/a.ts`): both are answered.
import path from 'node:path';
import { cachePaths, listNames } from './census-io.ts';
import { commitFilesForKeys, repoFiles } from './evidence-io.ts';
import { workspaceRepos } from './workspace-repos.ts';
import type { Ctx } from '../context.ts';

const clonesOf = (ctx: Ctx): Array<{ dir: string; rel: string }> => workspaceRepos(ctx.root, ctx.dir).repos.map((dir) => ({ dir, rel: path.relative(ctx.root, dir).split(path.sep).join('/') }));

/** Every listed path of the workspace. null when neither the folder nor anything below it can be listed. */
export function workspacePaths(ctx: Ctx): Set<string> | null {
  const root = repoFiles(ctx), out = new Set(root?.files.map((f) => f.path) ?? []), cacheRel = cachePaths(ctx).rel;
  let read = root !== null;
  for (const c of clonesOf(ctx)) {
    try { for (const n of listNames(c.dir, cacheRel)) if (!n.ignored) { out.add(`${c.rel}/${n.path}`); out.add(n.path); } read = true; } catch { /* a clone git cannot read adds nothing */ }
  }
  return read ? out : null;
}

/** commitFilesForKeys over every repository of the workspace; a clone's files are listed with and without its folder. */
export function workspaceCommitFiles(ctx: Ctx, wanted: ReadonlySet<string>): { byKey: Map<string, string[]>; cut: string | null } {
  const clones = clonesOf(ctx), own = repoFiles(ctx) === null && clones.length ? null : commitFilesForKeys(ctx.root, wanted);
  if (!clones.length) return own as { byKey: Map<string, string[]>; cut: string | null };
  const sets = new Map<string, Set<string>>([...(own?.byKey ?? [])].map(([k, f]) => [k, new Set(f)]));
  let cut = own?.cut ?? null;
  for (const c of clones) {
    const got = commitFilesForKeys(c.dir, wanted);
    cut = got.cut ?? cut;
    for (const [k, files] of got.byKey) { const set = sets.get(k) ?? new Set<string>(); for (const f of files) { set.add(`${c.rel}/${f}`); set.add(f); } sets.set(k, set); }
  }
  return { byKey: new Map([...sets].map(([k, s]) => [k, [...s].sort()])), cut };
}
