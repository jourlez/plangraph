// What the plan can prove about COMPLETED sprints, as history.jsonl rows. Pure: no I/O. Two sources, one row shape (docs/FORECAST.md):
//  - the tracker cache: a ticket belongs to the sprint it LAST belonged to (the cache keeps one sprint per ticket); a closed sprint is complete;
//  - `flow done` events: a task counts in the sprint whose start..end dates hold the day of its done event; a sprint is complete once its end date is past.
// Both give planned = points of the tickets that belong to the sprint at its end, done = points of those finished. The scope a sprint started
// with is NOT in either source, so a derived planned is end-of-sprint scope, not the original commitment. `added` is the net scope change between two daily
// snapshots (lib/scope.ts) and is absent (null) when no two snapshots bracket the sprint. Nothing is invented: a sprint with no story points is skipped, an unsized ticket adds nothing and is counted.
import { sprintNumber, sprintNumberOf, windowKeyOf } from './graph/sprint.ts';
import type { SprintWindow as SprintWindowOf } from './graph/sprint.ts';

export type HistorySource = 'tracker' | 'flow';
/** One completed sprint's facts. done and planned are points; doneUnsized counts finished tickets that carry no points. */
export interface SprintFact { sprint: number; planned: number; done: number; doneUnsized: number; source: HistorySource; added: number | null }

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** Story points of a cache field or a ticket size: a number >= 0, else null (unsized). */
const points = (v: unknown): number | null => { const s = typeof v === 'number' ? String(v) : str(v), x = Number(s); return s !== '' && Number.isFinite(x) && x >= 0 ? x : null; };

/** One closed sprint of the tracker: `id` is the tracker's own sprint id (null when the cache row carries none). */
export interface TrackerSprint extends SprintFact { doneTickets: number; id: string | null }
/** The id of the sprint a cache row's `sprint_name` and `sprint_state` describe: the LAST id of the `sprint` field (it lists every sprint the ticket was in, the current one last). */
function trackerSprintId(f: Record<string, unknown>): string | null {
  const id = String(f.sprint ?? '').split(',').pop()?.trim() ?? '';
  return /^\d{1,12}$/.test(id) ? id : null;
}

/** Per closed tracker sprint: every ticket counts in `planned`, a ticket whose status is in `closed` also in `done`. The one aggregation of `status --velocity` and
 *  `record history`. A tracker sprint is its tracker id: two boards each have a "Sprint 1" with their own tickets, and those are two sprints, never one summed number.
 *  `all` lists every closed tracker sprint; `sprints` only the sprint numbers one tracker sprint holds (a number held by several goes to `ambiguous`, never merged).
 *  Given the sprint windows (lib/graph/sprint.ts), tracker sprints that run the same days are one sprint whatever their ids and names say, and their tickets sum. `only` (tracker sprint ids) keeps just those sprints. closedSprints: observations in a closed sprint; unnumbered: finished ones whose sprint name has no number. */
export function trackerSprints(fieldsOf: Iterable<Record<string, unknown>>, closed: ReadonlySet<string>, only?: ReadonlySet<string>, windows?: readonly SprintWindowOf[]): { sprints: Map<number, TrackerSprint>; ambiguous: Map<number, TrackerSprint[]>; all: TrackerSprint[]; closedSprints: number; unnumbered: number } {
  const groups = new Map<string, TrackerSprint>();
  let closedSprints = 0, unnumbered = 0;
  for (const f of fieldsOf) {
    if (str(f.sprint_state) !== 'closed') continue;
    const id = trackerSprintId(f);
    if (only && (id === null || !only.has(id))) continue;
    closedSprints++;
    const wk = windows ? windowKeyOf(f, windows) : null, isDone = closed.has(str(f.status)), n = wk !== null ? sprintNumberOf(f, windows as readonly SprintWindowOf[]) : sprintNumber(str(f.sprint_name));
    if (n === null) { if (isDone) unnumbered++; continue; }
    const k = wk !== null ? `${n}\0${wk}` : `${n}\0${id ?? ''}`, row = groups.get(k) ?? { sprint: n, planned: 0, done: 0, doneUnsized: 0, doneTickets: 0, source: 'tracker' as const, added: null, id }, p = points(f.story_points);
    if (p !== null) row.planned += p;
    if (isDone) { row.doneTickets++; if (p === null) row.doneUnsized++; else row.done += p; }
    groups.set(k, row);
  }
  const all = [...groups.values()].sort((a, b) => a.sprint - b.sprint || Number(a.id ?? 0) - Number(b.id ?? 0)), byNumber = new Map<number, TrackerSprint[]>();
  for (const g of all) byNumber.set(g.sprint, [...(byNumber.get(g.sprint) ?? []), g]);
  const sprints = new Map<number, TrackerSprint>(), ambiguous = new Map<number, TrackerSprint[]>();
  for (const [n, g] of byNumber) if (g.length === 1) sprints.set(n, g[0] as TrackerSprint); else ambiguous.set(n, g);
  return { sprints, ambiguous, all, closedSprints, unnumbered };
}

/** A sprint with both dates (YYYY-MM-DD), as the sprint table holds them. */
interface SprintWindow { n: number; start: string; end: string }
/** A task a flow done event closed: its key, the day (YYYY-MM-DD) of that event and its size. */
export interface DoneTask { key: string; day: string; sp: unknown }
/** A task the current schedule places in a sprint. */
export interface PlacedTask { key: string; sprint: number; sp: unknown }

/** Per completed sprint (end date before `today`) from flow done events. A done task whose day no window holds is `outside`, never guessed into a sprint.
 *  planned = points of the tasks scheduled to the sprint plus those finished in it; windows with a missing date are `undated` and give no row.
 *  A completed sprint in which no task was closed gives no row either: the absence of flow events says the team did not record, not that it delivered
 *  nothing, so a row of done 0 would be invented history (it would also count toward n and drag the forecast down); those sprints are listed in `idle`. */
export function flowSprints(windows: ReadonlyArray<{ n: number; start?: unknown; end?: unknown }>, doneTasks: readonly DoneTask[], placed: readonly PlacedTask[], today: string): { sprints: Map<number, SprintFact>; outside: number; undated: number; idle: number[] } {
  const date = /^\d{4}-\d{2}-\d{2}$/, dated: SprintWindow[] = [];
  let undated = 0;
  for (const w of windows) { if (typeof w.start === 'string' && typeof w.end === 'string' && date.test(w.start) && date.test(w.end)) dated.push({ n: w.n, start: w.start, end: w.end }); else undated++; }
  const complete = dated.filter((w) => w.end < today), members = new Map<number, Map<string, unknown>>(), finished = new Map<number, Set<string>>();
  for (const w of complete) { members.set(w.n, new Map()); finished.set(w.n, new Set()); }
  for (const p of placed) members.get(p.sprint)?.set(p.key, p.sp);
  let outside = 0;
  for (const t of doneTasks) {
    const w = dated.find((x) => x.start <= t.day && t.day <= x.end);
    if (!w) { outside++; continue; }
    if (w.end >= today) continue; // finished in a sprint that is not over: not history yet
    members.get(w.n)?.set(t.key, t.sp); finished.get(w.n)?.add(t.key);
  }
  const sprints = new Map<number, SprintFact>(), idle: number[] = [];
  for (const w of complete) {
    const all = members.get(w.n) as Map<string, unknown>, fin = [...(finished.get(w.n) as Set<string>)];
    if (!fin.length) { if (all.size) idle.push(w.n); continue; } // an empty sprint says nothing; so does a sprint nobody closed a task in
    const sum = (ks: Iterable<string>) => [...ks].reduce((s, k) => s + (points(all.get(k)) ?? 0), 0);
    sprints.set(w.n, { sprint: w.n, planned: sum(all.keys()), done: sum(fin), doneUnsized: fin.filter((k) => points(all.get(k)) === null).length, source: 'flow', added: null });
  }
  return { sprints, outside, undated, idle };
}

/** `facts` with `added` filled from the net scope change per sprint number; a sprint the map does not know stays null (unknown, never 0). */
export function withAdded<T extends SprintFact>(facts: readonly T[], added: ReadonlyMap<number, number>): T[] {
  return facts.map((f) => (added.has(f.sprint) ? { ...f, added: added.get(f.sprint) as number } : f));
}

/** Which finished sprints are in the plan's own sprint numbering. `plan`: the sprint numbers the current schedule places work in; `known`: every other sprint number the plan has heard of
 *  (its sprint rows). A finished sprint is the plan's own when its number is not above the last sprint of the schedule, or when the finished and known sprints run on from that sprint to it
 *  without a gap (a plan that is late still counts the sprints the team closed after its last one). Any other sprint is numbered apart (`ST Sprint 1070` beside a plan of S7 to S13): it is
 *  another numbering, and its points are not this plan's pace. A plan that places nothing in a sprint has no numbering to compare with: `last` is null and nothing is left out. */
export function ownSprints(finished: readonly number[], plan: Iterable<number>, known: Iterable<number> = []): { own: Set<number>; other: number[]; last: number | null } {
  const used = [...plan].filter((n) => Number.isSafeInteger(n) && n >= 1);
  if (!used.length) return { own: new Set(finished), other: [], last: null };
  const last = Math.max(...used), seen = new Set([...known, ...finished]);
  let reach = last;
  while (seen.has(reach + 1)) reach++;
  const own = new Set(finished.filter((n) => n <= reach));
  return { own, other: finished.filter((n) => !own.has(n)).sort((a, b) => a - b), last };
}

/** The one line that says which finished sprints were left out as numbered apart (`other` of ownSprints, not empty) and how the owner counts one anyway. */
export function apartNote(other: readonly number[], last: number): string {
  const head = other.length === 1 ? `S${other[0]} is a finished sprint` : `${other.length} finished sprints (S${other[0]} to S${other[other.length - 1]}) are`;
  return `${head} numbered apart from this plan's sprints (its schedule ends at S${last}): not counted as its pace; \`plangraph status --velocity\` lists them, \`plangraph record history --tracker-sprint ID\` counts the ones you choose`;
}
