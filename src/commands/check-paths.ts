// plangraph check --paths: the files an open task lists, against the repository. The plan keeps only the path (the Create or Modify word is dropped at ingest), so a
// missing file is told apart by how many of its directory levels exist nowhere in the repository: none or one is plausibly new work; two or more is the mark of a
// guessed path (a new feature area can look like this too, so it is a list to read, never a verdict). Read-only.
import { closedTasks } from './done-source.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { workspacePaths } from './workspace-files.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SHOWN = 30;
const dirsOf = (p: string): string[] => { const out: string[] = []; for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) out.push(p.slice(0, i)); return out; };

export function checkPaths(ctx: Ctx, verbose: boolean): number {
  const d = ctx.db(), held = workspacePaths(ctx);
  if (held === null) { ctx.io.out('paths: the repository files cannot be listed here (this folder is not a git repository and no folder below it is one)'); return 0; }
  const all = [...held];
  const present = new Set(all), dirs = new Set(all.flatMap((f) => dirsOf(f)));
  const { tasks: allTasks, closed } = closedTasks(ctx), open = new Set([...allTasks].filter((k) => !closed.has(k)));
  let listed = 0, here = 0, fresh = 0, suspect = 0, tasks = 0;
  const lines: string[] = [];
  for (const r of d.all('SELECT "key", files FROM ref ORDER BY "key"') as Rec[]) {
    const k = String(r.key);
    if (!open.has(k)) continue;
    let files: string[] = []; try { files = Object.keys(JSON.parse(String(r.files ?? '{}')) as Record<string, unknown>); } catch { /* unreadable: none listed */ }
    if (!files.length) continue;
    tasks++;
    for (const p of files) {
      listed++;
      if (present.has(p)) { here++; continue; }
      const parents = dirsOf(p);
      const up = parents.findIndex((x) => dirs.has(x)), levels = up < 0 ? parents.length : up; // how many directory levels of the path exist nowhere in the repository
      if (levels <= 1) { fresh++; continue; }
      suspect++; lines.push(oneLine(`${k} ${p}`, 220));
    }
  }
  ctx.io.out(`paths: ${listed} listed by ${tasks} open task(s): ${here} present, ${fresh} new (at most one new directory level), ${suspect} two or more new directory levels`);
  const shown = verbose ? 500 : SHOWN;
  if (lines.length) { ctx.io.out('two or more directory levels that exist nowhere yet (a guessed path, or a new feature area: read them):'); ctx.io.outBlock(fenceBlock('paths', [...lines.slice(0, shown), ...(lines.length > shown ? [`${lines.length - shown} more not shown`] : [])])); }
  ctx.io.data?.({ listed, present: here, new: fresh, suspect, suspectList: lines.slice(0, 500) }, { next: [] });
  return 0;
}
