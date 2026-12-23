// lib/due.ts: the sprint a task with a due date must be planned by (bin/plangraph-solve due_sprint is the same rule).
export interface DatedSprint { n: number; start?: unknown; end?: unknown }
const DAY = 86_400_000, at = (d: unknown): number => (typeof d === 'string' ? Date.parse(`${d.slice(0, 10)}T00:00:00Z`) : NaN);

/** The last sprint that starts on or before `due`; a day past the last dated sprint counts on in sprints of `len` days; a day before the first
 * sprint is that first sprint (it is already late). null when no sprint carries dates. */
export function dueSprint(due: string, sprints: readonly DatedSprint[], len: number): number | null {
  const d = at(due), dated = sprints.filter((s) => Number.isFinite(at(s.start)) && Number.isFinite(at(s.end))).sort((a, b) => a.n - b.n);
  const first = dated[0], last = dated[dated.length - 1];
  if (!first || !last || !Number.isFinite(d)) return null;
  if (d > at(last.end)) return last.n + Math.floor((d - at(last.end) - DAY) / (len * DAY)) + 1;
  return dated.filter((s) => at(s.start) <= d).pop()?.n ?? first.n;
}
