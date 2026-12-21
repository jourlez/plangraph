// Drift between the plan and the observation cache (docs/superpowers/plans/2026-11-25-graph-v2-amendment.md section 3.4). Pure: rows in,
// findings out, no file, no clock, no network. The plan files are the authority for the planned owner, sprint and `needs`; the tracker
// observation is the authority for status, real assignee and real sprint. A finding is advisory: nothing here writes a file.
// Codes: DRIFT_ASSIGNEE, UNMAPPED_ASSIGNEE, DRIFT_SPRINT, DRIFT_DONE, DRIFT_OPEN, DRIFT_LINK, DRIFT_PARENT, DRIFT_TITLE, XREF_STALE, XREF_ORPHAN. The same input gives the same findings in the same order.

import { resolve } from '../identity.ts';
import { sprintNumber } from './sprint.ts';
import type { IdentityMap } from '../identity.ts';

const DRIFT_CODES = Object.freeze(['DRIFT_ASSIGNEE', 'UNMAPPED_ASSIGNEE', 'DRIFT_SPRINT', 'DRIFT_DONE', 'DRIFT_OPEN', 'DRIFT_LINK', 'XREF_STALE', 'XREF_ORPHAN', 'DRIFT_PARENT', 'DRIFT_TITLE'] as const);
type DriftCode = (typeof DRIFT_CODES)[number];
export const DEFAULT_STALE_DAYS = 14;

interface DriftTicket { key: string; jira_status?: unknown; impl_status?: unknown; summary?: unknown; epic?: unknown }
interface DriftSchedule { key: string; owner?: unknown; sprint?: unknown }
interface DriftEdge { consumer: string; producer: string }
interface DriftXref { type: string; id: string; sys: string; xid: string }
interface DriftObs { sys: string; xid: string; type: string; fields: unknown; links: unknown; seen: string }
export interface DriftInput {
  tickets: readonly DriftTicket[]; /** rows of the `current` schedule version only */ schedule: readonly DriftSchedule[];
  edges: readonly DriftEdge[]; xrefs: readonly DriftXref[]; obs: readonly DriftObs[];
  /** the closed tracker statuses (`Done` and config.closed_statuses), compared case-insensitively */ closed: ReadonlySet<string>;
  staleDays: number; /** YYYY-MM-DD */ today: string;
  /** the local identity map (task 14). Absent: an assignee differing from the owner is DRIFT_ASSIGNEE as before. Present: DRIFT_ASSIGNEE only when
   * `<sys>:<assignee>` resolves to a person other than the owner, and UNMAPPED_ASSIGNEE when it resolves to none. */
  identities?: IdentityMap | undefined;
  /** DRIFT_TITLE is reported only when the plan's titles are pushed (config tracker.push names `title`); DRIFT_PARENT only when `parent` is pushed (the default). Absent: both off. */
  check?: { title: boolean; parent: boolean } | undefined;
  /** the plan sprint number of a tracker sprint (lib/graph/sprint.ts sprintNumberOf): the days it runs when the tracker gave them, else its name. Absent: the name. */
  sprintNo?: ((fields: Record<string, unknown>) => number | null) | undefined;
  /** alias -> the site it points at (the registry: `cloud:<id>` or `host:<host>`). Two `jira:<alias>` labels with the same site hold ONE issue under one key, so
   * drift reads the newest copy of it only; an alias with no site is its own (two sites can share a key). Absent: no label is known to share a site. */
  sites?: Readonly<Record<string, string>> | undefined;
}

/** One observation per ticket: the copies of a Jira issue under labels of one site collapse to the newest (the tracker's `updated`, else `seen`, the later row on a tie).
 *  Every other row stays. `copies` is how many rows were folded into another. */
export function collapseSites(obs: readonly DriftObs[], sites: DriftInput['sites']): { obs: DriftObs[]; copies: number; labels: string[] } {
  if (!sites) return { obs: [...obs], copies: 0, labels: [] };
  const updated = (o: DriftObs): number => Date.parse(str((o.fields as Record<string, unknown> | null)?.updated)), best = new Map<string, DriftObs>(), labels = new Set<string>();
  const site = (o: DriftObs): string | undefined => (sysName(o.sys) === 'jira' && o.sys !== 'jira' && Object.hasOwn(sites, o.sys.slice(5)) ? sites[o.sys.slice(5)] : undefined);
  for (const o of obs) {
    const st = site(o);
    if (st === undefined) continue;
    const k = `${st}\0${o.type}\0${o.xid}`, p = best.get(k), a = updated(o), b = p ? updated(p) : NaN;
    if (!p) { best.set(k, o); continue; }
    labels.add(o.sys); labels.add(p.sys);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b ? a > b : o.seen >= p.seen) best.set(k, o);
  }
  const out = obs.filter((o) => { const st = site(o); return st === undefined || best.get(`${st}\0${o.type}\0${o.xid}`) === o; });
  return { obs: out, copies: obs.length - out.length, labels: [...labels].sort() };
}
/** One finding. `key` is the plan node (a ticket key) or, for an xref finding that names no ticket, `<sys>:<xid>`. `plan` is the plan side
 * (plangraph text), `ext` the observed side (untrusted tracker text: the printer fences it). */
export interface Finding { code: DriftCode; key: string; sys: string; xid: string; plan?: string; ext?: string; /** DRIFT_LINK: the plan key of the blocker, so one finding stands for one missing edge */ needs?: string }

const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const parse = (x: unknown): unknown => { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return null; } };
const fieldsOf = (o: DriftObs): Record<string, unknown> => { const f = parse(o.fields); return isObj(f) ? f : {}; };
const linksOf = (o: DriftObs): Array<{ rel: string; sys: string; xid: string }> => {
  const l = parse(o.links);
  return Array.isArray(l) ? l.filter((x): x is { rel: string; sys: string; xid: string } => isObj(x) && typeof x.rel === 'string' && typeof x.xid === 'string') : [];
};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const lc = (v: unknown): string => str(v).toLowerCase();
/** Whole days from `a` to `b` (YYYY-MM-DD each); NaN when either is not a date. */
function daysBetween(a: string, b: string): number { return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000); }
const sysName = (s: string): string => (s.includes(':') ? s.slice(0, s.indexOf(':')) : s);
/** Providers whose observation id is the plan ticket key itself (`jira:<alias>` and `sp`). */
const DIRECT = new Set(['jira', 'sp']);

/** The plan tickets an observation reaches: by key (`jira`, `sp`) or by a ticket xref. A plan's `**Ticket:**` line and `record link plan --track`
 * write the bare `jira` system; a fetched observation is `jira:<alias>`, so a bare xref also matches the observations of every alias. */
function matcher(inp: DriftInput): (sys: string, xid: string) => string[] {
  const tickets = new Set(inp.tickets.map((t) => t.key));
  const byRef = new Map<string, string[]>(); // `sys\0xid` -> plan ticket keys that carry that xref
  for (const x of inp.xrefs) if (x.type === 'ticket') { const k = `${x.sys}\0${x.xid}`, l = byRef.get(k); if (l) l.push(x.id); else byRef.set(k, [x.id]); }
  return (sys, xid) => {
    const out = new Set([...(byRef.get(`${sys}\0${xid}`) ?? []), ...(sysName(sys) === 'jira' && sys !== 'jira' ? byRef.get(`jira\0${xid}`) ?? [] : [])]);
    if (DIRECT.has(sysName(sys)) && tickets.has(xid)) out.add(xid);
    return [...out].filter((k) => tickets.has(k)).sort();
  };
}

/** What a fetch holds against the plan, per fetched Jira system (`jira:<alias>`), from the rows `drift` reads. Counts only: a fetched issue with no
 * plan ticket is not drift, and nothing here says a pairing is right. `byStatus` keys are tracker text (untrusted: the printer fences them). */
export interface Coverage {
  sys: string; fetched: number; byStatus: Record<string, number>; linked: number; fetchedOnly: number;
  /** TRACKER_ONLY: the first five (sorted) tracker keys of the fetched issues with no plan task. A summary, never a finding: it does not move the exit code. Untrusted: the printer fences it. */
  fetchedOnlyKeys: string[];
  /** plan tickets whose Jira xref names an issue this system's cache does not hold */ linkedNotFetched: number;
  /** plan tasks (`sp:<plan>/<n>`) with no Jira xref at all */ tasksWithoutKey: number;
}
export function coverage(inp: DriftInput): Coverage[] {
  const match = matcher(inp), have = new Set(inp.tickets.map((t) => t.key));
  const jiraXrefs = inp.xrefs.filter((x) => x.type === 'ticket' && sysName(x.sys) === 'jira' && have.has(x.id)), keyed = new Set(jiraXrefs.map((x) => x.id));
  const tasksWithoutKey = inp.tickets.filter((t) => t.key.startsWith('sp:') && t.key.includes('/') && !keyed.has(t.key)).length;
  const systems = [...new Set(inp.obs.filter((o) => o.type === 'ticket' && sysName(o.sys) === 'jira' && o.sys !== 'jira').map((o) => o.sys))].sort();
  return systems.map((sys) => {
    const rows = inp.obs.filter((o) => o.sys === sys && o.type === 'ticket'), held = new Set(rows.map((o) => o.xid)), byStatus: Record<string, number> = {};
    let linked = 0;
    const only: string[] = [];
    for (const o of rows) { const st = str(fieldsOf(o).status) || '(none)'; byStatus[st] = (byStatus[st] ?? 0) + 1; if (match(o.sys, o.xid).length) linked++; else only.push(o.xid); }
    const linkedNotFetched = jiraXrefs.filter((x) => (x.sys === sys || x.sys === 'jira') && !held.has(x.xid)).length;
    return { sys, fetched: rows.length, byStatus, linked, fetchedOnly: rows.length - linked, fetchedOnlyKeys: [...new Set(only)].sort().slice(0, 5), linkedNotFetched, tasksWithoutKey };
  });
}

/** Sprint presence in the cache: how many Jira ticket rows are held and how many carry a sprint (id or name). `held > 0 && withSprint === 0` means the fetch never asked for the sprint field, so sprint drift cannot be seen. */
export function sprintObserved(inp: DriftInput): { held: number; withSprint: number } {
  const rows = collapseSites(inp.obs, inp.sites).obs.filter((o) => o.type === 'ticket' && sysName(o.sys) === 'jira' && o.sys !== 'jira');
  return { held: rows.length, withSprint: rows.filter((o) => { const f = fieldsOf(o); return str(f.sprint) !== '' || str(f.sprint_name) !== ''; }).length };
}

export function drift(input: DriftInput): Finding[] {
  const inp = { ...input, obs: collapseSites(input.obs, input.sites).obs }; // one copy of an issue held under two labels of one site
  const tickets = new Map(inp.tickets.map((t) => [t.key, t]));
  const sched = new Map(inp.schedule.map((s) => [s.key, s]));
  const edges = new Set(inp.edges.map((e) => `${e.consumer}\0${e.producer}`));
  const closed = new Set([...inp.closed].map((s) => s.toLowerCase()));
  const obsKeys = new Set(inp.obs.map((o) => `${o.sys}\0${o.xid}`)), obsSys = new Set(inp.obs.map((o) => o.sys));
  const planKeysOf = matcher(inp);
  const epicIssue = new Map<string, string>(); for (const x of inp.xrefs) if (x.type === 'ticket' && sysName(x.sys) === 'jira' && !epicIssue.has(x.id)) epicIssue.set(x.id, x.xid);
  const out: Finding[] = [], seen = new Set<string>(), linkPairs = new Set<string>();
  const push = (f: Finding): void => { const id = `${f.code}\0${f.key}\0${f.sys}\0${f.xid}\0${f.needs ?? ''}`; if (!seen.has(id)) { seen.add(id); out.push(f); } };
  const isDone = (t: DriftTicket): boolean => t.impl_status === 'done' || closed.has(lc(t.jira_status));

  for (const o of inp.obs) {
    const f = fieldsOf(o), keys = planKeysOf(o.sys, o.xid), base = { sys: o.sys, xid: o.xid };
    if (keys.length) {
      const age = daysBetween(o.seen, inp.today);
      if (Number.isFinite(age) && age > inp.staleDays) push({ code: 'XREF_STALE', key: keys[0] as string, ...base, plan: `${age} days old` });
    }
    if (o.type !== 'ticket') continue;
    for (const key of keys) {
      const t = tickets.get(key) as DriftTicket, s = sched.get(key);
      const owner = str(s?.owner), who = str(f.assignee);
      if (owner && who && owner.toLowerCase() !== who.toLowerCase()) {
        if (!inp.identities) push({ code: 'DRIFT_ASSIGNEE', key, ...base, plan: owner, ext: who });
        else {
          const person = resolve(inp.identities, `${o.sys}:${who}`, who);
          if (person === null) push({ code: 'UNMAPPED_ASSIGNEE', key, ...base, plan: owner, ext: who });
          else if (person.toLowerCase() !== owner.toLowerCase()) push({ code: 'DRIFT_ASSIGNEE', key, ...base, plan: owner, ext: who });
        }
      }
      // a tracker sprint id is unrelated to the plan's sprint number: with a sprint name, the number the name ends with (`Sprint 3`, `Team - Sprint 3`) is compared and a name with no number is not;
      // without a name (an older cache) the last id is compared as it always was
      const sp = Number.isSafeInteger(s?.sprint) ? String(s?.sprint) : '', named = str(f.sprint_name).trim();
      const real = named ? String((inp.sprintNo ? inp.sprintNo(f) : sprintNumber(named)) ?? '') : (str(f.sprint).split(',').map((x) => x.trim()).filter(Boolean).at(-1) ?? '');
      if (sp && real && String(Number(real)) !== sp && real !== sp) push({ code: 'DRIFT_SPRINT', key, ...base, plan: `S${sp}`, ext: named || real });
      if (inp.check?.parent && f.parent !== undefined && str(t.epic) !== '' && key.includes('/')) { // the tracker epic of the plan's epic is the parent the issue should have
        const want = epicIssue.get(str(t.epic)), got = str(f.parent);
        if (want !== undefined && got !== want) push({ code: 'DRIFT_PARENT', key, ...base, plan: want, ext: got || 'none' });
      }
      if (inp.check?.title && key.includes('/') && str(t.summary) !== '' && str(f.summary || f.title) !== '' && str(f.summary || f.title) !== str(t.summary)) push({ code: 'DRIFT_TITLE', key, ...base, plan: str(t.summary), ext: str(f.summary || f.title) });
      const status = str(f.status);
      if (status) {
        const trackerDone = closed.has(status.toLowerCase()), planDone = isDone(t);
        if (trackerDone && !planDone) push({ code: 'DRIFT_DONE', key, ...base, plan: 'open', ext: status });
        else if (planDone && !trackerDone) push({ code: 'DRIFT_OPEN', key, ...base, plan: 'done', ext: status });
      }
      for (const l of linksOf(o)) { // a tracker `A blocks B` is the plan edge `B needs A`
        if (!l.rel.endsWith('/blocks')) continue;
        // split parts of one tracker issue share its key: one finding per (blocked tracker key, blocker tracker key), not one per part
        for (const b of planKeysOf(l.sys, l.xid)) {
          if (b === key || edges.has(`${b}\0${key}`)) continue;
          const blocked = tickets.get(b); if (blocked !== undefined && isDone(blocked)) continue; // a finished task is not held by what blocks it in the tracker: an edge would only make a past sprint infeasible
          const pair = `${l.sys}\0${l.xid}\0${o.sys}\0${o.xid}`;
          if (linkPairs.has(pair)) continue;
          linkPairs.add(pair);
          push({ code: 'DRIFT_LINK', key: b, sys: l.sys, xid: l.xid, plan: `${o.xid} blocks it; no needs edge to ${key}`, needs: key });
        }
      }
    }
  }
  // an xref whose target the cache does not hold, in a system the cache does hold something for (no cache for the system: nothing to compare)
  const jiraSys = [...obsSys].filter((s) => sysName(s) === 'jira' && s !== 'jira');
  const held = (x: DriftXref): boolean => obsSys.has(x.sys) || (x.sys === 'jira' && jiraSys.length > 0);
  const found = (x: DriftXref): boolean => obsKeys.has(`${x.sys}\0${x.xid}`) || (x.sys === 'jira' && jiraSys.some((s) => obsKeys.has(`${s}\0${x.xid}`)));
  for (const x of inp.xrefs) if (held(x) && !found(x)) push({ code: 'XREF_ORPHAN', key: x.type === 'ticket' ? x.id : `${x.type}/${x.id}`, sys: x.sys, xid: x.xid });
  const order = new Map(DRIFT_CODES.map((c, i) => [c, i]));
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => (order.get(a.code) as number) - (order.get(b.code) as number) || cmp(a.key, b.key) || cmp(a.sys, b.sys) || cmp(a.xid, b.xid) || cmp(a.needs ?? '', b.needs ?? ''));
}
