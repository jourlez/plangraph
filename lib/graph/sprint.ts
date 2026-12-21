// The sprint number a tracker sprint name ends with (`Sprint 3`, `Acme Sprint 12`, `Team - Sprint 3`); null for a blank name, no trailing number, or a number outside 1..1,000,000.
export function sprintNumber(name: string | null | undefined): number | null {
  const m = /(\d+)$/.exec(String(name ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000 ? n : null;
}

// One sprint, several boards. Two Jira boards can run the same two weeks under different names (`Sprint 9`, `Sprint 77`); the number in a name says nothing then. The dates do:
// tracker sprints whose windows are the same days are one sprint, and its number is the plan's sprint row with that window, else the lowest number among the names.
export interface SprintWindow { n: number; start: string; end: string }
const dayOf = (s: unknown): number | null => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '')); const t = m ? Date.parse(`${m[1]}T00:00:00Z`) : NaN; return Number.isFinite(t) ? Math.round(t / 86_400_000) : null; };

/** True when two windows are the same days: the days they share are at least 80 percent of the days either covers. */
export function sameWindow(a: { start: unknown; end: unknown }, b: { start: unknown; end: unknown }): boolean {
  const a0 = dayOf(a.start), a1 = dayOf(a.end), b0 = dayOf(b.start), b1 = dayOf(b.end);
  if (a0 === null || a1 === null || b0 === null || b1 === null || a1 < a0 || b1 < b0) return false;
  const shared = Math.min(a1, b1) - Math.max(a0, b0) + 1, union = Math.max(a1, b1) - Math.min(a0, b0) + 1;
  return shared > 0 && shared / union >= 0.8;
}

/** The windows that decide a sprint number: the plan's sprint rows that carry dates (they win), then each window the tracker shows that matches none of them, numbered by the lowest number among its sprint names. */
export function sprintWindows(planRows: ReadonlyArray<{ n: unknown; start?: unknown; end?: unknown }>, observed: Iterable<Record<string, unknown>>): SprintWindow[] {
  const out: SprintWindow[] = [];
  for (const r of planRows) if (typeof r.n === 'number' && dayOf(r.start) !== null && dayOf(r.end) !== null) out.push({ n: r.n, start: String(r.start).slice(0, 10), end: String(r.end).slice(0, 10) });
  const extra: SprintWindow[] = [];
  for (const f of observed) {
    const n = sprintNumber(typeof f.sprint_name === 'string' ? f.sprint_name : ''), start = f.sprint_start, end = f.sprint_end;
    if (n === null || dayOf(start) === null || dayOf(end) === null || out.some((w) => sameWindow(w, { start, end }))) continue;
    const hit = extra.find((w) => sameWindow(w, { start, end }));
    if (hit === undefined) extra.push({ n, start: String(start).slice(0, 10), end: String(end).slice(0, 10) });
    else if (n < hit.n) hit.n = n;
  }
  return [...out, ...extra];
}

/** The window a tracker sprint belongs to, as `start..end` of the matching window in `windows`; null when the tracker gave no days or no window matches. */
export function windowKeyOf(f: Record<string, unknown>, windows: readonly SprintWindow[]): string | null {
  if (dayOf(f.sprint_start) === null || dayOf(f.sprint_end) === null) return null;
  const w = windows.find((x) => sameWindow(x, { start: f.sprint_start, end: f.sprint_end }));
  return w === undefined ? null : `${w.start}..${w.end}`;
}

/** The plan sprint number of a tracker sprint: the window it shares days with when the tracker gave dates, else the number its name ends with. */
export function sprintNumberOf(f: Record<string, unknown>, windows: readonly SprintWindow[]): number | null {
  if (dayOf(f.sprint_start) !== null && dayOf(f.sprint_end) !== null) { const w = windows.find((x) => sameWindow(x, { start: f.sprint_start, end: f.sprint_end })); if (w !== undefined) return w.n; }
  return sprintNumber(typeof f.sprint_name === 'string' ? f.sprint_name : null);
}
