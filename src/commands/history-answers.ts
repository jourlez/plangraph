// `trace ID --deployments` and `trace ID --changes --since DATE [--until DATE]`: two answers from the history tier that stand alone (no edges around them),
// so a caller that asks one question gets one short answer: what was deployed to an app and when, and what changed in a repository over a period.
// Each answer ends with one `refreshed:` line: the finish time of the last run of every source its rows come from, or `never refreshed`.
// Read-only. Bounded: 10 deployments, or 15 commits and 15 pull requests (100 each with -v), every line cut to a fixed width, and one `... N more` line
// for what was left out. The short form stays under the 40 lines a command prints without -v (src/cli.ts), so the `refreshed:` line is never cut off. Every value comes from a source outside: it is printed through oneLine or ident; people are person ids, as in `trace`.
// The free text of `--changes` (commit subjects, pull request titles, target branches) is inside the inline fence, in the text and in the data.
import { fenceInline, ident, oneLine } from '../../lib/sanitize.ts';
import { usage } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { SourceFreshness } from '../../lib/history/query-changes.ts';

const s = (v: unknown, n = 120): string => oneLine(String(v ?? ''), n);
const tag = (gone: string | null): string => (gone ? ` [gone ${s(gone, 20)}]` : '');
const SHORT = 15, LONG = 100, DAY_MS = 86_400_000;
const more = (n: number, what: string, long: boolean, hint = ''): string => `... ${n} more ${what}: ${long ? `the newest ${LONG} are shown` : `use -v for the newest ${LONG}`}${hint}`;

/** The `refreshed:` line of an answer and its data: the last run of each source (lib/history/query-changes.ts lastRuns). The source names are plangraph's own. */
export async function refreshed(ctx: Ctx, sources: readonly string[]): Promise<{ line: string; data: SourceFreshness[] }> {
  const runs = (await import('../../lib/history/query-changes.ts')).lastRuns(ctx.db(), sources);
  const one = (r: SourceFreshness): string => (r.finished === null ? `${r.source} never refreshed` : `${r.source} ${s(r.finished, 40).slice(0, 16)}Z (${r.mode === null ? 'run' : `${s(r.mode, 10)} run`}${r.errors > 0 ? `, ${r.errors} error${r.errors === 1 ? '' : 's'}` : ''})`);
  return { line: `refreshed: ${runs.map(one).join('; ')}`, data: runs.map((r) => ({ ...r, finished: r.finished === null ? null : s(r.finished, 40), mode: r.mode === null ? null : s(r.mode, 10) })) };
}

/** `trace ID --deployments`: the deployments of one app (a resource id, or a name that one resource has), newest first. Exit 0 for an app (also one with none recorded), 1 when there is no such app. */
export async function deploymentsAnswer(ctx: Ctx, id: string, long: boolean): Promise<number> {
  const view = await import('./history-deploy.ts'), dep = await view.deploymentLines(ctx, id, long), q = await import('../../lib/history/query-deploy.ts');
  // the records and runs of a GitHub environment come from the GitHub source; those of an Azure app from the Azure source, its runs from the Azure DevOps source
  const gaps = dep === null ? q.githubGaps(ctx.db(), id) : [], github = gaps.length > 0 || String((dep?.data as { resource?: string } | undefined)?.resource ?? '').startsWith('github:');
  const fresh = await refreshed(ctx, github ? ['github'] : ['azure', 'ado']);
  if (dep === null) {
    const d = q.deployments(ctx.db(), id, { limit: 1 });
    ctx.io.out(d.candidates.length > 0 ? `${d.candidates.length} resources are named ${s(id, 80)}: ${d.candidates.map((c) => s(c, 160)).join(', ')}: give one id`
      : d.found ? `${s(d.name ?? id, 80)} is not an app: deployments are recorded for an App Service app, a Function app and their slots` : `no app found for ${s(id, 80)}`);
    for (const u of gaps) ctx.io.out(view.gapLine(u));
    ctx.io.out(fresh.line);
    ctx.io.data?.({ found: false, candidates: d.candidates.map((c) => s(c, 200)), ...(gaps.length > 0 ? { unreadable: gaps.map((u) => ({ class: s(u.class, 12), text: s(u.text, 300), needs: u.needs === null ? null : s(u.needs, 300) })) } : {}), refreshed: fresh.data }, { next: [] });
    return 1;
  }
  const data = dep.data as { total: number; items: unknown[] }, left = data.total - data.items.length;
  const lines = [...dep.lines];
  if (left > 0) lines.splice(1 + data.items.length, 0, more(left, `deployment${left === 1 ? '' : 's'}`, long));
  for (const l of lines) ctx.io.out(l);
  ctx.io.out(fresh.line);
  ctx.io.data?.({ ...data, refreshed: fresh.data }, { next: [] });
  return 0;
}

/** A calendar day `YYYY-MM-DD` that exists, or a usage error. */
function dayOf(v: string, what: string): string {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw usage(`--${what} must be a date such as 2026-06-01`);
  return v;
}

/** `trace ID --changes --since DATE [--until DATE]`: the commits and the pull requests of one repository (a repo id, or a name that one repo has) from the first
 * day to the last, both counted in UTC; --until defaults to today. Exit 0 for a repository (also one with no change in the period), 1 when there is no such repository. */
export async function changesAnswer(ctx: Ctx, id: string, sinceRaw: string, untilRaw: string | undefined, long: boolean): Promise<number> {
  const since = dayOf(sinceRaw, 'since'), until = untilRaw === undefined ? ctx.now().toISOString().slice(0, 10) : dayOf(untilRaw, 'until');
  if (since > until) throw usage('--since is later than --until');
  // the day after 9999-12-31 is written `+010000-...`, which sorts before every stored time: that last day ends at a text above all of its times
  const next = new Date(Date.parse(`${until}T00:00:00Z`) + DAY_MS).toISOString();
  const from = `${since}T00:00:00`, to = next.startsWith('+') ? `${until}U` : next.slice(0, 19);
  const v = (await import('../../lib/history/query-changes.ts')).changes(ctx.db(), id, { from, to, limit: long ? LONG : SHORT });
  // commits are read by the git source; pull requests by the source of the host the repository lives on
  const fresh = await refreshed(ctx, !v.found ? ['git', 'ado', 'github'] : v.host === 'azure-devops' ? ['git', 'ado'] : v.host === 'github' ? ['git', 'github'] : ['git']);
  if (!v.found) {
    ctx.io.out(v.candidates.length > 0 ? `${v.candidates.length} repositories are named ${s(id, 80)}: ${v.candidates.map((c) => s(c, 160)).join(', ')}: give one id` : `no repository found for ${s(id, 80)}`);
    ctx.io.out(fresh.line);
    ctx.io.data?.({ found: false, candidates: v.candidates.map((c) => s(c, 200)), since, until, refreshed: fresh.data }, { next: [] });
    return 1;
  }
  const who = (p: string | null): string => (p === null ? 'nobody named' : ident(p, 60)), keys = (w: string[]): string => (w.length ? ` [${w.slice(0, 3).map((k) => s(k, 40)).join(', ')}${w.length > 3 ? `, +${w.length - 3}` : ''}]` : '');
  const c = v.commits, p = v.pullRequests;
  ctx.io.out(`changes of ${s(v.name ?? v.repo, 80)} (${s(v.repo, 160)}) ${since} to ${until}: ${c.total} commit${c.total === 1 ? '' : 's'}${c.total > 0 ? ` by ${v.authors.total} ${v.authors.total === 1 ? 'person' : 'people'}` : ''}, ${p.total} pull request${p.total === 1 ? '' : 's'}`);
  if (v.authors.top.length > 0) ctx.io.out(`by ${v.authors.top.map((a) => `${who(a.author)} ${a.commits}`).join(', ')}${v.authors.total > v.authors.top.length ? `, +${v.authors.total - v.authors.top.length} more` : ''}`);
  for (const i of c.items) ctx.io.out(`  commit ${s(i.date, 40).slice(0, 10)} ${s(i.sha, 40).slice(0, 8)} ${who(i.author)}: ${fenceInline(i.subject, 100)}${i.filesChanged === null ? '' : ` (${i.filesChanged} file${i.filesChanged === 1 ? '' : 's'})`}${keys(i.workItems)}${tag(i.gone)}`);
  if (c.total > c.items.length) ctx.io.out(more(c.total - c.items.length, 'commits', long, ', or ask for a shorter period'));
  for (const i of p.items) ctx.io.out(`  pr #${i.number} ${s(i.state, 20)} opened ${s(i.created, 40).slice(0, 10)}${i.closed === null ? '' : ` closed ${s(i.closed, 40).slice(0, 10)}`} ${who(i.author)}: ${fenceInline(i.title, 100)}${i.target === null ? '' : ` -> ${fenceInline(i.target, 60)}`}${keys(i.workItems)}${tag(i.gone)}`);
  if (p.total > p.items.length) ctx.io.out(more(p.total - p.items.length, 'pull requests', long, ', or ask for a shorter period'));
  ctx.io.out(fresh.line);
  const person = (x: string | null): string | null => (x === null ? null : s(x, 80));
  ctx.io.data?.({
    found: true, repo: s(v.repo, 200), name: v.name === null ? null : s(v.name, 120), since, until,
    commits: { total: c.total, items: c.items.map((i) => ({ ...i, id: s(i.id, 300), sha: s(i.sha, 64), date: s(i.date, 40), author: person(i.author), subject: fenceInline(i.subject, 300), workItems: i.workItems.slice(0, 20).map((k) => s(k, 60)) })) },
    authors: { total: v.authors.total, top: v.authors.top.map((a) => ({ author: person(a.author), commits: a.commits })) },
    pullRequests: { total: p.total, items: p.items.map((i) => ({ ...i, id: s(i.id, 300), title: fenceInline(i.title, 300), state: s(i.state, 40), author: person(i.author), created: s(i.created, 40), closed: i.closed === null ? null : s(i.closed, 40), target: i.target === null ? null : fenceInline(i.target, 200), workItems: i.workItems.slice(0, 20).map((k) => s(k, 60)) })) },
    refreshed: fresh.data,
  }, { next: [] });
  return 0;
}
