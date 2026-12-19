// plangraph check --links: which tracker issues belong to which plan task (lib/link-suggest.ts), read-only. It lists the tasks several issues claim (the
// violators, with the issue to keep and the ones for the tracker owner to close), tracker issues no task owns, the lowest-score matches to review and the
// points that disagree. `record link plan --from-links` links the suggestions through the same planner as --track-map.
import { suggestLinks, type LinkReport, type PlanTask, type TrackerIssue } from '../../lib/link-suggest.ts';
import { isEpicKey } from '../../lib/sizegate.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { regexSafe } from '../../lib/regexsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { newestObs, sysName } from './tracker-obs.ts';
import { usage, fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SHOWN = 20;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** config.json `links`: strip (a regular expression), min_score (0 to 1, default 0.8) and ignore (tracker keys that need no task). */
export function linkOpts(ctx: Ctx): { strip: RegExp | null; minScore: number; ignore: Set<string> } {
  const cfg = ((ctx.config() as unknown as Rec).links ?? {}) as Rec;
  const strip = cfg.strip === undefined ? null : str(cfg.strip);
  if (strip !== null && (strip === '' || strip.length > 300 || !regexSafe(strip))) throw usage('config links.strip must be a regular expression without a construct that can backtrack for a long time');
  const minScore = cfg.min_score === undefined ? 0.8 : Number(cfg.min_score);
  if (!(minScore > 0 && minScore <= 1)) throw usage('config links.min_score must be a number above 0 and at most 1');
  const ignore = Array.isArray(cfg.ignore) ? cfg.ignore.filter((k): k is string => typeof k === 'string') : [];
  return { strip: strip === null ? null : new RegExp(strip), minScore, ignore: new Set(ignore) };
}

/** The link report plus the lookalikes: open tracker issues no task owns whose nearest task, by title, is counted Done (the work may have been split off or redone after the claim). */
export interface LinkView extends LinkReport { lookalikes: Array<{ key: string; task: string; score: number }> }
export function linkReport(ctx: Ctx): LinkView {
  const d = ctx.db(), observed = newestObs(ctx);
  const linked = new Map<string, string>();
  for (const x of d.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira' && !linked.has(String(x.id))) linked.set(String(x.id), String(x.xid));
  const tasks: PlanTask[] = (d.all('SELECT "key", summary, sp FROM ticket ORDER BY "key"') as Rec[])
    .filter((r) => String(r.key).startsWith('sp:') && !isEpicKey(String(r.key)))
    .map((r) => ({ key: String(r.key), title: str(r.summary), sp: typeof r.sp === 'number' ? r.sp : null, linked: linked.get(String(r.key)) ?? null }));
  const issues: TrackerIssue[] = [];
  for (const o of observed.values()) {
    if (sysName(o.sys) !== 'jira') continue;
    const f = o.fields, pts = f.story_points;
    issues.push({ key: o.xid, title: str(f.title) || str(f.summary), points: typeof pts === 'number' ? pts : null, status: str(f.status) });
  }
  const opts = linkOpts(ctx), r = suggestLinks(tasks, issues, opts), closed = closedStatuses(ctx.config());
  const done = new Set((d.all('SELECT "key", jira_status, impl_status FROM ticket') as Rec[]).filter((t) => closed.has(String(t.jira_status ?? '')) || (String(t.key).startsWith('sp:') && t.impl_status === 'done')).map((t) => String(t.key)));
  const open = new Map(issues.map((i) => [i.key, !closed.has(i.status)]));
  const floor = Math.min(opts.minScore, 0.5);
  return { ...r, lookalikes: r.orphans.filter((o) => o.nearest !== '' && o.score >= floor && done.has(o.nearest) && open.get(o.key) === true).map((o) => ({ key: o.key, task: o.nearest, score: o.score })) };
}

const more = (n: number): string[] => (n > SHOWN ? [`${n - SHOWN} more not shown`] : []);
export function checkLinks(ctx: Ctx): number {
  const r = linkReport(ctx);
  ctx.io.out(`links: ${r.violators.length} task(s) claimed by several tracker issues, ${r.suggested.length} suggested link(s), ${r.orphans.length} tracker issue(s) no task owns, ${r.pointsGap.length} task(s) whose points differ, ${r.lookalikes.length} open issue(s) resembling a Done task`);
  if (r.violators.length) { ctx.io.out('violators (one task is one issue: keep the first, close or merge the rest in the tracker):'); ctx.io.outBlock(fenceBlock('links', [...r.violators.slice(0, SHOWN).map((v) => oneLine(`${v.task} keep ${v.keep} close ${v.extra.join(' ')}`, 240)), ...more(r.violators.length)])); }
  if (r.lowest.length) { ctx.io.out('lowest-score matches to review first:'); ctx.io.outBlock(fenceBlock('links', r.lowest.map((x) => oneLine(`${x.task} ${x.key} score ${x.score}`, 200)))); }
  if (r.orphans.length) { ctx.io.out('tracker issues no task owns (nearest task):'); ctx.io.outBlock(fenceBlock('links', [...r.orphans.slice(0, SHOWN).map((o) => oneLine(`${o.key} nearest ${o.nearest || 'none'} score ${o.score}`, 200)), ...more(r.orphans.length)])); }
  if (r.lookalikes.length) { ctx.io.out('open tracker issues that look like a task counted Done (check the Done claim, or close the issue):'); ctx.io.outBlock(fenceBlock('links', [...r.lookalikes.slice(0, SHOWN).map((l) => oneLine(`${l.key} resembles ${l.task} score ${l.score}`, 200)), ...more(r.lookalikes.length)])); }
  if (r.pointsGap.length) { ctx.io.out('points that differ (plan / tracker):'); ctx.io.outBlock(fenceBlock('links', [...r.pointsGap.slice(0, SHOWN).map((p) => oneLine(`${p.task} ${p.plan} / ${p.tracker}`, 200)), ...more(r.pointsGap.length)])); }
  ctx.io.data?.({ violators: r.violators, suggested: r.suggested, orphans: r.orphans.length, lookalikes: r.lookalikes, pointsGap: r.pointsGap }, { next: ['plangraph record link plan --from-links'] });
  return 0;
}
