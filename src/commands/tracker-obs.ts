// The tracker observations of the fetched cache (cache/*.jsonl) and what they say about a ticket: shared by `record schedule tracker` (owner and
// sprint to write) and `check --stale --impact` (who is affected). Tracker text (assignee, status) is untrusted: callers print it through oneLine
// or ident inside a fence.
import path from 'node:path';
import { resolve } from '../../lib/identity.ts';
import { sprintNumber } from '../../lib/graph/sprint.ts';
import { CACHE_FILES, obsProblem } from '../../lib/graph/obs.ts';
import { parseJsonl, readDataCapped } from '../../lib/jsonl.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import { taskFacts } from '../../lib/flow/rtm.ts';
import { identityMapOf } from './shared.ts';
import { historyObs } from './history-obs.ts';
import type { Ctx } from '../context.ts';
import type { Model } from '../../lib/model.ts';
import type { TicketFacts } from './impact-io.ts';

type Rec = Record<string, unknown>;
export interface Obs { sys: string; xid: string; fields: Rec; seen: string }
const CACHE_BYTES = 256 << 20;
export const sysName = (s: string): string => (s.includes(':') ? s.slice(0, s.indexOf(':')) : s);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The newest observation (by `seen`; the later file row on a tie) of each `sys\0xid` in the cache files. */
export function newestObs(ctx: Ctx): Map<string, Obs> {
  const out = new Map<string, Obs>();
  for (const f of CACHE_FILES) {
    let text: string;
    try { text = readDataCapped(path.join(ctx.dir, f), CACHE_BYTES); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    for (const r of parseJsonl(text, f, { validate: obsProblem })) {
      const o: Obs = { sys: r.sys as string, xid: r.xid as string, fields: r.fields as Rec, seen: r.seen as string }, k = `${o.sys}\0${o.xid}`, p = out.get(k);
      if (!p || o.seen >= p.seen) out.set(k, o);
    }
  }
  for (const o of historyObs(ctx)) { const k = `${o.sys}\0${o.xid}`, p = out.get(k); if (!p || o.seen >= p.seen) out.set(k, o); } // the history tier: `ingest source jira` feeds the same readers
  return out;
}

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

/** The observation of a xref: the exact system, or (a bare `jira` xref) the newest of every `jira:<alias>`; `only` limits the system. */
export function obsFor(observed: ReadonlyMap<string, Obs>, sys: string, xid: string, only?: string): Obs | null {
  let best: Obs | null = null;
  for (const o of observed.values()) {
    if (o.xid !== xid || (o.sys !== sys && !(sys === 'jira' && sysName(o.sys) === 'jira'))) continue;
    if (only !== undefined && o.sys !== only && sysName(o.sys) !== only) continue;
    if (!best || o.seen >= best.seen) best = o;
  }
  return best;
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
    const sprint = typeof p?.sprint === 'number' ? p.sprint : o ? sprintNumber(str(o.fields.sprint_name)) : null;
    const status = tracker || (typeof t?.jira_status === 'string' && t.jira_status !== '' ? t.jira_status : '') || (f && f.state !== 'proposed' ? f.state : t?.impl_status ?? '');
    const done = isClosed(model, key) || (tracker !== '' && closed.has(tracker)) || f?.done === true;
    return { title: typeof t?.summary === 'string' && t.summary !== key ? t.summary : undefined, status: status || undefined, owner, sprint, done };
  };
}
