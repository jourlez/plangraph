// `status --person P --sprint N` and `status --today`: the daily views. Read-only; names, keys and titles are plan text and go through ident / fenceInline.
import { fenceInline, ident, oneLine } from '../../lib/sanitize.ts';
import { isClosed } from '../../lib/frozen.ts';
import { sprintDates, sprintLength } from '../../lib/sprint-now.ts';
import { isoDay } from '../../lib/clock.ts';
import { PlangraphError } from '../errors.ts';
import { capOf, modelFromDb, readItems } from './shared.ts';
import { flowMarks } from './flow-util.ts';
import { resolveCurrent, sprintRowsOf } from './sprint-word.ts';
import type { Ctx } from '../context.ts';
import type { Model } from '../../lib/model.ts';

const w = (x: unknown, n = 60) => ident(x, n);
async function owner(model: Model, name: string): Promise<string> {
  const o = (await import('../../lib/whatif.ts')).resolvePerson(model, name);
  if (o === null) throw new PlangraphError('USAGE', '--person matches no single person in the plan (exact, case-insensitive or a unique first name)');
  return o;
}
const started = (model: Model, key: string, flow: ReadonlyMap<string, { state: string }>): boolean => {
  const t = model.tickets.get(key), cfg = model.config as { started_statuses?: unknown }, list = Array.isArray(cfg.started_statuses) ? cfg.started_statuses.filter((x): x is string => typeof x === 'string') : ['In Progress'];
  const f = flow.get(key)?.state;
  return (typeof t?.jira_status === 'string' && list.includes(t.jira_status)) || t?.impl_status === 'in_progress' || f === 'claimed' || f === 'in_progress' || f === 'in_review';
};

export async function personSprint(ctx: Ctx, o: { person: string; sprint: number; verbose: boolean }): Promise<number> {
  const model = modelFromDb(ctx), who = await owner(model, o.person), keys = [...model.sched].filter(([k, p]) => model.tickets.has(k) && p.owner === who && p.sprint === o.sprint).map(([k]) => k).sort();
  if (!keys.length) { ctx.io.out(`${w(who)} S${o.sprint}: no tickets`); ctx.io.data?.({ view: 'person', person: w(who), sprint: o.sprint, sp: 0, cap: capOf(ctx.config(), who), tickets: [], more: 0, truncated: false }, { next: [] }); return 1; }
  const flow = flowMarks(ctx, keys), sp = keys.reduce((a, k) => a + (typeof model.tickets.get(k)?.sp === 'number' ? model.tickets.get(k)?.sp as number : 0), 0), status = (k: string) => (isClosed(model, k) || flow.get(k)?.state === 'done' ? 'done' : started(model, k, flow) ? 'in progress' : 'todo');
  const cap = o.verbose ? 200 : 25, shown = keys.slice(0, cap);
  ctx.io.out(`${w(who)} S${o.sprint}: ${sp} SP / cap ${capOf(ctx.config(), who)} (${keys.length} tickets)`);
  for (const k of shown) { const t = model.tickets.get(k); ctx.io.out(`  ${w(k, 120)}  ${status(k)}  ${typeof t?.sp === 'number' ? t.sp : 0} SP  ${t?.summary && t.summary !== k ? fenceInline(t.summary, 60) : ''}`.trimEnd()); }
  if (keys.length > cap) ctx.io.out(`  ... ${keys.length - cap} more (-v)`);
  ctx.io.data?.({ view: 'person', person: w(who), sprint: o.sprint, sp, cap: capOf(ctx.config(), who), tickets: shown.map((k) => ({ key: w(k, 120), status: status(k), sp: typeof model.tickets.get(k)?.sp === 'number' ? model.tickets.get(k)?.sp : null })), more: keys.length - shown.length, truncated: keys.length > cap }, { next: [] });
  return 0;
}

export async function todayView(ctx: Ctx, o: { person?: string; verbose: boolean }): Promise<number> {
  const R = await import('../../lib/ready.ts'), cur = resolveCurrent(ctx), model = modelFromDb(ctx), { items } = await readItems(ctx), only = o.person !== undefined ? await owner(model, o.person) : undefined;
  const scope = R.readyScope(model, { sprint: cur.n }, items, null), flow = flowMarks(ctx, scope.keys), ready = new Set(scope.ready), done = new Set([...scope.done, ...scope.keys.filter((k) => flow.get(k)?.state === 'done')]);
  const rows = sprintRowsOf(ctx), dates = sprintDates(rows, cur.n, sprintLength(ctx.config())), day = isoDay(ctx.now());
  ctx.io.out(`today: sprint ${cur.n}${dates ? ` (${dates.start} to ${dates.end})` : ''}, ${day}`);
  if (!scope.keys.length) { ctx.io.out(`today: sprint ${cur.n}: no tickets placed`); ctx.io.data?.({ view: 'today', sprint: cur.n, date: day, people: [], truncated: false }, { next: [] }); return 1; }
  const by = new Map<string, string[]>();
  for (const k of scope.keys) { const p = (model.sched.get(k) as { owner: string }).owner; if (only === undefined || p === only) by.set(p, [...(by.get(p) ?? []), k]); }
  const list = (ks: string[], n: number) => `${ks.slice(0, n).map((k) => w(k, 120)).join(' ')}${ks.length > n ? ` +${ks.length - n} more` : ''}`, cap = o.verbose ? 30 : 5, people: Array<Record<string, unknown>> = [];
  for (const p of [...by.keys()].sort()) {
    const ks = by.get(p) as string[], open = ks.filter((k) => !done.has(k)), prog = open.filter((k) => started(model, k, flow)), can = open.filter((k) => ready.has(k) && !prog.includes(k)), blocked = open.filter((k) => !ready.has(k) && !prog.includes(k));
    ctx.io.out(`${w(p)}: ${prog.length} in progress, ${can.length} can start, ${blocked.length} blocked`);
    if (prog.length) ctx.io.out(`  in progress: ${list(prog, cap)}`);
    if (can.length) ctx.io.out(`  can start: ${list(can, cap)}`);
    const why = blocked.slice(0, 100).map((k) => {
      const r = R.readiness(model, k, { items }), waits = r.reasons.filter((x) => x.code === 'WAITS') as Array<Extract<typeof r.reasons[number], { code: 'WAITS' }>>;
      return { key: k, waits: waits.map((x) => ({ key: x.key, owner: x.place?.owner ?? null, sprint: x.place?.sprint ?? null })), reasons: [...new Set(r.reasons.map((x) => x.code))], head: r.reasons.find((x) => x.code === 'VERDICT') as { verdict?: string } | undefined, item: r.reasons.find((x) => x.code === 'OPEN_ITEM') as { kind?: string } | undefined };
    });
    if (why.length) ctx.io.out(`  blocked: ${why.slice(0, 3).map((b) => `${w(b.key, 120)} ${b.waits.length ? `waits for ${b.waits.slice(0, 2).map((x) => `${w(x.key, 120)}${x.owner !== null ? ` (${w(x.owner, 40)} S${x.sprint})` : ''}`).join(', ')}` : b.head ? `verdict ${w(b.head.verdict)}` : b.item ? `open item [${w(b.item.kind)}]` : 'not ready'}`).join('; ')}${blocked.length > 3 ? `; +${blocked.length - 3} more` : ''}`);
    people.push({ person: oneLine(p, 60), inProgress: prog.slice(0, 100).map((k) => oneLine(k, 120)), canStart: can.slice(0, 100).map((k) => oneLine(k, 120)), blocked: why.map((b) => ({ key: oneLine(b.key, 120), waits: b.waits.map((x) => ({ ...x, key: oneLine(x.key, 120) })), reasons: b.reasons })), done: ks.filter((k) => done.has(k)).length });
  }
  ctx.io.data?.({ view: 'today', sprint: cur.n, date: day, people, truncated: [...by.values()].some((ks) => ks.length > 100) }, { next: [] });
  return 0;
}
