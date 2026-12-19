// plangraph check --paths: the files an open task lists, against the repository. The plan keeps only the path (the Create or Modify word is dropped at ingest), so a
// missing file is told apart by how many of its directory levels exist nowhere in the repository: none or one is plausibly new work; two or more is the mark of a
// guessed path (a new feature area can look like this too, so it is a list to read, never a verdict). Read-only.
import { closedStatuses } from '../../lib/frozen.ts';
import { isEpicKey } from '../../lib/sizegate.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { repoFiles } from './evidence-io.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SHOWN = 30;
const dirsOf = (p: string): string[] => { const out: string[] = []; for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) out.push(p.slice(0, i)); return out; };

export function checkPaths(ctx: Ctx, verbose: boolean): number {
  const d = ctx.db(), closedSt = closedStatuses(ctx.config()), repo = repoFiles(ctx);
  if (repo === null) { ctx.io.out('paths: the repository files cannot be listed here (is this a git repository?)'); return 0; }
  const present = new Set(repo.files.map((f) => f.path)), dirs = new Set(repo.files.flatMap((f) => dirsOf(f.path)));
  const open = new Set((d.all('SELECT "key", jira_status, impl_status FROM ticket') as Rec[]).filter((t) => String(t.key).startsWith('sp:') && !isEpicKey(String(t.key)) && !closedSt.has(String(t.jira_status ?? '')) && t.impl_status !== 'done').map((t) => String(t.key)));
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
