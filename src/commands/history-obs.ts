// The tracker observations that the history tier already holds. `plangraph ingest source jira` writes work_item and sprint rows to history/; the readers of
// "what the tracker says about a ticket" (done, velocity, forecast, drift, schedule tracker) read observations through newestObs (tracker-obs.ts). This
// module turns each Jira work_item into the observation those readers expect, so one ingest feeds both and no second fetch into cache/ is needed.
// Tracker text (status, assignee, sprint name) is untrusted: it is compared and counted, never printed outside a fence, as for any observation.
import { readHistory, scanHistory } from '../../lib/history/shards.ts';
import { sysOk } from '../../lib/graph/files.ts';
import type { Ctx } from '../context.ts';
import type { Obs } from './tracker-obs.ts';
import type { DatedItem } from '../../lib/scope.ts';

type Rec = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const MAX_ROWS = 250_000;
const memo = new WeakMap<Ctx, Obs[]>(), byKeyMemo = new WeakMap<Ctx, Map<string, Obs>>();

/** One observation per Jira work_item of the history tier: sys `jira:<tenant>` (the alias it was ingested under; plain `jira` when that is not a valid system name), xid the issue key; fields status, updated, title, story_points, assignee (the display
 *  name), sprint_name and sprint_state (the active sprint of the issue, else its latest one). Empty when the graph has no history or no Jira rows. */
export function historyObs(ctx: Ctx): Obs[] {
  const hit = memo.get(ctx);
  if (hit) return hit;
  const out: Obs[] = [];
  try {
    const sprints = new Map<string, Rec>(), people = new Map<string, string>();
    for (const r of readHistory(ctx, 'sprint')) sprints.set(String(r.id), r);
    for (const r of readHistory(ctx, 'person')) people.set(String(r.id), str(r.display_name));
    let n = 0;
    scanHistory(ctx, 'work_item', (r) => {
      if (++n > MAX_ROWS || str(r.tracker) !== 'jira' || !str(r.key)) return;
      const ids = Array.isArray(r.sprints) ? r.sprints.filter((x): x is string => typeof x === 'string') : [];
      const rows = ids.map((id) => sprints.get(id)).filter((x): x is Rec => x !== undefined);
      const current = rows.find((s) => s.state === 'active') ?? [...rows].sort((a, b) => str(b.start).localeCompare(str(a.start)) || str(b.name).localeCompare(str(a.name)))[0];
      const assignee = str(r.assignee) === '' ? '' : people.get(str(r.assignee)) ?? '';
      const fields: Rec = { status: str(r.status), updated: str(r.updated), title: str(r.summary), summary: str(r.summary) };
      if (typeof r.points === 'number' && Number.isFinite(r.points)) fields.story_points = r.points;
      if (assignee !== '') fields.assignee = assignee;
      if (current) { fields.sprint_name = str(current.name); fields.sprint_state = str(current.state); }
      const tenant = str((r.src as Rec | undefined)?.tenant), sys = tenant !== '' && sysOk(`jira:${tenant}`) ? `jira:${tenant}` : 'jira'; // the tenant is the alias the work item was ingested under
      out.push({ sys, xid: str(r.key), fields, seen: (str(r.seen) || str(r.updated)).slice(0, 10) });
    });
  } catch { /* a graph with no history tier, or one unreadable: no observation from it, the cache alone speaks */ }
  memo.set(ctx, out);
  return out;
}

/** The observation of one Jira key in the history tier, or undefined. */
export function historyObsOf(ctx: Ctx, key: string): Obs | undefined {
  let m = byKeyMemo.get(ctx);
  if (!m) { m = new Map(historyObs(ctx).map((o) => [o.xid, o])); byKeyMemo.set(ctx, m); }
  return m.get(key);
}

/** The index `obs` rows (the file tracker cache) plus the history-tier observations, in the row shape the SQL readers of `obs` use (`check --drift`, `flow acts`, the identity
 *  view). A (sys, xid) the cache already holds is not duplicated: the cache row stands. */
export function withHistoryObs<T extends { sys: unknown; xid?: unknown }>(ctx: Ctx, rows: readonly T[]): Array<T | { sys: string; xid: string; type: string; fields: Rec; links: unknown[]; seen: string }> {
  const have = new Set(rows.map((r) => `${String(r.sys)}\0${String(r.xid)}`));
  const extra = historyObs(ctx).filter((o) => !have.has(`${o.sys}\0${o.xid}`)).map((o) => ({ sys: o.sys, xid: o.xid, type: 'ticket', fields: o.fields, links: [] as unknown[], seen: o.seen }));
  return extra.length ? [...rows, ...extra] : [...rows];
}

const datedMemo = new WeakMap<Ctx, DatedItem[]>();
/** The Jira work items of the history tier that are tasks (an epic, hierarchy above 0, is a container and holds no points of its own) with the day each was created and resolved and its
 *  points: what the burn-up derives scope history from when there are no daily snapshots. Empty when the graph has no history or no Jira rows. */
export function historyDatedItems(ctx: Ctx): DatedItem[] {
  const hit = datedMemo.get(ctx);
  if (hit) return hit;
  const out: DatedItem[] = [];
  try {
    let n = 0;
    scanHistory(ctx, 'work_item', (r) => {
      if (++n > MAX_ROWS || str(r.tracker) !== 'jira' || str(r.created) === '' || (typeof r.hierarchy === 'number' && r.hierarchy > 0)) return;
      out.push({ created: str(r.created), resolved: str(r.resolved) === '' ? null : str(r.resolved), points: typeof r.points === 'number' && Number.isFinite(r.points) ? r.points : null });
    });
  } catch { /* no history tier: nothing is derived */ }
  datedMemo.set(ctx, out);
  return out;
}
