// Read-only queries over the index: ticket neighbors chain sprint person blockers findings rules check verify ready card.
// Output and exit codes are those of the old bin/plangraph (frozen by test/golden.test.ts); errors are typed (src/errors.ts).
import fs from 'node:fs';
import { isEpicKey } from '../../lib/sizegate.ts';
import path from 'node:path';
import crypto from 'node:crypto';
import { readDataCapped } from '../../lib/jsonl.ts';
import { openStore, kindFile, SRC_KINDS, GRAPH_KINDS } from '../../lib/planstore.ts';
import { oneLine, fenceInline, ident } from '../../lib/sanitize.ts';
import { SAFE_ATTR_DIR } from '../../lib/store.ts';
import { PlangraphError } from '../errors.ts';
import { INDEX_FILE } from '../db.ts';
import { reach } from '../../lib/graph/views.ts';
import { trackerDoneOpen, trackerDoneText } from './sync.ts';
import { capacityFor } from '../../lib/capacity.ts';
import type { CapacityRow } from '../../lib/graph/files.ts';
import { CUR, MAX_DATA, dbFile, rel, verbose, isPlaced, needBrain, usage, dataError, readJsonInput, modelFromDb, readItems, loadJiraSnap, identityMapOf, precheckTargets, writeState, fenceBlock, fencedList, nextCommand, nextList, dataText } from './shared.ts';
import { historyObsOf } from './history-obs.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import { openConflicts, conflictLines } from './conflicts-io.ts';
import type { IndexHandle } from '../db.ts';
import { resolve as resolveIdentity } from '../../lib/identity.ts';
import type { Model, PlanRecord } from '../../lib/model.ts';
import type { Dense } from './shared.ts';
import { resolveKey } from './resolve-key.ts';
import { flowMarks } from './flow-util.ts';
import { endDateOf, sprintRowsOf } from './sprint-word.ts';
import { groupKeys } from '../../lib/render.ts';
import { currentSprint } from '../../lib/sprint-now.ts';
import { isoDay } from '../../lib/clock.ts';
import { carriedOver } from '../../lib/sprint-now.ts';
import { newestObs, obsFor } from './tracker-obs.ts';
import { pointsOf } from '../../lib/status-derive.ts';
/** Columns of the index rows read below, as each SELECT names them (unchecked rows: printed through w() and oneLine()). */
interface Place { owner: unknown; sprint: unknown }
interface PlaceRow { key: string; owner: string; sprint: number }
interface EdgeRow { consumer: string; producer: string; kind: string }
type RulesValues = { repo?: boolean; max?: string; topic?: string; all?: boolean };
type ReadyValues = { jira?: string; person?: string; sprint?: number };

export const placeOf = (d: IndexHandle, key: unknown) => d.get(`SELECT owner,sprint FROM schedule WHERE ${CUR} AND key=?`, key) as Place | undefined; // one row or none

// The `needs` relation as rows (src, dst, kind): the g_links view.
const needsRows = (): string => "SELECT src, dst, kind FROM g_links WHERE rel='needs'";
// The tickets one step from a node over a relation, by reach.
const held = (d: IndexHandle, start: { id: string; type: 'person' | 'sprint' }, rel: 'assigned_to' | 'scheduled_in'): string | null => JSON.stringify(reach(d, start, [rel], 1, true).map((r) => r.id));
const IN_KEYS = '(? IS NULL OR s.key IN (SELECT value FROM json_each(?)))';

// Short data fields (status, verdict, owner, kind) are printed as one sanitized capped line each; free text (summary, finding text,
// evidence resolution) only inside one <untrusted> fence, one record per line, with the number of records bounded.
const w = (x: unknown, n = 40) => ident(x, n);
/** The plan ticket that tracks a tracker key (`**Ticket:** ABC-12`, a tracked_by xref) when `key` is not itself a ticket of the plan, else null.
 * `ticket` (and every section of the composed `ticket` answer, src/commands/surface.ts) reads that plan ticket. */
export function trackedBy(ctx: Ctx, key: string): string | null {
  const d = ctx.db();
  if (d.get('SELECT 1 FROM ticket WHERE key=?', key)) return null;
  const x = d.get("SELECT x.id FROM xref x JOIN ticket t ON t.key = x.id WHERE x.type='ticket' AND x.xid=? ORDER BY x.id LIMIT 1", key) as { id: unknown } | undefined; // one row or none
  return x === undefined ? null : String(x.id);
}
/** The fetched Jira systems (`jira:<alias>`) whose cache holds an issue with this key: a key the plan does not know can still be one the fetch saw. */
export function fetchedIn(ctx: Ctx, key: string): string[] {
  const d = ctx.db(), seen = (d.all("SELECT DISTINCT sys FROM obs WHERE xid=? AND \"type\"='ticket' AND sys LIKE 'jira:%' ORDER BY sys", key) as Array<{ sys: unknown }>).map((r) => String(r.sys)); // rows of one column
  const h = historyObsOf(ctx, key); // the history tier holds the key too, when `ingest source jira` read it
  return h && h.sys.startsWith('jira:') && !seen.includes(h.sys) ? [...seen, h.sys].sort() : seen;
}
/** What the tracker cache holds about a key no plan task tracks: `To Do | Alex Rivera | Acme Sprint 5 | title`, each part untrusted tracker text
 * made one inert line; '' when the key was not fetched. */
export function trackerFacts(ctx: Ctx, key: string): string {
  const d = ctx.db();
  const row = (d.get("SELECT fields FROM obs WHERE xid=? AND \"type\"='ticket' AND sys LIKE 'jira:%' ORDER BY sys LIMIT 1", key) ?? historyObsOf(ctx, key)) as { fields?: unknown } | undefined;
  let f: unknown = row?.fields; if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = null; } }
  if (typeof f !== 'object' || f === null) return '';
  const g = (k: string): string => { const v = (f as Record<string, unknown>)[k]; return typeof v === 'string' ? ident(v, 100) : ''; };
  return [g('status'), g('assignee'), g('sprint_name'), g('summary')].filter((x) => x !== '').join(' | ');
}
/** The answer for a key the plan does not hold: names the fetch when it holds that key, so "not in the plan" is not read as "unknown to the tracker". */
function notInPlan(key: string, fetched: readonly string[], facts = ''): string {
  return fetched.length === 0 ? 'not in the plan' : `not in the plan; ${w(key, 60)} is fetched (${fetched.map((s) => w(s, 60)).join(', ')}) but not linked to a plan task (a \`**Ticket:** ${w(key, 60)}\` line in the plan, or plangraph record link plan sp:SLUG/N --track ${w(key, 60)})${facts === '' ? '' : `; tracker: ${facts}`}`;
}
/** `tracker ABC-1 To Do, Person One (pone)` for a plan task that tracks a Jira key the fetch holds: status, assignee and, when the identity map names one, the plan person. */
function trackerOf(ctx: Ctx, d: IndexHandle, key: string): string | null {
  const x = d.get("SELECT xid FROM xref WHERE type='ticket' AND id=? AND (sys='jira' OR sys LIKE 'jira:%') ORDER BY xid LIMIT 1", key) as { xid: unknown } | undefined;
  if (x === undefined) return null;
  const xid = String(x.xid), o = (d.get("SELECT sys, fields FROM obs WHERE xid=? AND \"type\"='ticket' AND sys LIKE 'jira:%' ORDER BY sys LIMIT 1", xid) ?? historyObsOf(ctx, xid)) as { sys: unknown; fields: unknown } | undefined;
  if (o === undefined) return `tracker ${oneLine(xid, 40)} (not fetched)`;
  let f: unknown = o.fields; if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = null; } }
  const fx = f && typeof f === 'object' ? f as { status?: unknown; assignee?: unknown; sprint_name?: unknown; sprint_state?: unknown } : {};
  const status = typeof fx.status === 'string' && fx.status ? oneLine(fx.status, 40) : '', who = typeof fx.assignee === 'string' && fx.assignee.trim() ? fx.assignee.trim() : '';
  let person: string | null = null; // a malformed identity map must not break a ticket query: no person is shown
  try { person = who ? resolveIdentity(identityMapOf(ctx), `${String(o.sys)}:${who}`, who) : null; } catch { person = null; }
  const sp = typeof fx.sprint_name === 'string' && fx.sprint_name ? `, ${oneLine(fx.sprint_name, 60)}${typeof fx.sprint_state === 'string' && fx.sprint_state ? ` (${oneLine(fx.sprint_state, 20)})` : ''}` : '';
  return `tracker ${oneLine(xid, 40)}${status ? ` ${status}` : ''}${who ? `, ${oneLine(who, 60)}${person ? ` (${oneLine(person, 60)})` : ''}` : ', unassigned'}${sp}`;
}
/** The plan ticket a handler works on: a tracker key resolves through resolveKey and is named once (`PRJ-1 is tracked by sp:p/3`); any other key is returned as it came. */
function planKey(ctx: Ctx, raw: string): string {
  const r = resolveKey(ctx, raw);
  if (r.via !== 'tracker' || r.key === null) return raw;
  ctx.io.out(`${w(raw, 60)} is tracked by ${w(r.key, 120)}`);
  return r.key;
}
function ticket(ctx: Ctx, args: Args): number {
  const d = ctx.db(), out = ctx.io.out, v = verbose(args);
  const key = planKey(ctx, String(args.positionals[0])); // called on its own (not through the composed answer): name the tracked key here
  const t = d.get('SELECT * FROM ticket WHERE key=?', key) as Record<string, unknown> | undefined; // one row or none
  if (!t) { out(notInPlan(String(key), fetchedIn(ctx, String(key)), trackerFacts(ctx, String(key)))); return 1; } // a negative answer, as graph and try give for a key the plan does not hold
  const s = placeOf(d, key);
  // Fragments with no value are omitted (an unplaced or freshly ingested sp: task has no points, Jira status, verdict or placement).
  const parts = [w(t.key, 120)], data: string[] = [];
  if (t.sp != null && !(t.sp === 0 && /^sp:[^/]+$/.test(String(t.key)))) parts.push(`${w(t.sp, 20)} SP`); // a plan epic (sp:SLUG) groups tasks and carries no size: "0 SP" would read as a sized, empty ticket
  if (t.jira_status) data.push(`Jira ${oneLine(t.jira_status, 40)}`);
  if (t.verdict) data.push(`verdict ${oneLine(t.verdict, 40)}${t.verdict_source ? ` (${oneLine(t.verdict_source, 40)})` : ''}`);
  if (t.impl_status) data.push(`impl ${oneLine(t.impl_status, 40)}`);
  if (isPlaced(s)) data.push(`plan S${s.sprint} ${oneLine(s.owner, 60)}`);
  const fm = flowMarks(ctx, [key]).get(key); // the index cannot answer a flow question: the events can
  if (fm) data.push(fm.state === 'done' ? 'done (flow)' : `${fm.state === 'claimed' ? 'claimed' : fm.state} by ${oneLine(fm.by, 40)}`);
  const tr = trackerOf(ctx, d, String(key)); // the tracker's own view of this task: key, status, assignee and the person the assignee is mapped to
  if (tr) data.push(tr);
  const me = { id: String(key), type: 'ticket' as const };
  const needs = d.all(`SELECT e.dst producer,e.kind,s.sprint,s.owner FROM (${needsRows()}) e LEFT JOIN schedule s ON s.key=e.dst AND s.${CUR} WHERE e.src=? ORDER BY s.sprint, e.dst`, key) as Array<{ producer: unknown; kind: unknown; sprint: unknown; owner: unknown }>; // the columns this SELECT names
  const neededBy = reach(d, me, ['needs'], 1, true).length; // the consumers one step back, each once; COUNT(*) returns one row
  const fs_ = d.all('SELECT kind,text FROM finding WHERE key=?', key) as Array<{ kind: unknown; text: unknown }>; // the columns this SELECT names
  // The data fields (statuses, verdict and its source, owner) are text from the plan: one inline <untrusted> fence around the group.
  if (data.length) parts.push(fenceInline(data.join(' | '), 400));
  if (!v) {
    // Default: ONE line. The summary is free text: one sanitized line (fenceInline: no newline, no angle brackets, so no forged line or tag),
    // capped at 60 characters, last, inside one inline <untrusted> fence; -v shows it inside the fence with the findings and evidence.
    parts.push(`needs ${needs.length}`, `needed by ${neededBy}`);
    if (fs_.length) parts.push(`${fs_.length} finding${fs_.length === 1 ? '' : 's'}`);
    if (t.summary) parts.push(fenceInline(t.summary, 60));
    out(parts.join(' | '));
    return 0;
  }
  out(parts.join(' | '));
  out(`needs: ${needs.map((n) => `${w(n.producer, 120)}${isPlaced(n) ? ` S${n.sprint}/${fenceInline(n.owner.split(' ')[0] as string, 40)}` : ''} [${w(n.kind)}]`).join(', ') || 'nothing'}`);
  out(`needed by: ${neededBy} tickets`);
  const max = 100, ev = d.all('SELECT source,verdict,resolution FROM evidence WHERE key=?', key) as Array<{ source: unknown; verdict: unknown; resolution: unknown }>; // the columns this SELECT names
  const lines = [
    ...(t.summary ? [`summary: ${oneLine(t.summary, 100)}`] : []),
    ...fs_.slice(0, max).map((f) => `finding [${w(f.kind)}]: ${oneLine(f.text, 1000)}`),
    ...ev.slice(0, max).map((e) => `evidence [${w(e.source)}] ${w(e.verdict)}: ${oneLine(e.resolution || '', 400)}`),
  ];
  if (lines.length) ctx.io.outBlock(fenceBlock(`ticket:${key}`, lines));
  const more = Math.max(0, fs_.length - max) + Math.max(0, ev.length - max);
  if (more) out(`... ${more} more findings or evidence rows`);
  return 0;
}

const MAX_DEPTH = 50;
function neighbors(ctx: Ctx, args: Args): number {
  const d = ctx.db(), [asked, rawDepth = '1'] = args.positionals as [string, string?];
  // The depth bounds a recursive query: an ASCII whole number from 0 to 50, never NaN or a huge value.
  if (!/^\d{1,3}$/.test(rawDepth) || Number(rawDepth) > MAX_DEPTH) throw usage('depth must be a whole number from 0 to 50');
  const depth = Number(rawDepth), key = planKey(ctx, asked);
  const rows = d.all(needsRows()) as Array<{ src: string; dst: string }>, fwd = new Map<string, string[]>(), back = new Map<string, string[]>(); // the columns this SELECT names
  for (const r of rows) { for (const [m, a, b] of [[fwd, r.src, r.dst], [back, r.dst, r.src]] as const) { const l = m.get(a); if (l) l.push(b); else m.set(a, [b]); } }
  const walk = (adj: Map<string, string[]>) => { // breadth first: each key once, at its least depth, the key itself left out
    const seen = new Set([key as string]), out: string[] = []; let frontier = [key as string];
    for (let i = 0; i < depth && frontier.length; i++) { const next: string[] = []; for (const k of frontier) for (const n of adj.get(k) ?? []) if (!seen.has(n)) { seen.add(n); out.push(n); next.push(n); } frontier = next; }
    return out.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).map((k) => ({ k }));
  };
  const fmt = (r: { k: string }) => { const s = placeOf(d, r.k); return `${w(r.k, 120)}${s ? ` S${w(s.sprint, 20)}/${fenceInline(String(s.owner).split(' ')[0] as string, 40)}` : ''}`; };
  const down = walk(fwd), up = walk(back);
  const lim = verbose(args) ? Infinity : 25, lst = (a: Array<{ k: string }>) => a.slice(0, lim).map(fmt).join(', ') + (a.length > lim ? ` +${a.length - lim} more` : '');
  ctx.io.out(`${w(key, 120)} needs (${down.length}): ${lst(down)}`);
  ctx.io.out(`${w(key, 120)} is needed by (${up.length}): ${lst(up)}`);
  return 0;
}

// Longest dependency chain behind a ticket: memoized DP over the producers in O(tickets + links), no path enumeration.
// "hops" is the longest path; "handoffs" is the longest path counting only links where the owner changes (each costs a sprint).
function chain(ctx: Ctx, args: Args): number {
  const d = ctx.db(), out = ctx.io.out, key = planKey(ctx, args.positionals[0] as string), skip = new Set<unknown>(ctx.config().ignore_link_kinds || []); // like check; chain's positionals is [1, 1]: parse() refused any other count
  const prods = new Map<string, string[]>();
  for (const e of d.all(`SELECT src consumer,dst producer,kind FROM (${needsRows()})`) as EdgeRow[]) { if (skip.has(e.kind)) continue; if (!prods.has(e.consumer)) prods.set(e.consumer, []); (prods.get(e.consumer) as string[]).push(e.producer); } // set just before
  for (const a of prods.values()) a.sort(); // stable tie-break: the smallest key wins
  const own = new Map((d.all(`SELECT key,owner FROM schedule WHERE ${CUR}`) as Array<{ key: string; owner: unknown }>).map((r) => [r.key, r.owner])); // the columns this SELECT names
  const hops = new Map() as Dense<string, number>, via = new Map() as Dense<string, string | null>, cnt = new Map() as Dense<string, number>, hand = new Map() as Dense<string, number>, state = new Map<string, number>(); // read only after a key is done
  const stack = ([[key, 0]] as Array<[string, number]>); state.set(key, 1); // a literal list of these tuples
  while (stack.length) {
    const top = stack[stack.length - 1] as [string, number], v = top[0], ps = prods.get(v) || []; // the loop runs only while stack is not empty
    if (top[1] < ps.length) {
      const p = ps[top[1]++] as string, st = state.get(p); // top[1] < ps.length was checked just above
      if (st === 1) throw dataError(`dependency cycle: ${oneLine(p, 120)} is needed by ${oneLine(v, 120)} and also needs it`, 'run `plangraph check`');
      if (!st) { state.set(p, 1); stack.push([p, 0]); }
      continue;
    }
    let h = 0, bp = null, c = 1, w = 0;
    for (const p of ps) {
      const hp = hops.get(p) + 1;
      if (hp > h) { h = hp; bp = p; c = cnt.get(p); } else if (hp === h) c += cnt.get(p);
      const wp = hand.get(p) + (own.get(p) && own.get(v) && own.get(p) !== own.get(v) ? 1 : 0);
      if (wp > w) w = wp;
    }
    hops.set(v, h); via.set(v, bp); cnt.set(v, c); hand.set(v, w); state.set(v, 2); stack.pop();
  }
  const list: string[] = []; for (let v: string | null = key; v; v = via.get(v)) list.push(v);
  out(`longest chain behind ${w(key, 120)}: ${hops.get(key)} hops, ${hand.get(key)} handoffs, ${cnt.get(key)} critical path${cnt.get(key) === 1 ? '' : 's'}`);
  const rev = list.reverse(), show = rev.length > 12 ? [...rev.slice(0, 5), null, ...rev.slice(-5)] : rev;
  for (const k of show) {
    if (k === null) { out(`  ... ${rev.length - 10} more`); continue; }
    const s = placeOf(d, k); out(`  ${w(k, 120)} ${s ? `S${w(s.sprint, 20)} ${fenceInline(String(s.owner).split(' ')[0] as string, 40)}` : ''}`);
  }
  return 0;
}

function sprint(ctx: Ctx, args: Args): number {
  if (!/^-?\d{1,7}$/.test(String(args.positionals[0]))) throw usage(`sprint needs a whole number, got "${oneLine(String(args.positionals[0])).slice(0, 40)}"`);
  const d = ctx.db(), cfg = ctx.config(), n = Number(args.positionals[0]), rows_ = (d.all('SELECT person, sprint, sp FROM capacity')) as CapacityRow[], capAt = (o: string): number => capacityFor(o, n, rows_, cfg); // a capacity row lowers the cap of its person in its sprint
  const keys = held(d, { id: `S${n}`, type: 'sprint' }, 'scheduled_in'); // the tickets placed in the sprint now
  const rows = d.all(`SELECT s.owner, SUM(t.sp) sp, COUNT(*) n, SUM(t.sp IS NULL) unsized FROM schedule s JOIN ticket t ON t.key=s.key WHERE s.${CUR} AND s.sprint=? AND ${IN_KEYS} GROUP BY s.owner ORDER BY s.owner`, Number.isFinite(n) ? n : null, keys, keys) as Array<{ owner: string; sp: number | null; n: number; unsized: number }>; // the columns this SELECT names (SUM is NULL when every sp is; COUNT never is)
  // a sprint of unsized tickets has no estimate: never print the null as a number
  const load = (r: { sp: number | null; unsized: number }): string => (r.sp === null ? `no estimate (${r.unsized} tickets unsized)` : `${r.sp} SP${r.unsized ? ` (${r.unsized} tickets unsized)` : ''}`);
  for (const r of rows) {
    ctx.io.out(`${w(r.owner, 60)}: ${load(r)} / cap ${capAt(r.owner)} (${r.n} tickets)`);
    if (!verbose(args)) continue;
    // -v: the tickets themselves, with the tracker key that tracks each (lowest key when two do) and its title (untrusted text, one inert line)
    const mine = d.all(`SELECT s.key, t.summary, (SELECT MIN(x.xid) FROM xref x WHERE x.id=s.key AND x.sys LIKE 'jira%') tk FROM schedule s JOIN ticket t ON t.key=s.key WHERE s.${CUR} AND s.sprint=? AND s.owner=? ORDER BY s.key`, n, r.owner) as Array<{ key: string; summary: unknown; tk: string | null }>;
    for (const t of mine) ctx.io.out(`  ${w(t.key, 120)}${t.tk ? ` ${w(t.tk, 60)}` : ''}${typeof t.summary === 'string' && t.summary !== t.key ? ` ${ident(t.summary, 100)}` : ''}`);
  }
  const over = rows.filter((r) => (r.sp as number) > capAt(r.owner)); // unchecked: a NULL sum compares as 0, as before
  let none = null;
  if (!rows.length) { // say so, with the sprints the plan does cover, instead of printing nothing
    const rg = d.get(`SELECT MIN(sprint) lo, MAX(sprint) hi FROM schedule WHERE ${CUR}`) as { lo: number | null; hi: number | null } | undefined; // the columns this SELECT names
    none = rg && rg.lo != null ? { first: rg.lo, last: rg.hi } : null;
    ctx.io.out(`sprint ${w(args.positionals[0], 40)}: no tickets${none ? `; plan covers S${none.first}-S${none.last}` : '; the plan has no scheduled tickets'}`);
  }
  ctx.io.data?.({ sprint: Number.isFinite(n) ? n : null, ...(rows.length ? {} : { empty: true, covers: none }), rows: rows.map((r) => ({ owner: w(r.owner, 60), sp: r.sp, cap: capAt(r.owner), tickets: r.n })), over: over.map((r) => w(r.owner, 60)) },
    { next: nextList(over.map((r) => nextCommand(['status', '--person', [r.owner]]))) });
  return rows.length ? 0 : 1; // a sprint with no ticket is a negative answer, as `status --person` gives
}

function person(ctx: Ctx, args: Args): number {
  const d = ctx.db(), keys = held(d, { id: String(args.positionals[0]), type: 'person' }, 'assigned_to'); // the tickets the person holds now
  const rows = d.all(`SELECT s.sprint, SUM(t.sp) sp, COUNT(*) n, SUM(t.sp IS NULL) unsized FROM schedule s JOIN ticket t ON t.key=s.key WHERE s.${CUR} AND s.owner=? AND ${IN_KEYS} GROUP BY s.sprint ORDER BY s.sprint`, args.positionals[0], keys, keys) as Array<{ sprint: number; sp: number | null; n: number; unsized: number }>; // the columns this SELECT names (SUM is NULL when every sp is)
  if (!rows.length && !d.get('SELECT 1 x FROM schedule WHERE owner=? LIMIT 1', args.positionals[0])) { ctx.io.out(`no such person: ${w(args.positionals[0], 60)}`); return 1; } // a name the plan never placed work with is not a person with no load
  const unsized = rows.reduce((a, r) => a + r.unsized, 0), tickets = rows.reduce((a, r) => a + r.n, 0), sum = rows.reduce((a, r) => a + (r.sp ?? 0), 0);
  ctx.io.out(unsized === tickets && unsized > 0 ? `total: no estimate (${unsized} tickets unsized) in ${rows.length} sprints` : `total ${sum} SP in ${rows.length} sprints${unsized ? ` (${unsized} tickets unsized)` : ''}`);
  for (const r of rows) ctx.io.out(`S${r.sprint}: ${r.sp === null ? `no estimate (${r.unsized} tickets unsized)` : `${r.sp} SP${r.unsized ? ` (${r.unsized} tickets unsized)` : ''}`} (${r.n})`);
  return 0;
}

// `status --blockers [--person P] [--sprint N|all] [--limit N]`: the tickets that cannot start now, each with why (the rules `ticket KEY` readiness uses, lib/ready.ts): a verdict that
// is not READY, an open finding or item, a producer not done. Done tickets and plan epics (a ticket other tickets name as their epic) are left out. Narrowed by owner and sprint; with neither and
// a current sprint (lib/sprint-now.ts) the scope is that sprint. At most --limit rows (default 200, most 5000) are shown, then a `more:` line.
const BLOCKERS_CAP = 200;
async function blockers(ctx: Ctx, args: Args<{ person?: string; sprint?: number | string; limit?: number }>): Promise<number> {
  const R = await import('../../lib/ready.ts'), { modelSource } = await import('../../lib/graph/blockers.ts'), v = args.values;
  if (v.limit !== undefined && (v.limit < 1 || v.limit > 5000)) throw usage('--limit must be a whole number from 1 to 5000');
  const model = modelFromDb(ctx), { items } = await readItems(ctx), closed = R.closedStatuses(model.config), findingsOf = new Map<string, PlanRecord[]>();
  let owner: string | undefined, sprintN: number | undefined, byDefault = false;
  if (v.person !== undefined) {
    const o = (await import('../../lib/whatif.ts')).resolvePerson(model, v.person);
    if (o === null) throw new PlangraphError('USAGE', '--person matches no single person in the plan (exact, case-insensitive or a unique first name)');
    owner = o;
  }
  if (typeof v.sprint === 'number') sprintN = v.sprint;
  else if (v.sprint === undefined && v.person === undefined) { const c = currentSprint(sprintRowsOf(ctx), isoDay(ctx.now()), ctx.config()); if (c) { sprintN = c.n; byDefault = true; } } // `--sprint all` is the whole plan
  const inScope = (k: string): boolean => { const p = model.sched.get(k); return (owner === undefined || p?.owner === owner) && (sprintN === undefined || p?.sprint === sprintN); };
  for (const f of model.findings || []) { if (!findingsOf.has(f.key as string)) findingsOf.set(f.key as string, []); (findingsOf.get(f.key as string) as PlanRecord[]).push(f); } // findings rows are validated: key is a string; set just before
  const source = modelSource(model, { items, findingsOf }), epics = new Set<string>();
  for (const t of model.tickets.values()) if (t.epic) epics.add(String(t.epic));
  const rows: Array<{ key: string; head: string[]; waits: string[]; reasons: Array<Record<string, unknown>> }> = [];
  for (const key of [...model.tickets.keys()].sort()) {
    if (epics.has(key) || !inScope(key)) continue;
    const r = R.readiness(model, key, { items, closed, findingsOf, source });
    if (r.done || r.ready) continue;
    const waits = r.reasons.filter((x) => x.code === 'WAITS') as Array<Extract<typeof r.reasons[number], { code: 'WAITS' }>>, head: string[] = [], reasons: Array<Record<string, unknown>> = [];
    for (const x of r.reasons) {
      if (x.code === 'VERDICT') { head.push(`verdict ${w(x.verdict)}`); reasons.push({ code: 'VERDICT', detail: w(x.verdict) }); }
      else if (x.code === 'OPEN_ITEM') { head.push(`open item [${w(x.kind)}]`); reasons.push({ code: 'OPEN_ITEM', kind: w(x.kind) }); }
    }
    for (const x of waits) reasons.push({ code: 'WAITS', key: w(x.key, 120) });
    rows.push({ key, head: [...new Set(head)], waits: waits.map((x) => x.key), reasons });
  }
  // text: a producer under the group's own prefix is shortened to its suffix, every other key is printed in full (through w: a key that must be fenced is)
  const whyOf = (r: (typeof rows)[number], prefix: string | null): string => {
    const wk = (k: string): string => (prefix !== null && k.startsWith(`${prefix}/`) && w(k, 120) === k ? k.slice(prefix.length) : w(k, 120));
    return [...r.head, ...(r.waits.length ? [`waits for ${r.waits.slice(0, 3).map(wk).join(', ')}${r.waits.length > 3 ? ` +${r.waits.length - 3} more` : ''}`] : [])].join('; ');
  };
  const cap = v.limit ?? BLOCKERS_CAP, shown = rows.slice(0, cap), more = rows.length - shown.length, by = new Map(shown.map((r) => [r.key, r])), out = ctx.io.out;
  const scope = [owner !== undefined ? w(owner, 60) : '', sprintN !== undefined ? `sprint ${sprintN}` : ''].filter(Boolean).join(', ');
  out(`${rows.length} ticket${rows.length === 1 ? '' : 's'} cannot start now${scope ? ` (${scope}${byDefault ? '; --sprint all for the whole plan' : ''})` : ''}`);
  for (const g of groupKeys(shown.map((r) => r.key), (k) => w(k, 120) === k)) {
    if (g.prefix === null) { const r = by.get(g.keys[0] as string) as (typeof rows)[number]; out(`${w(r.key, 120)}: ${whyOf(r, null)}`); continue; }
    out(g.prefix);
    for (const k of g.keys) out(`  ${k.slice(g.prefix.length)}: ${whyOf(by.get(k) as (typeof rows)[number], g.prefix)}`);
  }
  if (more > 0) out(`more: ${more} (use --limit, --sprint or --person)`);
  ctx.io.data?.({ view: 'blockers', count: rows.length, ...(sprintN !== undefined ? { sprint: sprintN } : {}), ...(owner !== undefined ? { person: w(owner, 60) } : {}), tickets: shown.map((r) => ({ key: w(r.key, 120), reasons: r.reasons.slice(0, 3), ...(r.reasons.length > 3 ? { reasons_more: r.reasons.length - 3 } : {}) })), more, truncated: more > 0 }, { next: nextList(rows.length ? [nextCommand(['ticket', [rows[0]?.key]])] : []) });
  return 0;
}

function findings(ctx: Ctx, args: Args): number {
  const d = ctx.db(), [kind] = args.positionals, cf = openConflicts(ctx); // conflict findings stored as nodes (ingest errata)
  if (!kind) { for (const r of d.all('SELECT kind, COUNT(*) c FROM finding GROUP BY kind') as Array<{ kind: unknown; c: number }>) ctx.io.out(`${w(r.kind, 48)}: ${r.c}`); if (cf.length) ctx.io.out(`conflict (stored findings, see plangraph open-items): ${cf.length}`); return 0; } // the columns this SELECT names
  const v = verbose(args), rows = d.all('SELECT key,text FROM finding WHERE kind=? ORDER BY key', kind) as Array<{ key: unknown; text: unknown }>; // the columns this SELECT names
  if (kind === 'conflict' && cf.length) ctx.io.outBlock(fencedList('findings:conflict', conflictLines(cf, 200), v ? 200 : 30, (l) => l, `conflict findings${v ? '' : ' (-v for up to 200)'}`));
  if (!rows.length) { if (kind === 'conflict' && cf.length) return 0; ctx.io.out(`no findings of kind ${w(kind, 48)}`); return 1; }
  ctx.io.outBlock(fencedList(`findings:${kind}`, rows, v ? 2000 : 30, (r) => `${w(r.key, 120)}: ${oneLine(r.text, v ? 2000 : 100)}`, `findings${v ? '' : ' (-v for up to 2000)'}`));
  return 0;
}

// ---- plan hygiene (`check --hygiene`): read-only queries over the index; nothing is moved, sized or defaulted here ----
export interface Hygiene { unsized: string[]; closedSprintOpen: Array<{ key: string; sprint: number }>; capacityMissing: Array<{ owner: string; tickets: number }> }
/** UNSIZED: a task (not an epic) with no size and no tracker points. CLOSED_SPRINT_OPEN: an open task placed in a closed sprint. CAPACITY_MISSING: an owner with a plan load and no
 * cap of their own and no `default` cap in config.json (the built-in fallback is never used silently). An epic is a plan epic (`sp:<plan>`, no slash) or an id in the epic file. */
export function hygiene(ctx: Ctx): Hygiene {
  const d = ctx.db(), model = modelFromDb(ctx), epics = new Set((d.all('SELECT id FROM epic') as Array<{ id: unknown }>).map((r) => String(r.id)));
  const isEpic = (k: string): boolean => (k.startsWith('sp:') && !k.includes('/')) || epics.has(k);
  const open = [...model.tickets.values()].filter((t) => !isEpic(t.key) && !(typeof t.sp === 'number' && Number.isFinite(t.sp)));
  let unsized = open.map((t) => t.key);
  if (unsized.length) { // the tracker's points count as a size: one cache read, only when something is unsized
    const observed = newestObs(ctx), xrefs = d.all("SELECT \"id\", sys, xid FROM xref WHERE \"type\"='ticket' AND (sys='jira' OR sys LIKE 'jira:%')") as Array<{ id: unknown; sys: unknown; xid: unknown }>;
    const pointed = new Set<string>();
    for (const x of xrefs) { const o = obsFor(observed, String(x.sys), String(x.xid)), p = pointsOf(o?.fields.story_points); if (o && p !== null) pointed.add(String(x.id)); }
    unsized = unsized.filter((k) => !pointed.has(k));
  }
  const closedSprintOpen = carriedOver(model).keys.map((key) => ({ key, sprint: Number(model.sched.get(key)?.sprint) }));
  const caps = (model.config.caps ?? {}) as Record<string, unknown>, hasCap = (k: string): boolean => Object.hasOwn(caps, k) && typeof caps[k] === 'number' && Number.isFinite(caps[k]);
  const load = new Map<string, number>();
  for (const [key, p] of model.sched) { const o = typeof p.owner === 'string' ? p.owner : ''; if (o === '' || isEpic(key)) continue; load.set(o, (load.get(o) ?? 0) + 1); }
  const capacityMissing = hasCap('default') ? [] : [...load].filter(([o]) => !hasCap(o)).map(([owner, tickets]) => ({ owner, tickets })).sort((a, b) => (a.owner < b.owner ? -1 : 1));
  return { unsized: unsized.sort(), closedSprintOpen: closedSprintOpen.sort((a, b) => (a.key < b.key ? -1 : 1)), capacityMissing };
}
export function hygieneView(ctx: Ctx, opts: { verbose?: boolean } = {}): number {
  const h = hygiene(ctx), cap = opts.verbose ? 200 : 20, out = ctx.io.out;
  const emit = (code: string, rows: string[], total = rows.length): void => { for (const l of rows.slice(0, cap)) out(`${code} ${l}`); if (total > cap) out(`${code} +${total - cap} more (-v for up to 200)`); };
  emit('UNSIZED', h.unsized.map((k) => `${w(k, 120)}: no size in the plan and no tracker points; size it or fetch the tracker`));
  emit('CLOSED_SPRINT_OPEN', h.closedSprintOpen.map((r) => `${w(r.key, 120)}: open in closed sprint S${r.sprint}; next: \`plangraph record repair ${w(r.key, 120)} --sprint N\` (\`--dry-run\` previews; nothing is moved for you)`));
  emit('CAPACITY_MISSING', h.capacityMissing.map((r) => `${w(r.owner, 60)}: ${r.tickets} planned ticket${r.tickets === 1 ? '' : 's'} and no cap in config.json caps (no default cap either); set caps.${w(r.owner, 60)} or caps.default`));
  const counts = { unsized: h.unsized.length, closed_sprint_open: h.closedSprintOpen.length, capacity_missing: h.capacityMissing.length }, bad = counts.unsized + counts.closed_sprint_open + counts.capacity_missing;
  if (!bad) out('no hygiene problems');
  ctx.io.data?.({ counts, unsized: h.unsized.slice(0, 200).map((k) => w(k, 120)), closed_sprint_open: h.closedSprintOpen.slice(0, 200).map((r) => ({ key: w(r.key, 120), sprint: r.sprint })), capacity_missing: h.capacityMissing.slice(0, 200).map((r) => ({ owner: w(r.owner, 60), tickets: r.tickets })) }, { next: [] });
  return bad ? 1 : 0;
}

// ---- rules: plangraph learnings (index) or, with --repo, OpenWolf's .wolf/cerebrum.md read through and fenced ----
const TOPIC_USAGE = '--topic needs a word of 1 to 60 characters on one line';
async function rulesRepo(ctx: Ctx, args: Args<RulesValues>): Promise<number> {
  const W = await import('../../lib/integrations/openwolf.ts'), v = verbose(args); let max = v ? 200 : 12;
  if (args.values.max !== undefined) {
    const m = args.values.max;
    if (!/^\d{1,3}$/.test(m) || +m < 1 || +m > (v ? 200 : 30)) throw usage('--max needs a whole number from 1 to 30 (up to 200 with -v)');
    max = +m;
  }
  const topic = args.values.topic;
  // oneLine caps with a marker and collapses line breaks, so a longer or multi-line topic differs from itself after it
  if (topic !== undefined && (typeof topic !== 'string' || !topic || oneLine(topic, W.TOPIC_MAX) !== topic)) throw usage(TOPIC_USAGE);
  const r = W.readWolfFile(ctx.root, 'cerebrum.md');
  if (!r.ok) { ctx.io.out(r.missing ? 'no repo rules: .wolf/cerebrum.md not found' : `warning: ${r.warning}`); return 0; }
  ctx.io.outBlock(W.renderRepoRules(W.parseCerebrum(r.text), { max, entryMax: v ? 1000 : 200, topic, all: Boolean(args.values.all) } as NonNullable<Parameters<typeof W.renderRepoRules>[1]>)); // renderRepoRules destructures topic without a default: undefined reads as absent
  return 0;
}
function rules(ctx: Ctx, args: Args<RulesValues>): Promise<number> | number {
  if (args.values.repo) return rulesRepo(ctx, args);
  if (args.values.topic !== undefined || args.values.all) throw usage('--topic and --all need --repo (a plangraph topic is the positional argument)');
  const d = ctx.db(), [topic] = args.positionals;
  if (!topic) { for (const r of d.all('SELECT topic, COUNT(*) c FROM learning GROUP BY topic ORDER BY topic') as Array<{ topic: unknown; c: number }>) ctx.io.out(`${w(r.topic, 80)}: ${r.c}`); return 0; } // the columns this SELECT names
  // learning text is free text from the repo: one fence, one sanitized line per field, bounded
  const v = verbose(args), rows = d.all('SELECT id,kind,text,why FROM learning WHERE topic=? ORDER BY id', topic) as Array<{ id: unknown; kind: unknown; text: unknown; why: unknown }>; // the columns this SELECT names
  const t = v ? 1000 : 300;
  ctx.io.outBlock(fencedList(`rules:${topic}`, rows, v ? 2000 : 30, (r) => `${w(r.id, 120)} [${w(r.kind, 40)}] ${oneLine(r.text, t)}\n   why: ${oneLine(r.why, t)}`, `rules${v ? '' : ' (-v for up to 2000)'}`));
  return 0;
}

// Frozen history (lib/frozen.ts): a link with a closed producer, or between two frozen tickets, is no violation; a cell is over cap only
// when it holds a free ticket with story points.
// --quiet (the optional pre-commit git hook): nothing is printed when the plan passes; a failure prints everything.
async function check(ctx: Ctx, args: Args<{ quiet?: boolean }>): Promise<number> {
  const lots = verbose(args as Args);
  if (!args.values.quiet) return checkBody(ctx, lots);
  const held: string[] = [];
  const code = await checkBody({ ...ctx, io: { ...ctx.io, out: (l: string) => { held.push(l); }, data: () => {} } } as Ctx, lots);
  if (code !== 0) for (const l of held) ctx.io.out(l);
  return code;
}
// The census invariant: when a census was built, every file is accounted for (CENSUS_UNACCOUNTED fails the check). A file added or removed since the census (CENSUS_STALE) is a note: plangraph's own writes under the graph directory and under .claude are not census input, and a stale census never fails a check. The per-role counts of files nothing names print with -v. No census, no lines: the check never builds one.
async function censusLines(ctx: Ctx, lots: boolean): Promise<{ lines: string[]; fail: boolean; summary?: Record<string, unknown> }> {
  const C = await import('./census-io.ts'), rows = C.readCensus(ctx);
  if (rows === undefined) return { lines: [], fail: false };
  if (rows === null) return { lines: ['CENSUS_UNREADABLE the census cache is damaged or cannot be read: run `plangraph ingest census` to rebuild it'], fail: true, summary: { unreadable: true } };
  const { summarize } = await import('../../lib/ingest/census.ts'), s = summarize(rows), lines: string[] = [];
  const unmentioned = Object.fromEntries(Object.entries(s.byRole).filter(([, c]) => c.unmentioned > 0).map(([r, c]) => [r, c.unmentioned]));
  if (s.unaccounted.length) {
    lines.push(`CENSUS_UNACCOUNTED ${s.unaccounted.length} file(s) have no role or cannot be read (plangraph census lists them)`);
    lines.push(...fenceBlock('census', s.unaccounted.slice(0, 10).map((u) => `${oneLine(u.path, 200)} (${oneLine(u.why, 80)})`)));
  }
  // names only, no reads: a file added or removed after the last census cannot slip through on the saved rows
  let added = 0, removed = 0;
  try {
    const planRel = path.relative(ctx.root, ctx.dir).split(path.sep).join('/'), inPlan = planRel !== '' && !planRel.startsWith('..');
    const own = (p: string): boolean => (inPlan && (p === planRel || p.startsWith(`${planRel}/`))) || p === '.claude' || p.startsWith('.claude/') || p.includes('/.claude/'); // plangraph's own files: never census input
    const stored = new Set(rows.map((r) => r.path).filter((p) => !own(p))), cacheRel = C.cachePaths(ctx).rel;
    const { workspaceRepos } = await import('./workspace-repos.ts'); // the census covers the clones below the folder: so does this comparison
    const names = C.listNames(ctx.root, cacheRel).map((n) => n.path);
    for (const dir of workspaceRepos(ctx.root, ctx.dir).repos) { const rel = path.relative(ctx.root, dir).split(path.sep).join('/'); for (const n of C.listNames(dir, cacheRel)) names.push(`${rel}/${n.path}`); }
    const fresh = new Set(names.filter((p) => !own(p)));
    for (const p of fresh) if (!stored.has(p)) added++;
    for (const p of stored) if (!fresh.has(p)) removed++;
  } catch { /* not a git repository here: nothing to compare with */ }
  if (added || removed) lines.push(`CENSUS_STALE ${added} new and ${removed} removed path(s) since the last census: run \`plangraph ingest census\``);
  if (lots && Object.keys(unmentioned).length) lines.push(`census: files no criterion, task or decision names: ${Object.entries(unmentioned).map(([r, n]) => `${r} ${n}`).join(', ')}`);
  return { lines, fail: s.unaccounted.length > 0, summary: { unaccounted: s.unaccounted.length, added, removed, unmentioned } };
}
// What `check` prints above its verdict, when it would push the verdict past the lines shown without -v (src/cli.ts OUTPUT_LIMIT): errors first, and a count.
const ABOVE_VERDICT = 30;
function fitAbove(lines: string[], lots: boolean): string[] {
  if (lots || lines.length <= ABOVE_VERDICT) return lines;
  const soft = (l: string): number => (/^(warning|info):/.test(l) ? 1 : 0);
  return [...[...lines].sort((a, b) => soft(a) - soft(b)).slice(0, ABOVE_VERDICT - 1), `... ${lines.length - ABOVE_VERDICT + 1} more above the summary (plangraph check -v lists them)`];
}
async function checkBody(ctx: Ctx, lots: boolean): Promise<number> {
  const above: string[] = [], say = (l: string): void => { above.push(l); };
  const release = (): void => { for (const l of fitAbove(above.splice(0), lots)) ctx.io.out(l); };
  using _above = { [Symbol.dispose]: release }; // a check that stops halfway still says what it found
  { // a graph written by a newer plangraph at the same data format: its findings below may come from that, and one line says so
    const { readFormat, newerText } = await import('../../lib/store.ts'), { compareVersions, isVersion, TOOL_VERSION } = await import('../../lib/version.ts');
    try { const f = readFormat(ctx.dir); if (isVersion(f.written_by) && compareVersions(f.written_by, TOOL_VERSION) > 0) say(`warning: ${newerText(f, f.format_version)}; findings below may come from that`); } catch { /* the format guard has already spoken */ }
  }
  // the damaged files first: a file the model cannot load is named here before the load stops the check
  const { storeProblems, renderStoreProblem } = await import('../../lib/store2/check.ts'), sv = storeProblems(ctx.dir); // node and batch files: one line each, file and line
  for (const x of sv) say(oneLine(renderStoreProblem(x), 500));
  const F = await import('../../lib/frozen.ts');
  const d = ctx.db(), cfg = ctx.config(), skip = new Set<unknown>(cfg.ignore_link_kinds || []), model = modelFromDb(ctx), frozen = F.frozenTest(model);
  const sched = new Map((d.all(`SELECT key,owner,sprint FROM schedule WHERE ${CUR}`) as PlaceRow[]).map((r) => [r.key, r])); // the columns this SELECT names
  const sp = new Map((d.all('SELECT key,sp FROM ticket') as Array<{ key: string; sp: number | null }>).map((r) => [r.key, r.sp])); // the columns this SELECT names
  const edges = (d.all('SELECT consumer,producer,kind FROM edge') as EdgeRow[]).filter((e) => !skip.has(e.kind)); // the columns this SELECT names
  const { linkGap } = await import('../../lib/handoff.ts'); // the sprints a consumer needs after its producer: the handoff delay of two owners, or the link's lag
  let viol = 0; const load = new Map<string, number>(), withFree = new Set<string>(), broken: string[] = []; // broken: one line per strict-rule violation, for -v and --json
  for (const [k, s] of sched) { const id = `${s.owner}|${s.sprint}`; load.set(id, (load.get(id) || 0) + (sp.get(k) || 0)); if ((sp.get(k) || 0) > 0 && model.tickets.has(k) && !frozen(k)) withFree.add(id); }
  for (const e of edges) { const c = sched.get(e.consumer), p = sched.get(e.producer); if (!c || !p || !F.linkBinds(model, frozen, e.consumer, e.producer)) continue; const gp = linkGap(cfg, model.lags, e.consumer, e.producer, p.owner !== c.owner); if (p.sprint + gp > c.sprint) { viol++; broken.push(`STRICT_RULE ${w(e.consumer, 80)} (${w(c.owner, 60)} S${c.sprint}) needs ${w(e.producer, 80)} (${w(p.owner, 60)} S${p.sprint})${model.lags?.has(`${e.consumer}\u0000${e.producer}`) ? ` [lag ${model.lags.get(`${e.consumer}\u0000${e.producer}`)}]` : ''} (${p.owner === c.owner ? 'same owner: the producer is in a later sprint' : (gp === 0 ? 'other owner: the producer is in a later sprint' : gp === 1 ? 'other owner: the producer is not in an earlier sprint' : `other owner: the producer is not ${gp} sprints ahead`)})`); } }
  // a due date: the open task is planned no later than the sprint that holds the day
  const late: string[] = [], { dueSprint } = await import('../../lib/due.ts'), dated = d.all('SELECT n, start, "end" FROM sprint') as Array<{ n: number; start: unknown; end: unknown }>;
  for (const r of d.all(`SELECT key, json_extract(extra, '$.due') AS due FROM ticket WHERE json_extract(extra, '$.due') IS NOT NULL ORDER BY key`) as Array<{ key: string; due: string }>) {
    const s = sched.get(r.key); if (!s || F.isClosed(model, r.key)) continue;
    const by = dueSprint(r.due, dated, typeof cfg.sprint_length_days === 'number' && cfg.sprint_length_days > 0 ? cfg.sprint_length_days : 14);
    if (by === null) late.push(`warning: DUE_UNDATED ${w(r.key, 120)} is due ${w(r.due, 10)} and no sprint has dates (record sprint N --start DATE --end DATE)`);
    else if (s.sprint > by) { viol++; late.push(`DUE_MISSED ${w(r.key, 120)} is due ${w(r.due, 10)} (sprint ${by}) and is planned in sprint ${s.sprint}`); }
  }
  for (const l of late.slice(0, lots ? 200 : 20)) say(l);
  // a Done task over an open producer: information only (the schedule still holds), and the Done is the claim to check
  const doneOver = edges.filter((e) => model.tickets.has(e.consumer) && model.tickets.has(e.producer) && F.isClosed(model, e.consumer) && !F.isClosed(model, e.producer)).map((e) => `DONE_OVER_OPEN ${w(e.consumer, 120)} is Done but needs ${w(e.producer, 120)}, which is open: reopen it (plangraph record reopen KEY --reason TEXT) if the code is not there, else finish the producer`);
  const capCell = (id: string): number => { const [o, sp_] = id.split('|') as [string, string]; return capacityFor(o, Number(sp_), model.capacity ?? [], cfg); }; // a capacity row lowers the cap of its person in its sprint
  const overRows = [...load].filter(([k, v]) => withFree.has(k) && v > capCell(k)).sort((a, b) => (a[0] < b[0] ? -1 : 1)), over = overRows.length; // split always returns at least one item
  const overLines = overRows.map(([k, v]) => { const [o, sp] = k.split('|') as [string, string]; return `OVER_CAP ${w(o, 60)} S${sp}: ${v} points, cap ${capCell(k)}`; });
  // A cell whose started or finished work alone is above the cap: the cap is below what the person demonstrably took on. Information only, never a failure.
  const took = new Map<string, number>(); for (const [k, s] of sched) if (model.tickets.has(k) && frozen(k)) { const id = `${s.owner}|${s.sprint}`; took.set(id, (took.get(id) || 0) + (sp.get(k) || 0)); }
  const lowLines = [...took].filter(([k, v]) => v > capCell(k)).sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, v]) => { const [o, n] = k.split('|') as [string, string]; return `CAP_BELOW_DELIVERED ${w(o, 60)} S${n}: ${v} points started or finished, cap ${capCell(k)}`; });
  const ind = (new Map([...sched.keys()].map((k) => [k, 0])) as Dense<string, number>), adj = (new Map([...sched.keys()].map((k) => [k, []])) as Dense<string, string[]>); // read after has(), or with its own keys
  for (const e of edges) if (ind.has(e.consumer) && ind.has(e.producer)) { ind.set(e.consumer, ind.get(e.consumer) + 1); adj.get(e.producer).push(e.consumer); }
  const q = [...ind].filter(([, v]) => v === 0).map((x) => x[0]); let seen = 0;
  while (q.length) { const u = (q.pop() as string); seen++; for (const v of adj.get(u)) { ind.set(v, ind.get(v) - 1); if (!ind.get(v)) q.push(v); } } // q is not empty inside the loop
  const last = [...sched.values()].reduce((m, s) => Math.max(m, s.sprint), -Infinity); // Math.max semantics, without spreading a huge array
  // Tickets with no schedule row are invisible to the schedule-based counts above: verify (and the card) report them as UNPLACED, so
  // the count comes from verify's own predicate (an sp: task is exempt there), never a second copy of the rule.
  const unplaced = (await import('../../lib/verify.ts')).verifyPlan(model).filter((x) => x.code === 'UNPLACED').length;
  const { integrityOf, renderViolation } = await import('../../lib/graph/integrity.ts'), ir = integrityOf(ctx.dir, cfg, (await readItems(ctx)).items), gv = ir.violations;
  for (const x of gv) say(renderViolation(x));
  // a plan document that states another owner or sprint than the schedule holds (src/commands/plan-slots.ts)
  const slotMismatch = (await import('./plan-slots.ts')).planSlotMismatches(ctx, (k) => F.isClosed(model, k));
  for (const l of slotMismatch.slice(0, lots ? 200 : 20)) say(`error: ${l}`);
  if (slotMismatch.length > (lots ? 200 : 20)) say(`error: PLAN_SLOT_MISMATCH ... ${slotMismatch.length - (lots ? 200 : 20)} more (plangraph check -v lists up to 200)`);
  // the ticket rules of config `conformance` (max_points, titles) over every scheduled ticket that is still open: the team's own rules, checked on every check (lib/conformance.ts ticketRules)
  const ruleBreaks: string[] = [], configErrors: string[] = [];
  {
    const { ticketRules } = await import('../../lib/conformance.ts'), titles = new Map((d.all('SELECT key,summary FROM ticket') as Array<{ key: string; summary: unknown }>).map((r) => [r.key, typeof r.summary === 'string' ? r.summary : ''])); // the columns this SELECT names
    const judged = [...sched.keys()].filter((k) => model.tickets.has(k) && !isEpicKey(k) && !F.isClosed(model, k)).sort().map((k) => ({ key: k, title: titles.get(k) ?? '', sp: sp.get(k) ?? null }));
    const { results, problems } = ticketRules(judged, (cfg as { conformance?: unknown }).conformance);
    for (const p of problems) configErrors.push(`CONFIG ${oneLine(p, 300)}`); // an option that cannot be read: named, and the rest of the check goes on
    for (const l of configErrors.slice(0, 200)) say(`error: ${l}`);
    for (const r of results) for (const v of r.violations) ruleBreaks.push(`TICKET_RULE ${r.rule}: ${oneLine(v, 300)}`);
    for (const l of ruleBreaks.slice(0, lots ? 200 : 20)) say(`error: ${l}`);
    if (ruleBreaks.length > (lots ? 200 : 20)) say(`error: TICKET_RULE ... ${ruleBreaks.length - (lots ? 200 : 20)} more (plangraph check -v lists up to 200)`);
  }
  for (const l of doneOver.slice(0, lots ? 200 : 20)) say(l);
  if (doneOver.length > (lots ? 200 : 20)) say(`... ${doneOver.length - (lots ? 200 : 20)} more DONE_OVER_OPEN`);
  { // a plan with schedule owners and no person node at all: information only, -v only (no node to compare the owners with)
    const owners = new Set([...sched.values()].map((x) => x.owner).filter((o) => typeof o === 'string' && o !== ''));
    if (lots && !ir.files.people.length && owners.size) say(`info: ${owners.size} owner${owners.size === 1 ? '' : 's'} in the schedule ${owners.size === 1 ? 'has' : 'have'} no person node (the plan has no person nodes at all): plangraph record link person REF OWNER --name NAME adds one`);
  }
  const hdProblem = (await import('../../lib/handoff.ts')).handoffDelayProblem(cfg); if (hdProblem) say(`warning: CONFIG ${hdProblem}`); // a value that reads as the default is said once, not silently
  { // one person with a large part of the names or commits of the history: a warning, the sign of a wrong identity merge
    const { readHistory } = await import('../../lib/history/shards.ts'), { shareWarnings } = await import('../../lib/insight/share.ts'), { parseSourcesConfig } = await import('../../lib/sources/config.ts');
    try { for (const l of shareWarnings(readHistory(ctx, 'person'), readHistory(ctx, 'repo'), parseSourcesConfig(cfg).identity.maxShare)) say(`warning: ${oneLine(l, 300)}`); } catch { /* a history file that cannot be read is named by the history check */ }
  }
  const cn = await censusLines(ctx, lots); // empty when no census was built
  const unsizedSched = [...sched.keys()].filter((k) => model.tickets.has(k) && !isEpicKey(k) && !((sp.get(k) ?? 0) > 0)).length, total = model.tickets.size; // placed tickets whose size is null
  const loopFree = seen === sched.size, lastSprint = sched.size ? last : 0, code = viol || over || unplaced || !loopFree || gv.some((x) => !x.warning) || sv.some((x) => !x.warning) || cn.fail || slotMismatch.length || ruleBreaks.length || configErrors.length ? 1 : 0;
  release();
  ctx.io.out(`scheduled ${sched.size} of ${total} tickets${sched.size ? '' : ': run record schedule tracker or ingest plan --owner O --sprint N'} | links ${edges.length} | strict-rule violations ${viol} | person-sprints over cap ${over} | loop-free ${loopFree} | last sprint ${lastSprint}${unplaced ? ` | unplaced ${unplaced} (plangraph check --independent lists them)` : ''}`);
  { // the two counts name no ticket or person: -v lists them (bounded), and without -v one line says so
    const shown = lots ? 200 : 0, more = (all: string[]): string[] => (all.length > shown ? [`... ${all.length - shown} more (the first ${shown} are listed)`] : []);
    if (lots) for (const l of [...broken.slice(0, shown), ...more(broken), ...overLines.slice(0, shown), ...more(overLines), ...lowLines.slice(0, shown), ...more(lowLines)]) ctx.io.out(l);
    else if (viol || over) ctx.io.out(`detail: plangraph check -v lists ${[viol ? `the ${viol} strict-rule violation${viol === 1 ? '' : 's'}` : '', over ? `the ${over} person-sprint${over === 1 ? '' : 's'} over cap` : ''].filter(Boolean).join(' and ')}`);
    if (!lots && lowLines.length) ctx.io.out(`info: ${lowLines.length} person-sprint${lowLines.length === 1 ? ' has' : 's have'} started or finished work above ${lowLines.length === 1 ? 'its' : 'their'} cap (the cap is too low): plangraph check -v lists ${lowLines.length === 1 ? 'it' : 'them'}`);
  }
  // the verdict above comes first: the census lines, the coverage labels and the capacity note follow it
  for (const l of cn.lines) ctx.io.out(l);
  { // 2.7.1: the coverage label setting in use, and a hint when many criteria have no task while the default (bold-only) labels are in force
    const [reqs, links] = openStore(ctx).readKinds(['requirement', 'link'], { defaults: false }) as [Record<string, unknown>[], Record<string, unknown>[]];
    const crit = reqs.filter((r) => typeof r.ref === 'string' && r.ref !== '' && r.status !== 'dropped' && r.scope !== 'cross-cutting');
    if (crit.length) {
      const raw = (cfg as { requirements?: { coverage_labels?: unknown } | null }).requirements?.coverage_labels, { coverageLabelsLine, orphanHint } = await import('../../lib/ingest/coverage-hint.ts');
      const cited = new Set(links.filter((l) => l.rel === 'satisfies' && l.from_type === 'ticket' && l.to_type === 'requirement').map((l) => String(l.to)));
      ctx.io.out(coverageLabelsLine(raw));
      const hint = raw === undefined ? orphanHint(crit.filter((r) => !cited.has(String(r.id))).length, crit.length, raw, 'have no task') : null;
      if (hint) ctx.io.out(hint);
    }
  }
  if (!over && unsizedSched) ctx.io.out(`capacity not checked: ${unsizedSched} tickets have no size`);
  ctx.io.data?.({ tickets: sched.size, links: edges.length, violations: viol, overCap: over, ...(viol ? { violationList: broken.slice(0, 200) } : {}), ...(over ? { overCapList: overLines.slice(0, 200) } : {}), ...(slotMismatch.length ? { slotMismatches: slotMismatch.length, slotMismatchList: slotMismatch.slice(0, 200) } : {}), ...(ruleBreaks.length ? { ticketRules: ruleBreaks.length, ticketRuleList: ruleBreaks.slice(0, 200) } : {}), ...(configErrors.length ? { configErrors: configErrors.length, configErrorList: configErrors.slice(0, 200) } : {}), loopFree, lastSprint, unplaced, ...(gv.length ? { integrity: gv.map(renderViolation) } : {}), ...(sv.length ? { store: sv.map(renderStoreProblem) } : {}), ...(cn.summary ? { census: cn.summary } : {}) }, { next: unplaced ? ['plangraph check --independent'] : [] });
  return code; // CI fails on any violation, and on any unplaced ticket (verify exits 1 on UNPLACED too)
}

async function verify(ctx: Ctx, args: Args<{ 'enforce-min'?: boolean; strict?: boolean }>): Promise<number> {
  const V = await import('../../lib/verify.ts'), R = await import('../../lib/render.ts'), model = modelFromDb(ctx), { items } = await readItems(ctx);
  let sched = model.sched;
  const [file] = args.positionals;
  if (file !== undefined) {
    const rows = readJsonInput(file, 'schedule file');
    if (!Array.isArray(rows)) throw dataError('schedule file must be a JSON array of {item, owner, sprint}');
    sched = new Map((rows as Array<{ item?: unknown; key?: unknown; owner?: unknown; sprint?: unknown } | null>).map((r) => [r?.item ?? r?.key, { owner: r?.owner, sprint: r?.sprint }])) as Model['sched']; // verifyPlan tests every slot (placed) and key (tickets.has)
  }
  // a schedule file is checked against the frozen tickets of the CURRENT schedule: one it moves or drops is FROZEN_MOVED
  const frozen = file === undefined ? undefined : (await import('../../lib/frozen.ts')).frozenSlots(model);
  const v = V.verifyPlan(model, sched, { enforceMin: Boolean(args.values['enforce-min']), strict: Boolean(args.values.strict), items, ...(frozen ? { frozen } : {}) }), limit = verbose(args) ? 200 : 20;
  // a person-sprint cell key (`Ben Cole S1`, from CAPACITY and the like) is the owner, fenced only when it is not an ordinary name, plus ours `S<n>`
  const vkey = (k: string): string => { const m = !model.tickets.has(k) ? /^(.+) S(\d{1,6})$/.exec(k) : null; return m ? `${w(m[1], 60)} S${m[2]}` : w(k, 120); };
  const errors = v.filter((x) => !x.warn).length; // a BLOCKED row is a warning (exit 0) unless --strict
  ctx.io.data?.({ ok: !errors, warnings: v.length - errors, tickets: model.tickets.size, violations: v.slice(0, limit).map((x) => ({ code: w(x.code), key: vkey(x.key), detail: dataText(x.detail) })), total: v.length },
    { next: v.length ? nextList([nextCommand(['ticket', [(v[0] as (typeof v)[number]).key], '-v']), file === undefined ? 'plangraph check' : null]) : [] }); // v.length was checked
  if (!v.length && file === undefined && !sched.size && model.tickets.size) { ctx.io.out(`plan has no scheduled tickets (0 of ${model.tickets.size}): run record schedule tracker or ingest plan --owner O --sprint N`); return 0; } // not "valid": nothing was placed to check
  if (!v.length) { ctx.io.out(`OK plan valid (${model.tickets.size} tickets)`); return 0; } // every ticket (unplaced sp: tasks included)
  for (const l of R.bound(v.map((x) => `${w(x.code)} ${vkey(x.key)} ${dataText(x.detail, 1000)}`), { limit })) ctx.io.out(l);
  if (!errors) ctx.io.out(`OK plan valid (${model.tickets.size} tickets, ${v.length} warnings)`);
  return errors ? 1 : 0;
}

// ---- definition of ready: may this ticket be started now? (the rules: lib/ready.ts, shared with blockers and report) ----
// Bulk form: `plangraph ticket --person NAME --sprint N` (either filter alone or both, no KEY). The same rules (lib/ready.ts readyScope over
// readySet), one answer: counts first, the ready keys (capped, -v more), each not-ready reason with a few example keys, the freshness note.
// Exit 0 when at least one ticket may start, 1 when none (also when nothing is placed there). --json: every list (capped at 2000) and counts.
const BULK = { ready: 25, readyV: 500, ex: 5, exV: 50, json: 2000 };
async function readyBulk(ctx: Ctx, args: Args<ReadyValues>, R: typeof import('../../lib/ready.ts')): Promise<number> {
  const v = args.values, out = ctx.io.out, model = modelFromDb(ctx), sprintN = (v.sprint as number | undefined); // an integer option
  let owner: string | null | undefined;
  if (v.person !== undefined) {
    const W = await import('../../lib/whatif.ts');
    owner = W.resolvePerson(model, v.person);
    if (owner === null) throw new PlangraphError('USAGE', '--person matches no single person in the plan (exact, case-insensitive or a unique first name)', sprintN === undefined ? {} : { hint: `\`plangraph status --sprint ${sprintN}\` lists its owners` });
  }
  const snap = v.jira !== undefined ? await loadJiraSnap((v.jira as string)) : null; // a string option
  const { items } = await readItems(ctx), s = R.readyScope(model, { owner, sprint: sprintN } as { owner?: string; sprint?: number }, items, snap); // a null owner threw above; readyScope destructures owner and sprint without defaults, so undefined reads as absent
  const fl = flowMarks(ctx, s.ready); // a ready task a flow event finished is done, one it holds is not ready
  if (fl.size) {
    const fin = s.ready.filter((k) => fl.get(k)?.state === 'done'), held = s.ready.filter((k) => fl.has(k) && !fin.includes(k));
    s.ready = s.ready.filter((k) => !fl.has(k)); s.done = [...s.done, ...fin].sort(); s.notReady = [...s.notReady, ...held].sort();
  }
  const tdone = s.ready.length ? await trackerDoneOpen(ctx) : new Map<string, { xid: string; status: string }>(); // the tracker closed it while the plan has it open: not offered, as `ticket KEY` says (trackerDoneText)
  const skipped = s.ready.filter((k) => tdone.has(k)).length;
  if (skipped) s.ready = s.ready.filter((k) => !tdone.has(k));
  const head = [owner === undefined ? '' : w(owner, 60), sprintN === undefined ? '' : `S${sprintN}`].filter(Boolean).join(' ');
  const verb = verbose(args), list = (ks: string[], n: number) => `${ks.slice(0, n).map((k) => w(k, 120)).join(' ')}${ks.length > n ? ` +${ks.length - n} more` : ''}`;
  const verdictOf = (k: string) => w(model.tickets.get(k)?.verdict ?? '');
  const J = <T>(a: T[]) => a.slice(0, BULK.json);
  const data = {
    person: owner === undefined ? null : w(owner, 60), sprint: sprintN ?? null, total: s.keys.length,
    counts: { ready: s.ready.length, done: s.done.length, notReady: s.notReady.length, waiting: s.waiting.length, openItems: s.blocked.length, verdict: s.verdict.length },
    ready: J(s.ready).map((k) => w(k, 120)), done: J(s.done).map((k) => w(k, 120)), notReady: J(s.notReady).map((k) => w(k, 120)), waiting: J(s.waiting).map((k) => w(k, 120)),
    openItems: J(s.blocked).map((b: { key: string; kinds: string[] }) => ({ key: w(b.key, 120), kinds: b.kinds.map((x) => w(x)) })), verdict: J(s.verdict).map((k) => ({ key: w(k, 120), verdict: verdictOf(k) })),
    statuses: snap ? 'jira snapshot' : 'last build', ...(skipped ? { trackerDone: skipped } : {}),
  };
  const next = nextList([s.ready.length ? nextCommand(['ticket', [s.ready[0]]]) : null, s.notReady.length ? nextCommand(['ticket', [s.notReady[0]]]) : null]);
  if (!s.keys.length) { out(`${head}: no placed tickets`); ctx.io.data?.(data, { next: [] }); return 1; }
  const groups = ([['waiting on producers', s.waiting], ['open items', s.blocked.map((b: { key: string }) => b.key)], ['verdict not READY', s.verdict]] as Array<[string, string[]]>).filter(([, ks]) => ks.length); // a literal list of these tuples
  out(`${head}: ready ${s.ready.length} of ${s.keys.length}, done ${s.done.length}, not ready ${s.notReady.length}${groups.length ? ` (${groups.map(([n, ks]) => `${n} ${ks.length}`).join(', ')})` : ''}`);
  out(`ready: ${s.ready.length ? list(s.ready, verb ? BULK.readyV : BULK.ready) : 'none'}`);
  for (const [n, ks] of groups) out(`${n} (${ks.length}): ${list(ks, verb ? BULK.exV : BULK.ex)}`);
  if (verb && s.done.length) out(`done (${s.done.length}): ${list(s.done, BULK.exV)}`);
  if (skipped) out(`${skipped} tracker-Done task(s) not listed: run check --drift`);
  if (verb || !snap) out(snap ? '(statuses from the Jira snapshot given)' : '(statuses as of the last build: pass --jira snapshot.json for live ones)');
  ctx.io.data?.(data, { next });
  return s.ready.length ? 0 : 1;
}

async function ready(ctx: Ctx, args: Args<ReadyValues>): Promise<number> {
  const R = await import('../../lib/ready.ts'), [key0] = args.positionals, out = ctx.io.out, bulk = args.values.person !== undefined || args.values.sprint !== undefined;
  if (key0 !== undefined && bulk) throw usage('ready takes a KEY or --person/--sprint, not both');
  if (key0 === undefined && !bulk) throw usage('ready needs a KEY, or --person NAME and/or --sprint N');
  if (bulk) return readyBulk(ctx, args, R);
  const model = modelFromDb(ctx);
  const key = planKey(ctx, key0 as string); // key0 is set: without bulk a KEY is required (checked above)
  const data = (o: Record<string, unknown>, next: string[] = []) => ctx.io.data?.({ key: w(key, 120), ...o }, { next });
  // the key argument is printed as one sanitized line: it can be a key taken from the data (units --stale, a next command)
  const k = w(key, 120);
  if (!model.tickets.has(key)) { out(`${k}: not an open plan ticket (done, or not in the plan)`); data({ found: false, ready: false, reasons: [] }); return 1; } // a negative answer, as graph and try give
  const snap = args.values.jira !== undefined ? await loadJiraSnap(args.values.jira) : null;
  const { items } = await readItems(ctx), r = R.readiness(model, key as string, { items, statuses: snap }); // key is set: without bulk a KEY is required (checked above)
  // DONE: its own status is closed, so it is not something to start (a negative answer, exit 1)
  if (r.done) { out(`DONE ${k} (${r.done.by === 'impl' ? 'impl_status done' : `status ${w(r.done.status)}`})`); data({ found: true, ready: false, done: true, reasons: [] }); return 1; }
  // flow events answer what the index cannot: a task a flow event finished is done, one it holds is not free to start
  const fm = flowMarks(ctx, [key]).get(key);
  if (fm?.state === 'done') { out(`DONE ${k} (flow)`); data({ found: true, ready: false, done: true, flow: 'done', reasons: [] }); return 1; }
  // Open-item texts are free text: the reasons name only their kind, and the texts follow in one fence.
  // why: the text lines; reasons: the same facts as structured data for --json (same order); waits and kinds feed the next commands.
  const why: string[] = [], reasons: Array<Record<string, unknown>> = [], texts: string[] = [], waits = ([] as string[]), kinds: string[] = []; // an empty list of this element type
  for (const x of r.reasons) {
    if (x.code === 'VERDICT') { why.push(`readiness verdict is ${w(x.verdict)}`); reasons.push({ code: 'VERDICT', detail: w(x.verdict) }); }
    else if (x.code === 'OPEN_ITEM' && x.from === 'finding') { kinds.push(x.kind); why.push(`open item [${w(x.kind)}]`); reasons.push({ code: 'OPEN_ITEM', kind: w(x.kind) }); texts.push(`[${w(x.kind)}] ${oneLine(x.text, 120)}`); }
    else if (x.code === 'OPEN_ITEM') { why.push(`open item [${w(x.kind)}] (owner ${w(x.owner || '?')})`); reasons.push({ code: 'OPEN_ITEM', kind: w(x.kind), owner: w(x.owner) }); texts.push(`[${w(x.kind)}] ${oneLine(x.text, 120)}`); }
    else {
      const plan = x.place ? `, planned S${x.place.sprint} ${w(x.place.owner, 60)}` : '', st = x.status === null ? null : w(x.status);
      waits.push(x.key);
      reasons.push({ code: 'WAITS', key: w(x.key, 120), status: st, ...(x.place ? { sprint: x.place.sprint, owner: w(x.place.owner, 60) } : {}) });
      why.push(`waits for ${w(x.key, 120)} (${x.impl ? `impl_status ${st}` : st ?? 'no status'}${plan})`);
    }
  }
  if (fm) { why.push(`${fm.state === 'claimed' ? 'claimed' : fm.state} by ${w(fm.by, 40)}`); reasons.push({ code: 'CLAIMED', state: fm.state, by: w(fm.by, 40) }); }
  // Bounded so the 40-line output bound never cuts the fence: at most 20 reasons and 10 texts (-v: 200 and 100).
  const v = verbose(args), maxWhy = v ? 200 : 20, maxText = v ? 100 : 10;
  const td = (await trackerDoneOpen(ctx)).get(String(key)); // tracker Done, plan open: not something to start, whatever else holds (the same drift check --drift reports)
  if (td) { why.push(trackerDoneText(td)); reasons.push({ code: 'TRACKER_DONE', key: w(td.xid, 60), status: w(td.status, 40) }); }
  if (!why.length) out(`READY TO START ${k}`);
  else if (td && why.length === 1) out(`${k}: ${why[0]}`);
  else {
    ctx.io.outBlock([`NOT READY ${k}`, ...why.slice(0, maxWhy).map((x) => `- ${x}`)]);
    if (why.length > maxWhy) out(`... ${why.length - maxWhy} more reasons (-v for up to 200)`);
    ctx.io.outBlock(fencedList(`ready:${key}`, texts, maxText, (x) => x, 'open-item texts'));
  }
  if (verbose(args) || !snap) out(snap ? '(statuses from the Jira snapshot given)' : '(statuses as of the last build: pass --jira snapshot.json for live ones)');
  data({ found: true, ready: !why.length, reasons: reasons.slice(0, maxWhy), more: Math.max(0, reasons.length - maxWhy), statuses: snap ? 'jira snapshot' : 'last build' },
    why.length ? nextList([...waits.slice(0, 2).map((p) => nextCommand(['ticket', [p]])), ...kinds.map((k) => nextCommand(['status', '--findings', [k]]))]) : nextList([nextCommand(['ticket', [key]])]));
  return why.length ? 1 : 0;
}

// ---- session card ----
// One deterministic line for the agent to place under `## Context` in STATUS (never under OpenWolf's injected section). Plan data only.
/** The card line text (also compared by `plangraph setup doctor` with the line in OpenWolf's STATUS.md). */
export async function cardLineText(ctx: Ctx): Promise<string> {
  needBrain(ctx);
  const { loadModel, CONFIG_MAX } = await import('../../lib/model.ts'), V = await import('../../lib/verify.ts');
  const model = loadModel(ctx.dir, { config: ctx.config() }), h = crypto.createHash('sha256'); let last = 0;
  const store = openStore(ctx), enoent = (e: unknown) => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }; // fs errno errors
  { let b = ''; try { b = readDataCapped(path.join(ctx.dir, 'config.json'), CONFIG_MAX); } catch (e) { enoent(e); } h.update(`config.json\0${b.length}\0${b}\0`); }
  for (const k of SRC_KINDS) {
    let b = ''; try { b = store.readText(k, { maxBytes: MAX_DATA, bare: true }) ?? ''; } catch (e) { enoent(e); } // a symlinked data file is refused; O_NOFOLLOW + dev/ino: no swap
    h.update(`${kindFile(k)}\0${b.length}\0${b}\0`);
  }
  for (const k of GRAPH_KINDS) { // a graph file counts only when it is there: a directory without one keeps its 0.3.0 digest
    let b: string | null = ''; try { b = store.readText(k, { maxBytes: MAX_DATA, bare: true }); } catch (e) { enoent(e); } // as above
    if (b !== null) h.update(`${kindFile(k)}\0${b.length}\0${b}\0`);
  }
  for (const s of model.sched.values()) if (Number.isInteger(s.sprint) && (s.sprint as number) > last) last = (s.sprint as number); // Number.isInteger is the check
  const e = last > 0 ? endDateOf(ctx, last) : null;
  return `plangraph: ${model.tickets.size} tickets, last sprint ${last}${e ? ` (ends ${e.end})` : ''}, ${V.verifyPlan(model).filter((x) => !x.warn).length} violations @${h.digest('hex').slice(0, 8)}`;
}
async function cardLine(ctx: Ctx): Promise<number> { ctx.io.out(await cardLineText(ctx)); return 0; }

// First-use nudge (hook only, no index): plan data is there but the card cannot be built, so ONE fixed line says what to run. Pure
// lstat/size checks (nothing is opened or read except format.json through the capped reader of checkFormat), no git, no write, no build, no
// text from the data files (only the plan dir, which resolveBrainDir already confined and which is one sanitized line). Anything
// unsafe or odd (symlink, FIFO, directory, huge or unreadable file, bad or newer format.json, anything at the index path) returns null.
async function firstUseLine(ctx: Ctx): Promise<string | null> {
  const { FORMAT_FILE, checkFormat } = await import('../../lib/store.ts'), { CONFIG_MAX } = await import('../../lib/model.ts');
  const lst = (f: string) => { try { return fs.lstatSync(f); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } }; // fs errno errors
  const dir = lst(ctx.dir);
  if (!dir || !dir.isDirectory()) return null;
  if (lst(path.join(ctx.dir, INDEX_FILE))) return null; // something is at the index path: not "no index" (dangling symlink, FIFO, ...)
  let data = false;
  for (const [f, cap] of ([['config.json', CONFIG_MAX], [FORMAT_FILE, CONFIG_MAX]] as Array<[string, number]>)) { // a literal list of these tuples
    const p = path.join(ctx.dir, f), st = lst(p);
    if (!st) continue;
    if (!st.isFile() || st.size > cap) return null;
    try { fs.accessSync(p, fs.constants.R_OK); } catch { return null; }
    if (f === 'config.json') data = true;
  }
  const store = openStore(ctx);
  for (const k of SRC_KINDS) {
    const state = store.probe(k, MAX_DATA);
    if (state === 'unsafe') return null;
    if (state === 'ok' && k === 'ticket') data = true;
  }
  if (!data) return null;
  const relDir = rel(ctx, ctx.dir), where = SAFE_ATTR_DIR.test(relDir) && relDir.length <= 40 ? relDir : 'the graph directory', head = `plangraph: graph data found in ${where} but no index: run`;
  try { checkFormat(ctx.dir); return `${head} plangraph maintain build`; } catch { return null; }
}

// Hook only (--if-present): the card is model-visible text, so it prints only when lib/bootstrap/policy.ts mayInject allows it (option card, kill switches, graph present, and
// INJECT_VALIDATED while the option is auto); a manual `plangraph maintain card` is never affected. --refresh runs the quiet refresh (src/commands/refresh.ts) AFTER the card is printed,
// so the card line stays the last fingerprint the session saw; it is bounded by the refresh budget and never changes the card's exit code or output. The refresh is invisible
// automation: it runs unless card is off or a kill switch is set, whether or not the card prints. `--fast` (the hook's form) skips the fetch and the document step and gives the refresh 4 s (`FAST_CARD_BUDGET_SECONDS`).
// `--hook-json EVENT` (SubagentStart, SessionStart) prints the card as one hook JSON object (additionalContext, at most 250 tokens and 10,000 characters) and nothing else.
const HOOK_EVENTS = new Set(['SubagentStart', 'SessionStart']);
async function card(ctx: Ctx, args: Args<{ write?: boolean; line?: boolean; refresh?: boolean; fast?: boolean; 'if-present'?: boolean; 'hook-json'?: string }>): Promise<number> {
  const ev = args.values['hook-json'], hook = Boolean(args.values['if-present']);
  if (ev !== undefined && !HOOK_EVENTS.has(ev)) { if (hook) return 0; throw usage('--hook-json: SubagentStart or SessionStart'); }
  let show = true;
  if (hook) {
    const { policyFor } = await import('./refresh-auto.ts'), P = await import('../../lib/bootstrap/policy.ts'), pol = policyFor(ctx.env);
    if (pol.killedBy !== null || pol.card === 'off') return 0;
    const validated = (ctx as Ctx & { refreshDeps?: { injectValidated?: { card: boolean; intent: boolean } } }).refreshDeps?.injectValidated ?? P.INJECT_VALIDATED;
    show = P.mayInject(pol, { hasGraph: fs.existsSync(ctx.dir), leafTickets: 0, modules: 0, finishedSprints: 0 }, 'card', validated);
  }
  const hadIndex = fs.existsSync(dbFile(ctx)); // first use (data, no index) stays the one nudge line: the hook builds nothing, `plangraph maintain build` or `refresh` does
  let code = 0;
  if (show) {
    if (ev === undefined) code = await cardBody(ctx, args);
    else {
      const buf: string[] = [], quiet = { ...ctx, io: { ...ctx.io, out: (l: string) => { buf.push(`${l}\n`); }, raw: (t: string) => { buf.push(t); }, outBlock: (ls: string[]) => { buf.push(`${ls.join('\n')}\n`); } } } as Ctx;
      code = await cardBody(quiet, args);
      const text = buf.join('').trim(), R = await import('../../lib/render.ts');
      if (code === 0 && text !== '' && text.length <= 10_000 && R.estTokens(text) <= 250) ctx.io.raw(JSON.stringify({ hookSpecificOutput: { hookEventName: ev, additionalContext: text } }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'));
    }
  }
  if (code === 0 && args.values.refresh && hadIndex) {
    try {
      const R = await import('./refresh.ts');
      await R.runRefresh(ctx, args.values.fast ? { fast: true, docs: false, budgetMs: R.FAST_CARD_BUDGET_SECONDS * 1000 } : {}); // --fast: no fetch, no document, a 4 s budget
    } catch { /* the card already printed; a refresh never fails it */ }
  }
  return code;
}
async function cardBody(ctx: Ctx, args: Args<{ write?: boolean; line?: boolean; refresh?: boolean; 'if-present'?: boolean }>): Promise<number> {
  if (args.values.line) return cardLine(ctx);
  const file = dbFile(ctx);
  if (args.values['if-present'] && !fs.existsSync(file)) { const l = await firstUseLine(ctx); if (l) ctx.io.out(l); return 0; }
  const R = await import('../../lib/render.ts'), model = modelFromDb(ctx); // a stale index is refused here like every reader (ctx.db(); --if-present, the session hook, still answers and the card says STALE itself)
  // Cache-stable: identity is the source fingerprint of the text, STALE comes only from the fingerprint check of ctx.db() (content, not
  // modification times or a clock), so the same data prints the same bytes; in hook mode (--if-present) the card text itself says STALE.
  const h = ctx.db(), meta = { fp: h.fingerprint, stale: Boolean(h.stale), dir: rel(ctx, ctx.dir), problems: (await import('../../lib/store2/check.ts')).problemFiles(ctx.dir) };
  let work: Record<string, number> | undefined; // the counts of `status --ready` and `--blockers` (lib/ready.ts); a card never fails because they could not be computed
  try { work = await (await import('./flow.ts')).workCounts(ctx); } catch { /* the card prints without the work line */ } // the counts of `status --ready` and `status --blockers`: one rule for done (lib/graph/blockers.ts doneIn, Task 23)
  let progress: string | null = null; // the one progress line: read from cache/card-progress.json (written by `maintain refresh`), never computed here
  try { const C = await import('../../lib/card-progress.ts'); progress = C.progressLine(C.readCardProgress(ctx), String(h.fingerprint ?? '')); } catch { /* the card prints without the progress line */ }
  const text = `${R.renderCard(model, { ...meta, ...(work ? { work } : {}), ...(progress ? { progress } : {}) })}\n`;
  if (args.values.write) {
    const dst = path.join(ctx.dir, 'CARD.md');
    precheckTargets(ctx, [dst]); writeState(ctx, dst, text); // a symlink or outside target is REFUSED (exit 4), nothing written
    ctx.io.out(`wrote ${rel(ctx, dst)} (${R.estTokens(text)} est tokens)`);
  } else ctx.io.raw(text);
  return 0;
}

// census [FILE]: the counts per role of the last `ingest census`, or what the graph knows about one file. Read only: the rows come from the
// derived cache and the mentions from the store at this moment; nothing is rebuilt here.
async function census(ctx: Ctx, args: Args): Promise<number> {
  needBrain(ctx);
  const C = await import('./census-io.ts'), rows = C.readCensus(ctx), all = verbose(args) || Boolean(args.values.json), [file] = args.positionals;
  if (rows === undefined) { ctx.io.out('no census built: run `plangraph ingest census`'); return 1; } // nothing was computed: a negative answer
  if (rows === null) throw dataError('census cache is damaged: run `plangraph ingest census` to rebuild it');
  if (file === undefined) {
    const s = C.printCensus(ctx, rows, all);
    ctx.io.data?.({ total: s.total, byRole: s.byRole, unaccounted: s.unaccounted.map((u) => ({ path: oneLine(u.path, 200), why: oneLine(u.why, 80) })), noRole: s.noRole.map((p) => oneLine(p, 200)) });
    return 0;
  }
  const p = file.replace(/^\.\//, '');
  if (!p || p.startsWith('/') || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw usage('census FILE: a repo-relative path, no `..`');
  const row = rows.find((r) => r.path === p);
  if (!row) { ctx.io.out('not in the census (new file? run `plangraph ingest census`)'); ctx.io.outBlock(fenceBlock('census', [oneLine(p, 200)])); return 0; } // the path was typed by the caller: fenced like any other path
  const m = C.readMentions(openStore(ctx), new Set(rows.map((r) => r.path))).get(p) ?? { criteria: [], tasks: [], decisions: [] };
  ctx.io.out(`role ${row.role}, ${row.mined ? 'mined' : 'indexed only'}, ${row.bytes} byte(s)`);
  const lines = [`why: ${oneLine(row.why, 120)}`], cap = all ? Infinity : 20;
  for (const [label, ids] of [['criteria', m.criteria], ['tasks', m.tasks], ['decisions', m.decisions]] as const) lines.push(`${label} (${ids.length}): ${ids.length ? ids.slice(0, cap).map((i) => oneLine(i, 60)).join(', ') + (ids.length > cap ? ', ...' : '') : 'none'}`);
  ctx.io.outBlock(fenceBlock('census', lines)); // the reason and the ids come from repository files: fenced
  ctx.io.data?.({ path: oneLine(p, 200), role: row.role, mined: row.mined, bytes: row.bytes, why: oneLine(row.why, 120), criteria: m.criteria.length, tasks: m.tasks.length, decisions: m.decisions.length });
  return 0;
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  ticket: { run: ticket, positionals: [1, 1], summary: 'one ticket: size, status, verdict, placement, needs, findings, evidence' },
  neighbors: { run: neighbors, positionals: [1, 2], summary: 'what a ticket needs and what needs it, to a depth (default 1)' },
  chain: { run: chain, positionals: [1, 1], summary: 'longest dependency chain behind a ticket' },
  sprint: { run: sprint, positionals: [1, 1], summary: 'load per person in one sprint' },
  person: { run: person, positionals: [1, 1], summary: "one person's load per sprint" },
  blockers: { run: blockers, positionals: [0, 0], summary: 'tickets that cannot start now: a verdict that is not READY, an open item or a producer not done' },
  findings: { run: findings, positionals: [0, 1], summary: 'finding counts by kind, or the findings of one kind' },
  rules: { run: rules, positionals: [0, 1], options: { repo: B, max: { type: 'string', missing: '--max needs a whole number from 1 to 30 (up to 200 with -v)' }, topic: { type: 'string', missing: TOPIC_USAGE }, all: B }, summary: 'learned rules by topic; --repo reads OpenWolf rules (--topic WORD, --all adds dated sections)' },
  census: { run: census, positionals: [0, 1], summary: 'a role for every file of the repository (last `ingest census`): counts per role and unaccounted files, or one FILE: its role and the criteria, tasks and decisions that name it' },
  check: { run: check, positionals: [0, 0], options: { quiet: B }, summary: 'strict handoff rule, capacity, loops and unplaced tickets of the current plan (exit 1 on a violation)' },
  verify: { run: verify, positionals: [0, 1], options: { 'enforce-min': B, strict: B }, summary: 'independent plan verifier (exit 1 on a violation; BLOCKED is a warning unless --strict)' },
  ready: { run: ready, positionals: [0, 1], options: { jira: { type: 'string' }, person: { type: 'string' }, sprint: { type: 'integer' } }, summary: 'may this ticket start now? (exit 1 with reasons); --person/--sprint: which of those tickets may start' },
  'maintain card': { run: card, positionals: [0, 0], writes: 'file', options: { write: B, line: B, refresh: B, fast: B, 'hook-json': { type: 'string' } }, guard: (v: Record<string, unknown>) => (v['if-present'] ? 'none' : 'soft'), summary: 'short plan summary for a session start' },
};
