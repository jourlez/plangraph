// The tracker observations of the fetched cache (cache/*.jsonl) and what they say about a ticket: shared by `record schedule tracker` (owner and
// sprint to write) and `check --stale --impact` (who is affected). Tracker text (assignee, status) is untrusted: callers print it through oneLine
// or ident inside a fence.
import { resolve } from '../../lib/identity.ts';
import { sprintBoard, sprintNumberOf, sprintWindows } from '../../lib/graph/sprint.ts';
import { openStore } from '../../lib/planstore.ts';
import type { SprintWindow } from '../../lib/graph/sprint.ts';
import { newestObservations, obsFor, sysName } from '../../lib/status-derive.ts';
import type { Obs } from '../../lib/status-derive.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import { taskFacts } from '../../lib/flow/rtm.ts';
import { identityMapOf } from './shared.ts';
import { historyObs } from './history-obs.ts';
import type { Ctx } from '../context.ts';
import type { Model } from '../../lib/model.ts';
import type { TicketFacts } from './impact-io.ts';

type Rec = Record<string, unknown>;
export { obsFor, sysName };
export type { Obs };
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const windowMemo = new WeakMap<Ctx, SprintWindow[]>();
/** The plan sprint number of a tracker sprint (`fields` of an observation): by the days of the sprint when the tracker gave them (two boards can run the same days under different names), else the number its name ends with. */
export function sprintWindowsOf(ctx: Ctx): SprintWindow[] {
  let w = windowMemo.get(ctx);
  if (w === undefined) {
    let rows: Array<{ n: unknown; start?: unknown; end?: unknown; boards?: unknown }> = []; try { rows = openStore(ctx).readKind('sprint', { defaults: false }) as typeof rows; } catch { /* no sprint rows yet: the names alone */ } // the text, not the index: the boards map is not an index column
    w = sprintWindows(rows, [...newestObs(ctx).values()].map((o) => o.fields)); windowMemo.set(ctx, w);
  }
  return w;
}
export function sprintNo(ctx: Ctx): (fields: Record<string, unknown>) => number | null {
  // the windows are read when an observation carries the days of its sprint or a board name (`ST 78`); a bare name needs none
  return (f) => ((typeof f.sprint_start === 'string' && typeof f.sprint_end === 'string') || (typeof f.sprint_name === 'string' && sprintBoard(f.sprint_name) !== '') ? sprintNumberOf(f, sprintWindowsOf(ctx)) : sprintNumberOf(f, []));
}

/** The newest observation (by `seen`; the later file row on a tie) of each `sys\0xid` in the cache files. */
export function newestObs(ctx: Ctx): Map<string, Obs> { return newestObservations(ctx.dir, historyObs(ctx)); } // the history tier: `ingest source jira` feeds the same readers

/** One observation per ticket, for a count over tickets (`status --velocity`, `record history`). A Jira alias is a local label for a site, so after a rename or
 *  with a second alias the cache holds the same key under both labels (`jira:alpha` and `jira:beta`): the copies are one ticket, and the one whose ticket was
 *  updated last (the tracker's own `updated`; else the later `seen`, the later row on a tie) stands, as `obsFor` already reads a bare `jira` reference. Any other
 *  system keeps its exact label: pull request 1 of one repository is not pull request 1 of another. */
export function newestPerTicket(observed: ReadonlyMap<string, Obs>): Obs[] {
  const updated = (o: Obs): number => Date.parse(str(o.fields.updated)), out = new Map<string, Obs>();
  for (const o of observed.values()) {
    const k = `${sysName(o.sys) === 'jira' ? 'jira' : o.sys}\0${o.xid}`, p = out.get(k);
    if (!p) { out.set(k, o); continue; }
    const a = updated(o), b = updated(p);
    if (!(Number.isFinite(a) && Number.isFinite(b) && a !== b ? a > b : o.seen >= p.seen)) continue;
    out.set(k, o);
  }
  return [...out.values()];
}

/** Who is affected, per ticket key (`check --stale --impact`): owner and sprint from the schedule row, else from the observation of the tracker key
 *  that tracks it (the person the identity map gives for the assignee, else the assignee's name; the number in the sprint name); status from that
 *  observation, else the ticket's stored tracker status, else the plan or flow state; `done` when the task is finished (tracker Done or one of
 *  config.closed_statuses, impl_status done, or its flow events say done). */
export function ticketFactsOf(ctx: Ctx, model: Model, xrefs: readonly Rec[], keys: readonly string[]): TicketFacts {
  const observed = newestObs(ctx), map = identityMapOf(ctx), closed = closedStatuses(model.config);
  const track = new Map<string, Rec>();
  for (const x of xrefs) if (x.type === 'ticket' && typeof x.sys === 'string' && typeof x.id === 'string' && typeof x.xid === 'string' && !track.has(x.id)) track.set(x.id, x);
  const events = readEvents(ctx.dir).map((e) => ({ ...e, evidence: Array.isArray(e.evidence) ? e.evidence.filter((s): s is string => typeof s === 'string') : [] }));
  const flow = taskFacts(model, events as never, keys.filter((k) => model.tickets.has(k)));
  return (key) => {
    const t = model.tickets.get(key), p = model.sched.get(key), f = flow.get(key), x = track.get(key), o = x ? obsFor(observed, String(x.sys), String(x.xid)) : null;
    const assignee = o ? str(o.fields.assignee) : '', tracker = o ? str(o.fields.status) : '';
    const owner = p?.owner || (assignee ? resolve(map, `${o?.sys}:${assignee}`, assignee) ?? assignee : null);
    const sprint = typeof p?.sprint === 'number' ? p.sprint : o ? sprintNo(ctx)(o.fields) : null;
    const status = tracker || (typeof t?.jira_status === 'string' && t.jira_status !== '' ? t.jira_status : '') || (f && f.state !== 'proposed' ? f.state : t?.impl_status ?? '');
    const done = isClosed(model, key) || (tracker !== '' && closed.has(tracker)) || f?.done === true;
    return { title: typeof t?.summary === 'string' && t.summary !== key ? t.summary : undefined, status: status || undefined, owner, sprint, done };
  };
}
