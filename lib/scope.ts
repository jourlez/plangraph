// Scope snapshots: one row per day in cache/scope.jsonl (points open, done and in total over the plan's tasks), the net points added to the plan
// between two snapshots (the `added` of a sprint) and the growth series the forecast resamples. Pure except readScope and writeScope.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped, parseJsonl } from './jsonl.ts';
import { writeAtomicSafe } from './fsafe.ts';
import { canonFile } from './store.ts';

export interface ScopeRow { at: string; open_pts: number; done_pts: number; total_pts: number; open_n: number; done_n: number; unsized_n: number; src: string }
export interface BurnUp { dates: string[]; scope: number[]; done: number[] }
/** A sprint with both dates (YYYY-MM-DD). */
export interface ScopeWindow { n: number; start: string; end: string }

export const MAX_SCOPE_ROWS = 800;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COLS = ['at', 'open_pts', 'done_pts', 'total_pts', 'open_n', 'done_n', 'unsized_n', 'src'];
const pts = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** One day's row over `tasks` (not epics): points of open and done tasks, and the open tasks that carry no points. */
export function snapshotRow(at: string, src: string, tasks: ReadonlyArray<{ sp: unknown; done: boolean }>): ScopeRow {
  const r: ScopeRow = { at, open_pts: 0, done_pts: 0, total_pts: 0, open_n: 0, done_n: 0, unsized_n: 0, src };
  for (const t of tasks) {
    const p = pts(t.sp);
    if (t.done) { r.done_n++; r.done_pts += p ?? 0; } else { r.open_n++; r.open_pts += p ?? 0; if (p === null) r.unsized_n++; }
    r.total_pts += p ?? 0;
  }
  return r;
}

/** `rows` with `row` in it: the same `at` is replaced, the result is sorted by `at` and keeps the newest MAX_SCOPE_ROWS. */
export function upsertScope(rows: readonly ScopeRow[], row: ScopeRow): ScopeRow[] {
  const all = [...rows.filter((r) => r.at !== row.at), row].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return all.slice(Math.max(0, all.length - MAX_SCOPE_ROWS));
}

/** The last snapshot on or before `day`, or null. */
const lastOnOrBefore = (rows: readonly ScopeRow[], day: string): ScopeRow | null => {
  let hit: ScopeRow | null = null;
  for (const r of rows) if (r.at <= day) hit = r; else break;
  return hit;
};

/** Net points added per sprint: total_pts at the last snapshot on or before the end minus the one on or before the start. A sprint needs a snapshot on or before both
 *  dates and the two must be different days, else it is absent (unknown), never 0. */
export function addedBySprint(rows: readonly ScopeRow[], windows: readonly ScopeWindow[]): Map<number, number> {
  const sorted = [...rows].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), out = new Map<number, number>();
  for (const w of windows) {
    if (!DAY.test(w.start) || !DAY.test(w.end)) continue;
    const a = lastOnOrBefore(sorted, w.start), b = lastOnOrBefore(sorted, w.end);
    if (a && b && a.at !== b.at) out.set(w.n, b.total_pts - a.total_pts);
  }
  return out;
}

/** The measured additions in sprint order; a net shrink counts as 0 (removing scope does not speed delivery). */
export function growthSeries(rows: readonly ScopeRow[], windows: readonly ScopeWindow[]): number[] {
  const m = addedBySprint(rows, windows);
  return [...m].sort((a, b) => a[0] - b[0]).map(([, v]) => Math.max(0, v));
}

export function burnUp(rows: readonly ScopeRow[]): BurnUp {
  return { dates: rows.map((r) => r.at), scope: rows.map((r) => r.total_pts), done: rows.map((r) => r.done_pts) };
}

const median = (a: readonly number[]): number => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2; };
const num = (x: number): string => String(Math.round(x * 10) / 10);
/** The forecast's scope line: the growth the Monte Carlo resamples, or the honest statement that it does not (fewer than `needed` measured sprints). */
export function scopeLine(growth: readonly number[], needed = 3): string {
  return growth.length >= needed ? `scope: +${num(median(growth))} pts per sprint (median of ${growth.length} measured, net)` : `scope: growth not modelled (${growth.length} measured sprints, ${needed} needed)`;
}
/** The burn-up line: scope and done points from the first to the last snapshot, or what is missing. */
export function burnUpLine(rows: readonly ScopeRow[]): string {
  if (rows.length < 2) return `burn-up: needs 2 daily scope snapshots (have ${rows.length}); each plangraph ingest fetch adds one`;
  const b = burnUp(rows), last = rows.length - 1;
  return `burn-up: scope ${num(b.scope[0] as number)} to ${num(b.scope[last] as number)} pts, done ${num(b.done[0] as number)} to ${num(b.done[last] as number)} pts (${b.dates[0]} to ${b.dates[last]}, ${rows.length} snapshots)`;
}

const FILE = 'scope.jsonl';
const bad = (r: Record<string, unknown>): string | null => (typeof r.at !== 'string' || !DAY.test(r.at) ? 'at must be YYYY-MM-DD' : ['open_pts', 'done_pts', 'total_pts', 'open_n', 'done_n', 'unsized_n'].some((k) => pts(r[k]) === null) ? 'counts must be numbers >= 0' : null);
/** The rows of `<plan dir>/cache/scope.jsonl` (sorted); [] when the file is absent. A damaged file throws. */
export function readScope(dir: string): ScopeRow[] {
  const f = path.join(dir, 'cache', FILE);
  if (!fs.existsSync(f)) return [];
  const rows = parseJsonl(readCapped(f, 4 * 1024 * 1024, { follow: false }), `cache/${FILE}`, { validate: bad }) as unknown as ScopeRow[];
  return [...rows].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
/** Writes the rows (mode 0600, canonical order) to `<plan dir>/cache/scope.jsonl`. */
export function writeScope(dir: string, root: string, rows: readonly ScopeRow[]): void {
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  writeAtomicSafe(path.join(cache, FILE), canonFile([...rows] as never, { order: COLS, id: (r: Record<string, unknown>) => String(r.at) }), { root, mode: 0o600 });
}
