// plangraph check audit: the plan against the code, in one pass. A preview (what it would read, and how much) unless --run. Read-only; reports, never changes:
// files the open tasks list that exist nowhere, Done tasks whose code is not found, open tasks whose code looks finished (their commits exist and every listed file
// is present), blockers that contradict the statuses, and criteria no task covers.
import { closedTasks } from './done-source.ts';
import { checkPaths } from './check-paths.ts';
import { checkDone } from './check-done.ts';
import { commitFilesForKeys, repoFiles } from './evidence-io.ts';
import { sysName } from './tracker-obs.ts';
import { workspaceRepos } from './workspace-repos.ts';
import { isRepoDir } from './repo.ts';
import { gitBytes } from '../../lib/gitsafe.ts';
import { requirementCounts } from '../../lib/flow/rtm.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { fenceBlock, needBrain } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Rec = Record<string, unknown>;
const SHOWN = 20;

/** Which of `refs` a test file or a commit message of any repository of the workspace names (whole word, fixed string). A repository git cannot read adds nothing. */
function namedInRepos(ctx: Ctx, refs: readonly string[]): Set<string> {
  const found = new Set<string>(), repos = [...(isRepoDir(ctx.root) ? [ctx.root] : []), ...workspaceRepos(ctx.root, ctx.dir).repos];
  const word = (r: string): RegExp => new RegExp(`(?<![A-Za-z0-9_.-])${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`);
  const patterns = refs.map((r) => [r, word(r)] as const);
  const take = (text: string): void => { for (const [r, re] of patterns) if (!found.has(r) && re.test(text)) found.add(r); };
  for (const dir of repos) {
    try { take(gitBytes(dir, ['log', '--all', '--format=%B', '--max-count=20000'], { timeoutMs: 60_000, stderr: 'ignore' }).toString('utf8')); } catch { /* no commit yet */ }
    for (let i = 0; i < refs.length; i += 200) {
      // exit 1 means no match
      try { take(gitBytes(dir, ['grep', '-I', '-h', '-F', ...refs.slice(i, i + 200).flatMap((r) => ['-e', r]), '--', ':(icase,glob)**/*test*', ':(icase,glob)**/test*/**', ':(icase,glob)**/*spec.*'], { timeoutMs: 60_000, stderr: 'ignore' }).toString('utf8')); } catch { /* none */ }
    }
  }
  return found;
}

async function audit(ctx: Ctx, args: Args<{ run?: boolean; verbose?: boolean }>): Promise<number> {
  needBrain(ctx);
  const d = ctx.db(), out = ctx.io.out, v = Boolean(args.values.verbose);
  const { tasks, closed } = closedTasks(ctx), open = [...tasks].filter((k) => !closed.has(k)).sort();
  const files = new Map<string, string[]>();
  for (const r of d.all('SELECT "key", files FROM ref') as Rec[]) { try { files.set(String(r.key), Object.keys(JSON.parse(String(r.files ?? '{}')) as Rec)); } catch { /* unreadable: none */ } }
  const listed = [...files.values()].reduce((n, f) => n + f.length, 0);
  const repos = workspaceRepos(ctx.root, ctx.dir).repos.length + 1;
  const edges = d.all('SELECT consumer, producer FROM edge') as Rec[];
  if (!args.values.run) {
    out(`audit preview: ${tasks.size} task(s) (${open.length} open, ${closed.size} done), ${listed} listed file(s), ${edges.length} blocker link(s), ${repos} repositor${repos === 1 ? 'y' : 'ies'}; reads the git file list and one git log pass per repository; no network, nothing written`);
    out('run it: plangraph check audit --run');
    return 0;
  }
  out('== files of open tasks'); checkPaths(ctx, v);
  out('== code of Done tasks'); checkDone(ctx, { verbose: v });
  // open work that looks finished: every listed file is present and a commit names its tracker key
  out('== open tasks that look finished');
  const tracker = new Map<string, string>();
  for (const x of d.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id"') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira' && !tracker.has(String(x.id))) tracker.set(String(x.id), String(x.xid));
  const present = new Set(repoFiles(ctx)?.files.map((f) => f.path) ?? []);
  // a task that lists no file is found by the commits that name its tracker key, in every repository of the workspace
  const wanted = new Set([...tasks].flatMap((k) => (tracker.has(k) ? [tracker.get(k) as string] : [])));
  const byKey = new Map<string, number>();
  let cut = '';
  for (const dir of [...(isRepoDir(ctx.root) ? [ctx.root] : []), ...workspaceRepos(ctx.root, ctx.dir).repos]) {
    const got = commitFilesForKeys(dir, wanted);
    if (got.cut) cut = got.cut;
    for (const [k, f] of got.byKey) byKey.set(k, (byKey.get(k) ?? 0) + f.length);
  }
  const real = [...tasks].filter((k) => !/^sp:[^/]+$/.test(k)); // an epic groups tasks and has no code of its own
  const bare = real.filter((k) => !(files.get(k)?.length));
  const found = bare.filter((k) => (byKey.get(tracker.get(k) ?? '') ?? 0) > 0);
  if (bare.length) out(`code found through commits naming the key: ${found.length} of ${bare.length} task(s); ${bare.length - found.length} could not be checked (no listed file, no commit names their key)`);
  const finished = open.filter((k) => { const f = files.get(k) ?? [], key = tracker.get(k); return key !== undefined && (byKey.get(key) ?? 0) > 0 && f.every((p) => present.has(p)); });
  out(`${finished.length} open task(s) have a commit naming their key and every listed file present${cut ? `; ${cut}` : ''}`);
  if (finished.length) ctx.io.outBlock(fenceBlock('audit-finished', finished.slice(0, v ? 500 : SHOWN).map((k) => oneLine(`${k} ${tracker.get(k)}`, 200))));
  // blockers that contradict the statuses
  out('== blockers');
  const wrong = edges.filter((e) => closed.has(String(e.consumer)) && !closed.has(String(e.producer)));
  out(`${edges.length} link(s): ${wrong.length} where the blocked task is Done while its blocker is open (a wrong link or a wrong status)`);
  if (wrong.length) ctx.io.outBlock(fenceBlock('audit-blockers', wrong.slice(0, v ? 500 : SHOWN).map((e) => oneLine(`${e.consumer} done, blocked by open ${e.producer}`, 200))));
  out('== criteria');
  const reqs = openStore(ctx).readKind('requirement', { defaults: false });
  if (!reqs.length) out('no requirement is stored (plangraph ingest requirements DOC...)');
  else { const c = requirementCounts(reqs as never); out(`${c.live} requirement(s)${Object.entries(c.byState).map(([k, n]) => `, ${k} ${String(n)}`).join('')} (detail: plangraph spec gaps)`);
    const bare = reqs.filter((r) => r.status !== 'dropped' && r.state === 'orphan' && r.scope !== 'cross-cutting').map((r) => oneLine(`${String(r.id)} ${String(r.text ?? '')}`, 160)); // no plan task covers it: work that is missing from the plan
    out(`${bare.length} criteria no task covers`);
    if (bare.length) ctx.io.outBlock(fenceBlock('audit-criteria', bare.slice(0, v ? 500 : SHOWN)));
    // evidence in the code itself: a test file or a commit message that names the criterion's reference. What the code does is not judged here.
    const refs = [...new Set(reqs.filter((r) => r.status !== 'dropped' && r.scope !== 'cross-cutting').map((r) => String(r.ref ?? r.id)))].sort();
    const named = namedInRepos(ctx, refs);
    const silent = refs.filter((r) => !named.has(r));
    out(`${silent.length} of ${refs.length} criteria are named by no test file and no commit message`);
    if (silent.length) ctx.io.outBlock(fenceBlock('audit-evidence', silent.slice(0, v ? 500 : SHOWN).map((x) => oneLine(x, 80))));
  }
  return 0;
}

export const commands: CommandMap = {
  'check audit': {
    run: audit as never, positionals: [0, 0], writes: 'none', guard: 'soft', options: { run: { type: 'boolean' } },
    summary: 'the plan against the code: missing files, Done without code, open work that looks finished, wrong blockers, uncovered criteria; a preview unless --run',
  },
};
