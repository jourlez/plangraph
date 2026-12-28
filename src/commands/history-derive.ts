// plangraph record history: derive history.jsonl rows (the forecast's input) for COMPLETED sprints from what the plan can prove: the fetched tracker
// sprints (story points per closed sprint) and the `flow done` events (a task counts in the sprint whose dates hold its done day). lib/sprint-history.ts
// holds the rules. A row says planned (end-of-sprint scope) and done, with its source; `added` is written only where two daily scope snapshots (cache/scope.jsonl) bracket the sprint.
// An existing row of a sprint is kept unless --overwrite; rows of other sprints are never touched. Dry run unless --write. Nothing is invented: a sprint
// with no story points gives no row, and the forecast still decides from n (completed sprints) whether it may answer.
import fs from 'node:fs';
import path from 'node:path';
import { closedStatuses } from '../../lib/frozen.ts';
import { readCapped } from '../../lib/jsonl.ts';
import { isoDay } from '../../lib/clock.ts';
import { syncSprintRows } from './sprint-rows.ts';
import { committedOf } from './review.ts';
import { apartNote, flowSprints, ownSprints, trackerSprints, withAdded } from '../../lib/sprint-history.ts';
import { addedBySprint, readScope } from '../../lib/scope.ts';
import type { HistorySource, SprintFact } from '../../lib/sprint-history.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import { taskFacts } from '../../lib/flow/rtm.ts';
import { CUR, MAX_DATA, modelFromDb, needBrain, precheckTargets, usage, writeState } from './shared.ts';
import { spErrors } from './integrations.ts';
import { newestObs, newestPerTicket, sprintWindowsOf } from './tracker-obs.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const round = (x: number): number => Math.round(x * 100) / 100;
const FILE = 'history.jsonl';

/** What ownSprints (lib/sprint-history.ts) compares a finished sprint with: the sprint numbers the current schedule places work in, and the numbers of the sprint rows.
 *  Without an index (`record history --from tracker` runs on the cache alone) no schedule can be read: nothing is placed, so ownSprints leaves nothing out. */
function planSprints(ctx: Ctx): { placed: number[]; known: number[] } {
  const nums = (sql: string): number[] => (ctx.db().all(sql) as Array<{ n: unknown }>).map((r) => r.n).filter((n): n is number => typeof n === 'number');
  try { return { placed: nums(`SELECT DISTINCT sprint AS n FROM schedule WHERE ${CUR}`), known: nums('SELECT n FROM sprint') }; } catch { return { placed: [], known: [] }; }
}

/** The history.jsonl rows numbered apart from the plan's own sprints (ownSprints) and the line about them (null: none). The file is the owner's, so the rows are counted; the line says what follows from that. */
export function heldApart(ctx: Ctx, sprints: readonly number[]): { other: number[]; line: string | null } {
  const p = planSprints(ctx), { other, last } = ownSprints(sprints, p.placed, p.known);
  if (!other.length) return { other, line: null };
  const rows = other.length === 1 ? `1 row (S${other[0]})` : `${other.length} rows (S${other[0]} to S${other[other.length - 1]})`;
  return { other, line: `history.jsonl holds ${rows} numbered apart from this plan's sprints (its schedule ends at S${last}): they are counted, because the file is yours; the sprint numbers of a forecast continue from them. Delete those lines when they are not sprints of this plan` };
}

/** Every sprint the plan can say something about, from the chosen sources (the tracker wins over flow for a sprint both know), plus what could not be used.
 *  The one place that decides whether a tracker sprint is a sprint of this plan: one numbered apart from the plan's own sprints (ownSprints) is left out and named in `apart`
 *  (the line is in `notes` too), so `record history`, the pace of the card, `check --pace`, the module forecast and the hint of `forecast` agree. `own`: the numbers of the finished
 *  tracker sprints that are the plan's, for a reader that sums a part of the tickets itself (moduleForecastFacts). `only` (--tracker-sprint) is the
 *  owner's own choice of tracker sprints and is never filtered. A flow sprint is a dated sprint row of the plan with the plan's own done events: the plan's own by construction. */
export function derivedSprints(ctx: Ctx, from: HistorySource | undefined, only?: ReadonlySet<string>): { facts: SprintFact[]; skipped: Array<{ sprint: number; why: string }>; notes: string[]; apart: string | null; own: ReadonlySet<number> } {
  const found = new Map<number, SprintFact>(), notes: string[] = [], idle: number[] = [];
  const clash: Array<{ sprint: number; why: string }> = [];
  let apart: string | null = null, own: ReadonlySet<number> = new Set();
  if (from !== 'flow') {
    const t = trackerSprints(newestPerTicket(newestObs(ctx)).map((o) => o.fields), closedStatuses(ctx.config()), only, sprintWindowsOf(ctx));
    const plan = only ? { placed: [], known: [] } : planSprints(ctx), o = ownSprints([...t.sprints.keys(), ...t.ambiguous.keys()], plan.placed, plan.known), other = new Set(o.other);
    own = o.own;
    if (o.other.length) { apart = apartNote(o.other, o.last as number); notes.push(apart); } // other is empty when the plan places nothing (last null)
    for (const [n, f] of t.sprints) if (!other.has(n)) found.set(n, f);
    for (const [n, g] of t.ambiguous) if (!other.has(n)) clash.push({ sprint: n, why: `the number of ${g.length} tracker sprints (${g.map((x) => x.id ?? 'no id').join(', ')}), not added together: choose with --tracker-sprint ID (repeat it for each sprint of this plan)` });
  }
  if (from !== 'tracker') {
    const model = modelFromDb(ctx), keys = [...model.tickets.keys()], events = readEvents(ctx.dir).map((e) => ({ ...e, evidence: Array.isArray(e.evidence) ? e.evidence.filter((s): s is string => typeof s === 'string') : [] }));
    const state = taskFacts(model, events as never, keys), lastDone = new Map<string, string>();
    for (const e of events) if (e.to === 'done' && e.at >= (lastDone.get(e.task) ?? '')) lastDone.set(e.task, e.at);
    const doneTasks = keys.filter((k) => state.get(k)?.state === 'done' && lastDone.has(k)).map((key) => ({ key, day: (lastDone.get(key) as string).slice(0, 10), sp: model.tickets.get(key)?.sp }));
    const placed = [...model.sched].filter(([, s]) => Number.isInteger(s.sprint)).map(([key, s]) => ({ key, sprint: s.sprint as number, sp: model.tickets.get(key)?.sp }));
    const windows = (ctx.db().all('SELECT n,"start" AS "start","end" AS "end" FROM sprint') as Array<{ n: number; start: unknown; end: unknown }>);
    const r = flowSprints(windows, doneTasks, placed, isoDay(ctx.now()));
    for (const [n, f] of r.sprints) if (!found.has(n)) found.set(n, f);
    idle.push(...r.idle.filter((n) => !found.has(n)));
    if (r.outside) notes.push(`${r.outside} closed task(s) fall outside every sprint's dates: not counted`);
    if (r.undated && r.sprints.size + doneTasks.length) notes.push(`${r.undated} sprint(s) have no start and end date: flow events cannot be placed in them`);
  }
  const clashed = new Set(clash.map((c) => c.sprint)); // a number several tracker sprints hold is never filled in from flow events either
  for (const n of clashed) found.delete(n);
  const all = [...found.values()].sort((a, b) => a.sprint - b.sprint);
  const skipped = [...all.filter((f) => !(f.planned > 0)).map((f) => ({ sprint: f.sprint, why: 'no story points' })), ...idle.filter((n) => !clashed.has(n)).map((sprint) => ({ sprint, why: 'no task was closed with flow done in it' })), ...clash].sort((a, b) => a.sprint - b.sprint);
  let rows: Array<{ n: number; start: unknown; end: unknown }> = [];
  try { rows = ctx.db().all('SELECT n,"start" AS "start","end" AS "end" FROM sprint') as typeof rows; } catch { /* no index: the tracker rows need no sprint windows, only the scope snapshots do */ }
  const windows = rows.filter((w): w is { n: number; start: string; end: string } => typeof w.start === 'string' && typeof w.end === 'string');
  return { facts: withAdded(all.filter((f) => f.planned > 0), addedBySprint(readScope(ctx.dir), windows)), skipped, notes, apart, own };
}

/** The line of a history.jsonl file naming a sprint, or null (a line that is not a record is left where it is). */
const sprintOf = (line: string): number | null => { try { const r = JSON.parse(line) as { sprint?: unknown }; return Number.isInteger(r?.sprint) ? r.sprint as number : null; } catch { return null; } };

/** The stored row's own values for the dry run (`planned 10, done 8`; a field the row lacks says so), so the owner sees what --overwrite would replace. */
const storedOf = (line: string): string => { const r = JSON.parse(line) as { planned?: unknown; done?: unknown }; return `planned ${String(r.planned)}, done ${String(r.done)}`; }; // the line is one the sprint match above already parsed

function recordHistory(ctx: Ctx, args: Args<{ write?: boolean; overwrite?: boolean; from?: string; 'tracker-sprint'?: string[] }>): number {
  const v = args.values, out = ctx.io.out;
  try {
    if (v.from !== undefined && v.from !== 'tracker' && v.from !== 'flow') throw usage('--from needs tracker or flow');
    const ids = (v['tracker-sprint'] ?? []).map(String);
    for (const id of ids) if (!/^\d{1,12}$/.test(id)) throw usage('--tracker-sprint needs a tracker sprint id (digits), as `status --velocity` prints it');
    needBrain(ctx);
    const file = path.join(ctx.dir, FILE);
    precheckTargets(ctx, [file]);
    const { facts, skipped, notes } = derivedSprints(ctx, v.from as HistorySource | undefined, ids.length ? new Set(ids) : undefined);
    const sr = syncSprintRows(ctx, Boolean(v.write)); if (sr) out(sr.line);
    for (const k of skipped) out(`S${k.sprint}: skipped, ${k.why}`);
    if (!facts.length) { out('no completed sprint to derive: run plangraph ingest fetch, or close tasks with plangraph flow done (flow events need sprints with start and end dates)'); for (const n of notes) out(n); return 1; }
    const lines = (fs.existsSync(file) ? readCapped(file, MAX_DATA) : '').split('\n').filter((l) => l.trim() !== ''), at = new Map<number, number>();
    lines.forEach((l, i) => { const n = sprintOf(l); if (n !== null) at.set(n, i); });
    const fresh: string[] = [];
    let written = 0, committedAny = false;
    for (const f of facts) {
      const c = committedOf(ctx, f.sprint), row = JSON.stringify({ sprint: f.sprint, planned: round(f.planned), done: round(f.done), source: f.source, ...(f.added !== null ? { added: round(Math.max(0, f.added)) } : {}), ...(c !== null ? { committed: round(c) } : {}) }), mine = at.get(f.sprint);
      if (c !== null) committedAny = true;
      const why = `${f.source}${f.doneUnsized ? `; ${f.doneUnsized} done ticket${f.doneUnsized === 1 ? '' : 's'} without points` : ''}`;
      if (mine !== undefined && !v.overwrite) { out(`S${f.sprint}: kept your row (stored ${storedOf(lines[mine] as string)}; --overwrite would write planned ${round(f.planned)}, done ${round(f.done)})`); continue; }
      out(`S${f.sprint}: planned ${round(f.planned)}, done ${round(f.done)}${c !== null ? `, committed ${round(c)}` : ''} (${why})`);
      if (mine !== undefined) lines[mine] = row; else fresh.push(row);
      written++;
    }
    for (const n of notes) out(n);
    out(facts.some((f) => f.added === null) ? 'planned is the scope the sprint ended with; added is written only where two daily scope snapshots (plangraph ingest fetch) bracket the sprint: the other rows understate carry-over and scope growth' : 'planned is the scope the sprint ended with; added is the net scope change between two daily scope snapshots');
    if (committedAny) out('committed is what the last schedule version on or before the sprint start placed in it; a sprint with no such version has none');
    if (!written) { out('nothing to write'); return 0; }
    if (!v.write) { out(`dry run: nothing written; add --write to write ${written} row(s) to ${FILE}`); return 0; }
    const next = [...lines, ...fresh].map((l) => ({ l, n: sprintOf(l) })).sort((a, b) => (a.n ?? -Infinity) - (b.n ?? -Infinity)); // by sprint; a line that is not a record stays first
    writeState(ctx, file, `${next.map((x) => x.l).join('\n')}\n`);
    out(`wrote ${written} row(s) to ${FILE}`);
  } catch (e) { spErrors(e); }
  return 0;
}

/** The add-only write of `record history --write`, for a command that has just refreshed the tracker data (`ingest source jira`): rows of sprints that have none are
 *  written, a row the owner wrote is kept, and nothing is printed. Returns the line that says how many rows were written, or null when none were or it could not run. */
export function writeDerivedHistory(ctx: Ctx): string | null {
  const lines: string[] = [];
  const quiet = Object.create(ctx, { io: { value: { ...ctx.io, out: (l: string) => { lines.push(l); } } } }) as Ctx; // `io` is read-only on the context: shadowed, not assigned
  try { recordHistory(quiet, { values: { write: true }, positionals: [] } as never); } catch { return null; }
  return lines.find((l) => /^wrote \d+ row/.test(l)) ?? null;
}

export const commands: CommandMap = {
  'record history': {
    run: recordHistory as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { write: { type: 'boolean' }, overwrite: { type: 'boolean' }, from: { type: 'string', missing: '--from needs tracker or flow' }, 'tracker-sprint': { type: 'string', multiple: true, missing: '--tracker-sprint needs a tracker sprint id' } },
    summary: 'derive history.jsonl rows (planned, done points) for completed sprints from the fetched tracker sprints and the flow done events, the forecast input; dry run unless --write; an existing sprint row is kept unless --overwrite; --from tracker|flow limits the source; --tracker-sprint ID (repeatable) keeps only those tracker sprints, for a number two boards share',
  },
};
