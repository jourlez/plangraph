// Reads the inputs of the delivered layer (lib/spec/delivered.ts) from the graph: the newest tracker observation of each ticket (the history tier's work item row, or the tracker cache),
// the plan's own status, and the code evidence that the history tier already holds (commit_ref and pull_request rows that name the ticket's tracker key). Read-only, offline.
// Nothing is invented: a graph with no commit or pull request rows has no code evidence, and the result says so. Tracker, commit and pull request text is untrusted: compared and counted, never printed.
import { closedStatuses } from '../../lib/frozen.ts';
import { scanHistory } from '../../lib/history/shards.ts';
import { docsOnly, prMerged, skipSubject } from '../../lib/spec/delivered.ts';
import { newestObs, obsFor, sysName } from './tracker-obs.ts';
import type { CovTicket } from '../../lib/spec/coverage.ts';
import type { DelivLists, DelivTicket, TrackerObs } from '../../lib/spec/delivered.ts';
import type { Ctx } from '../context.ts';

type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const STARTED = new Set(['claimed', 'in_progress', 'in_review']);

export interface DeliveredInputs {
  tickets: Map<string, DelivTicket>;
  /** how many commit and pull request rows the graph holds at all: with none, no ticket can have code evidence and the lower bound says nothing */
  code: { commits: number; pullRequests: number };
  /** tickets with a revert-prefixed commit: a revert does not cancel earlier evidence in this version */
  reverts: number;
}

/** The inputs for `keys` (plan ticket keys): `ticketRows` are the plan's ticket rows, `xrefs` its xref rows, `facts` the flow facts. */
export function deliveredInputs(ctx: Ctx, keys: ReadonlySet<string>, ticketRows: readonly Row[], xrefs: readonly Row[], facts: ReadonlyMap<string, CovTicket>, lists: DelivLists): DeliveredInputs {
  const closed = closedStatuses(ctx.config()), byKey = new Map(ticketRows.map((t) => [str(t.key), t] as const));
  // the tracker work item id (`jira:KEY`) of each plan ticket, from its xrefs
  const ids = new Map<string, { sys: string; xid: string; id: string }[]>();
  for (const x of xrefs) {
    const key = str(x.id), sys = str(x.sys), xid = str(x.xid);
    if (x.type !== 'ticket' || !keys.has(key) || sys === '' || xid === '') continue;
    const l = ids.get(key) ?? [];
    l.push({ sys, xid, id: `${sysName(sys)}:${xid}` });
    ids.set(key, l);
  }
  const wanted = new Set([...ids.values()].flatMap((l) => l.map((x) => x.id)));
  // the history tier's work items we need: status category and resolution live only there
  const items = new Map<string, Row>();
  scanHistory(ctx, 'work_item', (r) => { const id = str(r.id); if (wanted.has(id)) items.set(id, r); });
  const observed = newestObs(ctx);
  // code evidence per tracker work item id: the work items of a row that we need (a row that names none of them is skipped)
  const named = (r: Row): string[] => [r.work_items].flat().filter((x): x is string => typeof x === 'string' && wanted.has(x));
  const evidenceOf = new Map<string, Set<string>>(), revertsOf = new Set<string>(), code = { commits: 0, pullRequests: 0 };
  const add = (w: string, id: string): void => { evidenceOf.set(w, (evidenceOf.get(w) ?? new Set<string>()).add(id)); };
  scanHistory(ctx, 'commit_ref', (r) => {
    code.commits++;
    const wi = named(r), paths = [r.paths].flat().filter((p): p is string => typeof p === 'string');
    if (skipSubject(str(r.subject), lists)) for (const w of wi) revertsOf.add(w);
    else if (!docsOnly(paths, lists)) for (const w of wi) add(w, str(r.id));
  });
  scanHistory(ctx, 'pull_request', (r) => {
    code.pullRequests++;
    if (prMerged(str(r.state), str(r.merge_commit), lists)) for (const w of named(r)) add(w, str(r.id));
  });
  const tickets = new Map<string, DelivTicket>();
  let reverts = 0;
  for (const key of [...keys].sort()) {
    const f = facts.get(key) as CovTicket, row = byKey.get(key), mine = ids.get(key) ?? [];
    let newest: ReturnType<typeof obsFor> = null;
    for (const x of mine) { const o = obsFor(observed, x.sys, x.xid); if (o !== null && (newest === null || o.seen >= newest.seen)) newest = o; }
    let obs: TrackerObs | null = null;
    if (newest !== null) {
      const status = str(newest.fields.status), h = items.get(`${sysName(newest.sys)}:${newest.xid}`);
      // the work item row describes this observation when it has the same status; else the observation is a cache one and holds a status alone
      const own = h !== undefined && str(h.status) === status, d: Row = own ? h : {};
      obs = { tier: own ? 'history' : 'cache', status, category: str(d.status_category), resolution: str(d.resolution), at: newest.seen };
    }
    const planStatus = str(row?.jira_status), implStatus = str(row?.impl_status);
    const planDone = closed.has(planStatus) || (key.startsWith('sp:') && implStatus === 'done');
    if (mine.some((x) => revertsOf.has(x.id))) reverts++;
    const flow = f.flow as { state: string; done: boolean }; // ticketFacts (spec-io.ts) is the only producer and always sets it
    tickets.set(key, { key, obs, planKnown: planStatus !== '' || implStatus !== '', planDone, flowDone: flow.done, flowStarted: STARTED.has(flow.state), proven: f.proven, code: new Set(mine.flatMap((x) => [...(evidenceOf.get(x.id) ?? [])])).size });
  }
  return { tickets, code, reverts };
}
