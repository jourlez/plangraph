// Format 6: a task's status is not stored. The tracker owns it, so it is derived, at index-build time, from the newest tracker observation of the issue the task
// is linked to (the fetch cache and the history tier), the owner's reopening, and a done marker (`impl_status: done`, the plan's own proof for a task the tracker does not
// close). This module is the one rule; the index build (src/db.ts), `plangraph maintain migrate` (the 5 to 6 step) and the model loader all call it.
// Tracker text is untrusted: it is compared and counted, never printed.
import path from 'node:path';
import { CACHE_FILES, obsProblem } from './graph/obs.ts';
import { sysOk } from './graph/files.ts';
import { currentSprint } from './graph/sprint.ts';
import { readHistory, scanHistory } from './history/shards.ts';
import { parseJsonl, readDataCapped } from './jsonl.ts';
import { latestProof, readProofs } from './proof.ts';
import type { PlanStore } from './planstore.ts';

type Rec = Record<string, unknown>;
/** The story points of an observation field: a finite number >= 0 from a number (the history tier stores one) or a numeric string (the fetch cache stores one); null for anything else. One reader for every producer. */
export function pointsOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface Obs { sys: string; xid: string; fields: Rec; seen: string; links?: Rec[] }
const CACHE_BYTES = 256 << 20;
const MAX_ROWS = 250_000;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
export const sysName = (s: string): string => (s.includes(':') ? s.slice(0, s.indexOf(':')) : s);

/** The fields a Jira issue always has: an observation that holds one empty was written from an input that did not carry it. */
const NEVER_EMPTY = ['summary', 'status', 'updated'] as const;
/** The ONE precedence rule between the cache row and the history row of one issue, for every reader: the one seen later stands, the history row on the same day (it is the
 *  whole read); a summary, status or updated the standing one holds empty is taken from the other. `history` says which one stands. */
export function standingObs(cache: Obs, history: Obs): { obs: Obs; history: boolean } {
  const wins = history.seen >= cache.seen, win = wins ? history : cache, other = wins ? cache : history;
  const blank = NEVER_EMPTY.filter((k) => str(win.fields[k]) === '' && str(other.fields[k]) !== '');
  if (!blank.length) return { obs: win, history: wins };
  const fields: Rec = { ...win.fields };
  for (const k of blank) fields[k] = other.fields[k];
  return { obs: { ...win, fields }, history: wins };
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

/** Every Jira sprint of the history tier, with or without issues: id (the number the tracker uses), name and the days it runs. The writer maps a plan sprint to one of these when no fetched issue sits in it yet. */
export function historySprintRows(dir: string): Array<{ id: string; name: string; start: string; end: string }> {
  const out: Array<{ id: string; name: string; start: string; end: string }> = [];
  try {
    for (const r of readHistory(dir, 'sprint')) {
      const id = str(r.id).replace(/^jira:/, '');
      if (!/^\d{1,12}$/.test(id) || str(r.tracker ?? 'jira') !== 'jira') continue;
      out.push({ id, name: str(r.name), start: str(r.start).slice(0, 10), end: str(r.end).slice(0, 10) });
    }
  } catch { /* no history tier */ }
  return out;
}

/** One observation per Jira work_item of the history tier (see src/commands/history-obs.ts): status, updated, title, story_points, assignee (display name), sprint_name and sprint_state. */
export function historyObservations(dir: string): Obs[] {
  const out: Obs[] = [];
  try {
    const sprints = new Map<string, Rec>(), people = new Map<string, string>();
    for (const r of readHistory(dir, 'sprint')) sprints.set(String(r.id), r);
    for (const r of readHistory(dir, 'person')) people.set(String(r.id), str(r.display_name));
    let n = 0;
    scanHistory(dir, 'work_item', (r) => {
      if (++n > MAX_ROWS || str(r.tracker) !== 'jira' || !str(r.key)) return;
      const ids = Array.isArray(r.sprints) ? r.sprints.filter((x): x is string => typeof x === 'string') : [];
      const rows = ids.map((id) => sprints.get(id)).filter((x): x is Rec => x !== undefined);
      const current = currentSprint(rows);
      const assignee = str(r.assignee) === '' ? '' : people.get(str(r.assignee)) ?? '';
      const fields: Rec = { status: str(r.status), updated: str(r.updated), title: str(r.summary), summary: str(r.summary) };
      if (typeof r.points === 'number' && Number.isFinite(r.points)) fields.story_points = r.points;
      if (assignee !== '') fields.assignee = assignee;
      if (!current && Array.isArray(r.sprints) && r.sprints.length === 0) fields.sprint = ''; // in no sprint: known, not unknown (the writer then diffs it against the plan)
      if (current) { const sid = str(current.id).replace(/^jira:/, ''); if (/^\d{1,12}$/.test(sid)) fields.sprint = sid; } // the tracker sprint id: the writer maps a plan sprint to it and diffs the sprint of an issue
      const parentKey = str(r.parent).replace(/^jira:/, ''); // the issue's parent (its epic, in a team-managed project): `check --conformance` and DRIFT_PARENT read it
      if (parentKey !== '') fields.parent = parentKey;
      if (str(r.type) !== '') fields.issue_type = str(r.type);
      if (current) { fields.sprint_name = str(current.name); fields.sprint_state = str(current.state);
        if (/^\d{4}-\d{2}-\d{2}/.test(str(current.start)) && /^\d{4}-\d{2}-\d{2}/.test(str(current.end))) { fields.sprint_start = str(current.start).slice(0, 10); fields.sprint_end = str(current.end).slice(0, 10); } // the days of the sprint: two boards can run the same days under different names
      }
      const tenant = str((r.src as Rec | undefined)?.tenant), sys = tenant !== '' && sysOk(`jira:${tenant}`) ? `jira:${tenant}` : 'jira';
      // the links the cache keeps of an issue (`x-jira/blocks` to each issue this one blocks), so a reader gets them from either tier
      const links = (Array.isArray(r.links) ? (r.links as Rec[]) : []).filter((l) => l !== null && typeof l === 'object' && str(l.type).toLowerCase() === 'blocks' && l.direction === 'out' && /^jira:[A-Z][A-Z0-9]*-\d+$/.test(str(l.to))).map((l) => ({ rel: 'x-jira/blocks', sys, xid: str(l.to).slice(5) }));
      out.push({ sys, xid: str(r.key), fields, seen: (str(r.seen) || str(r.updated)).slice(0, 10), links });
    });
  } catch { /* a graph with no history tier, or one unreadable: the cache alone speaks */ }
  return out;
}

/** The newest observation (by `seen`; the later one on a tie) of each `sys\0xid`: the cache files, then the history tier. */
export function newestObservations(dir: string, history: readonly Obs[] = historyObservations(dir)): Map<string, Obs> {
  const out = new Map<string, Obs>();
  for (const f of CACHE_FILES) {
    let text: string;
    try { text = readDataCapped(path.join(dir, f), CACHE_BYTES); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c === 'ENOENT' || c === 'ENOTDIR') continue; throw e; } // a missing cache, or a path under a file, is no cache
    for (const r of parseJsonl(text, f, { validate: obsProblem })) {
      const o: Obs = { sys: r.sys as string, xid: r.xid as string, fields: r.fields as Rec, seen: r.seen as string, links: Array.isArray(r.links) ? (r.links as Rec[]) : [] }, k = `${o.sys}\0${o.xid}`, p = out.get(k);
      if (!p || o.seen >= p.seen) out.set(k, o);
    }
  }
  for (const o of history) { const k = `${o.sys}\0${o.xid}`, p = out.get(k); out.set(k, p ? standingObs(p, o).obs : o); }
  return out;
}

/** plan ticket key -> status of the newest observation of its Jira xref (xref rows type `ticket`, sys jira*); `updated` gets the tracker's own last-change time. */
export function trackerStatusesOf(observed: ReadonlyMap<string, Obs>, xrefs: ReadonlyArray<Rec>, updated?: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  if (!observed.size) return out;
  const byXid = new Map<string, Map<string, Obs>>();
  for (const [k, o] of observed) { const m = byXid.get(o.xid) ?? new Map<string, Obs>(); m.set(k, o); byXid.set(o.xid, m); }
  for (const x of xrefs) {
    if (x.type !== 'ticket' || typeof x.id !== 'string' || typeof x.sys !== 'string' || typeof x.xid !== 'string' || sysName(x.sys) !== 'jira' || out.has(x.id)) continue;
    const o = obsFor(byXid.get(x.xid) ?? new Map<string, Obs>(), x.sys, x.xid), s = o && typeof o.fields.status === 'string' ? o.fields.status.trim() : '';
    if (s !== '') { out.set(x.id, s); const u = o && typeof o.fields.updated === 'string' ? o.fields.updated.trim() : ''; if (u !== '') updated?.set(x.id, u); }
  }
  return out;
}

/** True when the reopening is newer than the tracker's last change to the issue (or the tracker gives no time): the owner's word that the work is not there stands. */
export const reopenStands = (reopened: string | undefined, trackerUpdated: string | undefined): boolean => reopened !== undefined && (trackerUpdated === undefined || trackerUpdated === '' || reopened > trackerUpdated);

/** task key -> when it was last reopened, for the tasks whose newest proof is a reopening (a later reopen_undone cancels it). A ticket's `reopened` text (`reason (YYYY-MM-DD)`) stands in for a task with
 *  no proof: its date, as the end of that day; an unreadable date counts as later than any tracker change. `reopenedText` gives each ticket's `reopened` field. */
export function reopenedMap(store: Pick<PlanStore, 'readExtNodes'>, reopenedText: ReadonlyMap<string, unknown>): Map<string, string> {
  const out = new Map<string, string>(), seen = new Set<string>(), proofs = readProofs(store);
  for (const k of new Set(proofs.map((p) => p.task))) { const p = latestProof(proofs, k); if (p !== null) { seen.add(k); if (p.kind === 'reopened') out.set(k, p.at); } }
  for (const [k, text] of reopenedText) {
    if (seen.has(k) || typeof text !== 'string') continue;
    const m = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(text);
    out.set(k, m ? `${m[1]}T23:59:59.999Z` : '9999-12-31T00:00:00.000Z');
  }
  return out;
}

/** task key -> when its code was last verified as built (a flow `done` with evidence or a `code_verified` proof), for the tasks whose newest proof says so; a later reopening cancels it. */
export function verifiedMap(store: Pick<PlanStore, 'readExtNodes'>): Map<string, string> {
  const proofs = readProofs(store), out = new Map<string, string>();
  for (const k of new Set(proofs.map((p) => p.task))) { const p = latestProof(proofs, k); if (p !== null && (p.kind === 'flow_done' || p.kind === 'code_verified')) out.set(k, p.at); }
  return out;
}

export interface DerivedStatus {
  /** The status the index holds in `jira_status` ('' when nothing says anything). */
  status: string;
  /** True when the owner's reopening stands: the done marker no longer closes the task for the solver. */
  clearImpl: boolean;
}
export interface DeriveInput {
  tickets: ReadonlyArray<{ key: string; impl_status?: unknown }>;
  /** plan key -> the tracker's status and its `updated` (trackerStatusesOf). */
  tracker: ReadonlyMap<string, string>;
  updated: ReadonlyMap<string, string>;
  reopened: ReadonlyMap<string, string>;
  /** task key -> when its code was verified as built (verifiedMap). */
  verified?: ReadonlyMap<string, string>;
  closed: ReadonlySet<string>;
}
/** The ONE rule of format 6. In order: a reopening that stands makes the task To Do (and no done marker closes it); a code verification newer than the tracker's last change closes a task the tracker has not closed ('Done'); a done marker closes a task the tracker has not closed ('Done');
 *  else the tracker's status; else ''. A task with no tracker issue keeps its status through the done marker (a flow `done` with evidence writes it). */
export function deriveStatuses(i: DeriveInput): Map<string, DerivedStatus> {
  const out = new Map<string, DerivedStatus>();
  for (const t of i.tickets) {
    const tr = i.tracker.get(t.key) ?? '';
    if (reopenStands(i.reopened.get(t.key), i.updated.get(t.key))) { out.set(t.key, { status: 'To Do', clearImpl: true }); continue; }
    if (i.verified?.has(t.key) && reopenStands(i.verified.get(t.key), i.updated.get(t.key)) && !i.closed.has(tr)) { out.set(t.key, { status: 'Done', clearImpl: false }); continue; }
    if (t.impl_status === 'done' && !i.closed.has(tr)) { out.set(t.key, { status: 'Done', clearImpl: false }); continue; }
    out.set(t.key, { status: tr, clearImpl: false });
  }
  return out;
}

/** The tickets with the derived `jira_status` (and the `impl_status` a standing reopening clears) filled in, for a reader that loads the plan from its files and not from the index (`loadModel`). */
export function withDerivedStatus<T extends { key: string; impl_status?: unknown; reopened?: unknown }>(dir: string, store: Pick<PlanStore, 'readKind' | 'readExtNodes'>, tickets: readonly T[], closed: ReadonlySet<string>): Array<T & { jira_status: string }> {
  const updated = new Map<string, string>(), tracker = trackerStatusesOf(newestObservations(dir), store.readKind('xref') as Rec[], updated);
  const derived = deriveStatuses({ tickets, tracker, updated, reopened: reopenedMap(store, new Map(tickets.map((t) => [t.key, t.reopened] as const))), verified: verifiedMap(store), closed });
  return tickets.map((t) => { const d = derived.get(t.key) as DerivedStatus, { impl_status: _impl, ...rest } = t; return (d.clearImpl ? { ...rest, jira_status: d.status } : { ...t, jira_status: d.status }) as T & { jira_status: string }; });
}
