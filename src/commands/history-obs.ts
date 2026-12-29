// The tracker observations that the history tier already holds. `plangraph ingest source jira` writes work_item and sprint rows to history/; the readers of
// "what the tracker says about a ticket" (done, velocity, forecast, drift, schedule tracker) read observations through newestObs (tracker-obs.ts). This
// module turns each Jira work_item into the observation those readers expect, so one ingest feeds both and no second fetch into cache/ is needed.
// Tracker text (status, assignee, sprint name) is untrusted: it is compared and counted, never printed outside a fence, as for any observation.
import { scanHistory } from '../../lib/history/shards.ts';
import type { Ctx } from '../context.ts';
import { historyObservations, standingObs } from '../../lib/status-derive.ts';
import type { Obs } from '../../lib/status-derive.ts';
import type { DatedItem } from '../../lib/scope.ts';

type Rec = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const MAX_ROWS = 250_000;
const memo = new WeakMap<Ctx, Obs[]>(), byKeyMemo = new WeakMap<Ctx, Map<string, Obs>>();

/** One observation per Jira work_item of the history tier: sys `jira:<tenant>` (the alias it was ingested under; plain `jira` when that is not a valid system name), xid the issue key; fields status, updated, title, story_points, assignee (the display
 *  name), sprint_name and sprint_state (of the active sprint of the issue, else the earliest future one, else the latest closed one). Empty when the graph has no history or no Jira rows. */
export function historyObs(ctx: Ctx): Obs[] {
  const hit = memo.get(ctx);
  if (hit) return hit;
  const out = historyObservations(ctx.dir);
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
 *  view). A (sys, xid) both hold is one row, chosen by the one precedence rule (standingObs, lib/status-derive.ts): the one seen later, the history row on the same day,
 *  and a summary, status or updated it holds empty comes from the other. A cache row keeps the form the query gave it (`fields` as JSON text or as an object). */
export function withHistoryObs<T extends { sys: unknown; xid?: unknown }>(ctx: Ctx, rows: readonly T[]): Array<T | { sys: string; xid: string; type: string; fields: Rec; links: unknown[]; seen: string }> {
  const hist = new Map(historyObs(ctx).map((o) => [`${o.sys}\0${o.xid}`, o]));
  if (!hist.size) return [...rows];
  const asRow = (o: Obs) => ({ sys: o.sys, xid: o.xid, type: 'ticket', fields: o.fields, links: (o.links ?? []) as unknown[], seen: o.seen });
  const out: Array<T | ReturnType<typeof asRow>> = [];
  for (const r of rows) {
    const k = `${String(r.sys)}\0${String(r.xid)}`, h = hist.get(k);
    if (!h) { out.push(r); continue; }
    hist.delete(k);
    const raw = (r as { fields?: unknown }).fields, text = typeof raw === 'string';
    let held: Rec = {};
    try { const p: unknown = text ? JSON.parse(raw as string) : raw; if (p !== null && typeof p === 'object' && !Array.isArray(p)) held = p as Rec; } catch { /* a damaged row says nothing */ }
    const s = standingObs({ sys: h.sys, xid: h.xid, fields: held, seen: str((r as { seen?: unknown }).seen) }, h);
    if (s.history) out.push(asRow(s.obs));
    else out.push(s.obs.fields === held ? r : { ...r, fields: text ? JSON.stringify(s.obs.fields) : s.obs.fields });
  }
  for (const h of hist.values()) out.push(asRow(h));
  return out;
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
