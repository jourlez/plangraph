// plangraph flow next|brief|status|actions: read-only. Nothing is written and no tracker is called (`actions` only prints what the agent would do
// through the vendor tool). Every title, summary, requirement and command from the plan or a tracker prints inside a fence.
import { watchoutSection } from './history-extras.ts';
import { oneLine, fenceInline, ident } from '../../lib/sanitize.ts';
import { deriveAll } from '../../lib/flow/state.ts';
import { depsFromModel, planEpics } from '../../lib/flow/deps.ts';
import { buildBrief } from '../../lib/flow/brief.ts';
import { rtm, stateText, requirementCounts, requirementsLine } from '../../lib/flow/rtm.ts';
import { verdictLabels } from '../../lib/flow/verdict-store.ts';
import { actions } from '../../lib/flow/actions.ts';
import { isClosed } from '../../lib/frozen.ts';
import { trackerDoneOpen } from './sync.ts';
import { fenceBlock, usage, verbose, needBrain } from './shared.ts';
import { withHistoryObs } from './history-obs.ts';
import { loadFlow, resolveTask } from './flow-util.ts';
import type { Repo } from '../../lib/graph/files.ts';
import type { Model } from '../../lib/model.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
// The CLI prints at most 40 lines without -v (src/cli.ts OUTPUT_LIMIT): a capped list keeps one of them for its `omitted N` line, so that line is
// never the one the output bound cuts.
const SHOWN = 40;
/** How many of n items fit in `room` lines, one line kept for the omitted line when not all of them fit. */
const fits = (n: number, room: number): number => (n <= room ? n : room - 1);
type V = { for?: string; by?: string; limit?: number; req?: string };

/** Sorted keys of the tasks that can start now: not closed, not a plan epic, not closed by the tracker (`tdone`), and whose derived flow state is `ready`. `flow next` and the MCP `flow` tool read it. */
export function readyKeys(model: Model, events: Parameters<typeof deriveAll>[1], tdone: ReadonlySet<string>, now: Date): string[] {
  const epics = planEpics(model), keys = [...model.tickets.keys()].filter((k) => !isClosed(model, k) && !epics.has(k) && !tdone.has(k)).sort(cmp); // a plan epic groups tasks and is never work
  const st = deriveAll(keys, events, depsFromModel(model), { now });
  return keys.filter((k) => st.get(k)?.state === 'ready');
}

/** The counts `flow next` is built from, for the session card: tasks done, tasks that can start now, tasks that cannot yet (the same predicate as `next`, so the two never disagree). */
export async function workCounts(ctx: Ctx): Promise<{ done: number; ready: number; waiting: number }> {
  const { model, extras } = loadFlow(ctx), tdone = await trackerDoneOpen(ctx), epics = planEpics(model);
  const tasks = [...model.tickets.keys()].filter((k) => !epics.has(k)).sort(cmp), open = tasks.filter((k) => !isClosed(model, k) && !tdone.has(k));
  const st = deriveAll(open, extras.events, depsFromModel(model), { now: ctx.now() }), ready = open.filter((k) => st.get(k)?.state === 'ready').length;
  return { done: tasks.length - open.length, ready, waiting: open.length - ready };
}

async function next(ctx: Ctx, args: Args<V>): Promise<number> {
  const { model, extras } = loadFlow(ctx), by = args.values.by, me = by ?? args.values.for, limit = args.values.limit ?? (verbose(args) ? 200 : 20); // -v alone lifts the default 20 to the 200 maximum; an explicit --limit wins; --by lists only that person's tasks; --for lists theirs first, then the others'
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw usage('--limit must be a whole number from 1 to 200');
  if (me !== undefined && ![...model.sched.values()].some((s) => s.owner === me)) { // as status --person: a name the plan never placed work with is not a person with no ready task
    ctx.io.data?.({ ready: [], omitted: 0, found: false }, { next: [] });
    ctx.io.out(`no such person: ${ident(me, 60)}`);
    return 1;
  }
  const tdone = await trackerDoneOpen(ctx); // the tracker closed it while the plan has it open (check --drift): not work to offer
  const rows = readyKeys(model, extras.events, new Set(tdone.keys()), ctx.now()).map((k) => ({ k, owner: String(model.sched.get(k)?.owner ?? ''), sprint: Number(model.sched.get(k)?.sprint ?? 1e9), t: model.tickets.get(k)?.summary ?? '' }));
  rows.sort((a, b) => Number(Boolean(me) && b.owner === me) - Number(Boolean(me) && a.owner === me) || a.sprint - b.sprint || cmp(a.k, b.k));
  if (by !== undefined) rows.splice(0, rows.length, ...rows.filter((r) => r.owner === by));
  const want = Math.min(limit, rows.length), cap = verbose(args) ? want : fits(want, SHOWN), shown = rows.slice(0, cap); // without -v the CLI prints 40 lines: the cap is applied here so the omitted line is the one that stays
  const mark = args.values.for; // --for names the caller and marks their tasks; --by is a filter and every row it lists belongs to that person
  ctx.io.data?.({ ready: shown.map((r) => ({ key: r.k, owner: r.owner || null, own: Boolean(mark) && r.owner === mark })), omitted: rows.length - shown.length }, { next: [] });
  if (!shown.length) { ctx.io.out('no ready task'); return 0; }
  for (const r of shown) ctx.io.out(`${oneLine(r.k, 80)}${mark && r.owner === mark ? ' (yours)' : ''} ${r.owner ? ident(r.owner, 40) : 'unowned'} ${fenceInline(r.t, 60)}`);
  if (rows.length > shown.length) ctx.io.out(`omitted ${rows.length - shown.length}${[limit < rows.length && limit < 200 ? 'raise --limit (up to 200)' : '', cap < want ? '-v lifts the 40-line cap' : ''].filter(Boolean).map((t, i) => `${i ? '; ' : ', '}${t}`).join('')}`);
  return 0;
}

async function brief(ctx: Ctx, args: Args): Promise<number> {
  const asked = args.positionals[1];
  if (!asked) throw usage('usage: plangraph flow brief KEY [-v]');
  const { model, extras } = loadFlow(ctx);
  const key = resolveTask(ctx, model, asked);
  if (planEpics(model).has(key)) throw usage(`${oneLine(key, 80)} is a plan epic, not a task: plangraph flow next lists the tasks to brief`);
  const files = [...new Set(extras.repos.flatMap((r) => r.touched[key] ?? []))].sort(cmp);
  const watch = await watchoutSection(ctx, { tasks: [key] });
  const b = buildBrief(model, key, { requirements: extras.requirements, decisions: extras.decisions, repos: extras.repos as unknown as Repo[], links: extras.links, task: { files }, ...(watch ? { watchouts: watch.lines } : {}) });
  const fz = (s: string): string => fenceInline(s, 300); // the text of a plan, a tracker or a repository is fenced in the data as it is in the text
  ctx.io.data?.({ key: b.key, title: fz(b.title), owner: b.owner, repos: b.repos.map((r) => ({ id: r.id, test: fz(r.test), build: fz(r.build) })), requirements: b.requirements.map((r) => ({ id: r.id, text: fz(r.text) })), decisions: b.decisions.map((d) => ({ id: d.id, title: fz(d.title) })), files: b.files, ask: b.ask, omitted: b.omitted, ...(watch ? { watchouts: watch.data } : {}) }, { next: [] });
  ctx.io.outBlock(b.text.split('\n'));
  if (verbose(args)) {
    const d = deriveAll([key], extras.events, depsFromModel(model), { now: ctx.now() }).get(key);
    ctx.io.out(`state ${d?.state ?? 'ready'}${d?.evidence.length ? ` evidence ${d.evidence.map((e) => oneLine(e, 60)).join(' ')}` : ''}`);
    for (const f of d?.findings ?? []) ctx.io.out(`${f.code} ${oneLine(f.detail, 120)}`);
  }
  return 0;
}

function status(ctx: Ctx, args: Args<V>): number {
  const { model, extras } = loadFlow(ctx), want = args.values.req;
  let rows = rtm(model, extras.events, { requirements: extras.requirements, links: extras.links, verdicts: verdictLabels(ctx.dir) });
  const gone = rows.filter((r) => r.dropped === true).length;
  rows = rows.filter((r) => r.dropped !== true); // a dropped requirement is not one the plan has (the same rule `status` counts by)
  if (want !== undefined) { rows = rows.filter((r) => r.requirement === want); if (!rows.length) throw usage(`no requirement ${oneLine(want, 80)}`); }
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const vc: Record<string, number> = {};
  for (const r of rows) if (r.verdict) vc[r.verdict] = (vc[r.verdict] ?? 0) + 1;
  const rules = rows.filter((r) => r.crossCutting === true).length; // `counts` keeps every row (its 2.3 meaning); `crossCutting` says how many of them are rules
  ctx.io.data?.({ requirements: rows.map((r) => ({ id: r.requirement, status: r.status, tasks: r.tasks, ...(r.verdict ? { verdict: r.verdict } : {}), ...(r.crossCutting ? { crossCutting: true } : {}) })), counts, ...(rules ? { crossCutting: rules } : {}), ...(Object.keys(vc).length ? { verdicts: vc } : {}), ...(gone ? { dropped: gone } : {}) }, { next: [] });
  if (!rows.length) { ctx.io.out('no requirement'); return 0; }
  if (want === undefined) ctx.io.out(requirementsLine(requirementCounts(extras.requirements))); // the line `status` prints: what is counted, orphans without rules or dropped ones
  const cap = verbose(args) ? 500 : fits(rows.length, want === undefined ? SHOWN - 1 : SHOWN); // the summary line takes one of the 40 lines
  for (const r of rows.slice(0, cap)) ctx.io.out(`${fenceInline(r.requirement, 40)} ${stateText(r.status, r.crossCutting)}${r.tasks.length ? ` ${r.tasks.slice(0, 6).map((t) => `${oneLine(t.key, 40)}:${t.state}`).join(' ')}${r.tasks.length > 6 ? ` +${r.tasks.length - 6}` : ''}` : ''}${r.verdict ? ` verdict ${r.verdict}` : ''}`);
  if (rows.length > cap) ctx.io.out(`omitted ${rows.length - cap}, -v lifts the cap`);
  if (Object.keys(vc).length) ctx.io.out(`verdicts ${Object.entries(vc).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ')} (plangraph status --verdicts: per spec)`);
  return 0;
}

function acts(ctx: Ctx, args: Args): number {
  const { model, extras } = loadFlow(ctx);
  const db = ctx.db();
  const obs = withHistoryObs(ctx, db.all('SELECT sys, xid, "type", fields, links, seen FROM obs') as never[]) as never[];
  const list = actions(model, obs, { xrefs: extras.xrefs as never, events: extras.events });
  ctx.io.data?.({ actions: list.slice(0, 2000) }, { next: [] });
  if (!list.length) { ctx.io.out('no tracker action'); return 0; }
  const cap = verbose(args) ? 200 : fits(list.length, SHOWN - 2); // the fence takes two lines
  const lines = list.slice(0, cap).map((a) => `${a.op} ${oneLine(a.sys, 60)} ${oneLine(a.task, 80)} ${oneLine(JSON.stringify(a.fields), 200)}`);
  ctx.io.outBlock(fenceBlock('flow', lines));
  if (list.length > cap) ctx.io.out(`omitted ${list.length - cap}`);
  return 0;
}

async function flow(ctx: Ctx, args: Args<V>): Promise<number> {
  needBrain(ctx);
  const sub = args.positionals[0];
  if (sub === 'next') return await next(ctx, args);
  if (sub === 'brief') return brief(ctx, args);
  if (sub === 'status') return status(ctx, args);
  if (sub === 'actions') return acts(ctx, args);
  throw usage('usage: plangraph flow next [--by PERSON | --for PERSON] [--limit N] | brief KEY [-v] | status [--req ID] | actions');
}

export const commands: CommandMap = {
  flow: {
    run: flow as never, positionals: [1, 2], writes: 'none', guard: 'soft', options: { for: { type: 'string' }, by: { type: 'string' }, limit: { type: 'integer' }, req: { type: 'string' } },
    summary: 'next [--by PERSON | --for PERSON] [--limit N (default 20)] | brief KEY [-v] | status [--req ID] | actions: ready tasks, the task brief, requirement traceability, tracker actions (read-only)',
  },
};
