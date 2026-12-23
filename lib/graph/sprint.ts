// The sprint number a tracker sprint name ends with (`Sprint 3`, `Acme Sprint 12`, `Team - Sprint 3`); null for a blank name, no trailing number, or a number outside 1..1,000,000.
export function sprintNumber(name: string | null | undefined): number | null {
  const m = /(\d+)$/.exec(String(name ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000 ? n : null;
}

/** The state of sprint `n` (`closed`, `active` or `future`): its row's state when the row has one, else `future`. A sprint number the plan has no row for is ahead of the tracker, never closed (closed needs a row that says so). */
export function sprintStateOf(rows: ReadonlyArray<{ n: unknown; state?: unknown }>, n: number): 'closed' | 'active' | 'future' {
  const row = rows.find((r) => r.n === n), s = String(row?.state ?? '').trim().toLowerCase();
  return s === 'closed' || s === 'active' ? s : 'future';
}

/** The board a tracker sprint name belongs to: the words before the trailing number, lower-cased and trimmed of separators (`ST 78` and `ST-78` -> `st`, `Acme Sprint 12` -> `acme sprint`); '' for a bare number or no number. */
export function sprintBoard(name: string | null | undefined): string {
  const m = /^(.*?)[\s\-_#:]*\d+$/.exec(String(name ?? '').trim());
  return m ? (m[1] as string).trim().toLowerCase() : '';
}
/** One plan sprint: its number, its days, and the number each board gives it (`boards: { st: 78, se: 10 }`: the same weeks are ST 78 on one board and SE 10 on the other). */
export interface SprintWindow { n: number; start: string; end: string; boards?: Record<string, number> }
const boardOf = (name: unknown): { b: string; n: number } | null => { const n = sprintNumber(typeof name === 'string' ? name : ''), b = sprintBoard(typeof name === 'string' ? name : ''); return n !== null && b !== '' ? { b, n } : null; };
const dayOf = (s: unknown): number | null => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '')); const t = m ? Date.parse(`${m[1]}T00:00:00Z`) : NaN; return Number.isFinite(t) ? Math.round(t / 86_400_000) : null; };

/** True when two windows are the same days: the days they share are at least 80 percent of the days either covers. */
export function sameWindow(a: { start: unknown; end: unknown }, b: { start: unknown; end: unknown }): boolean {
  const a0 = dayOf(a.start), a1 = dayOf(a.end), b0 = dayOf(b.start), b1 = dayOf(b.end);
  if (a0 === null || a1 === null || b0 === null || b1 === null || a1 < a0 || b1 < b0) return false;
  const shared = Math.min(a1, b1) - Math.max(a0, b0) + 1, union = Math.max(a1, b1) - Math.min(a0, b0) + 1;
  return shared > 0 && shared / union >= 0.8;
}

/** The sprint an issue is in now, out of every sprint its field lists (the history): the active one, else the earliest future one, else the latest closed one.
 *  "Earlier" is by the start day, else the number in the name, else the id; the list's own order decides only when no entry has a known state (the last one). */
export function currentSprint<T extends { id?: unknown; name?: unknown; state?: unknown; start?: unknown }>(list: readonly T[]): T | undefined {
  const num = (s: T): number => sprintNumber(typeof s.name === 'string' ? s.name : null) ?? 0, id = (s: T): number => Number(String(s.id).replace(/^jira:/, '')) || 0;
  const order = (a: T, b: T): number => { const x = dayOf(a.start), y = dayOf(b.start); return (x !== null && y !== null ? x - y : 0) || num(a) - num(b) || id(a) - id(b); };
  const inState = (state: string): T[] => list.filter((s) => String(s.state).toLowerCase() === state).sort(order);
  return inState('active').at(-1) ?? inState('future')[0] ?? inState('closed').at(-1) ?? list.at(-1);
}

/** The windows that decide a sprint number: the plan's sprint rows that carry dates (they win), then each window the tracker shows that matches none of them, numbered by the lowest number among its sprint names. */
export function sprintWindows(planRows: ReadonlyArray<{ n: unknown; start?: unknown; end?: unknown; boards?: unknown }>, observed: Iterable<Record<string, unknown>>): SprintWindow[] {
  const out: SprintWindow[] = [];
  const boardsOf = (x: unknown): Record<string, number> | undefined => (x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, v]) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1)) as Record<string, number> : undefined);
  for (const r of planRows) {
    if (typeof r.n !== 'number') continue;
    const boards = boardsOf(r.boards), dated = dayOf(r.start) !== null && dayOf(r.end) !== null;
    if (dated) out.push({ n: r.n, start: String(r.start).slice(0, 10), end: String(r.end).slice(0, 10), ...(boards ? { boards } : {}) });
    else if (boards && Object.keys(boards).length) out.push({ n: r.n, start: '', end: '', boards }); // no days, but the boards' own numbers: a name still resolves
  }
  const extra: SprintWindow[] = [];
  const clash = new Map<SprintWindow, Set<string>>(); // a board label that gives one window two different numbers (`Sprint 9` and `Sprint 77`) names no board: its map entry is dropped
  const remember = (w: SprintWindow, bn: { b: string; n: number } | null): void => {
    if (!bn) return;
    const bad = clash.get(w) ?? new Set<string>(); clash.set(w, bad);
    if (bad.has(bn.b)) return;
    const have = w.boards?.[bn.b];
    if (have === undefined) w.boards = { ...(w.boards ?? {}), [bn.b]: bn.n };
    else if (have !== bn.n) { bad.add(bn.b); const { [bn.b]: _gone, ...rest } = w.boards as Record<string, number>; w.boards = rest; }
  };
  for (const f of observed) {
    const n = sprintNumber(typeof f.sprint_name === 'string' ? f.sprint_name : ''), start = f.sprint_start, end = f.sprint_end;
    if (n === null || dayOf(start) === null || dayOf(end) === null) continue;
    const bn = boardOf(f.sprint_name), planHit = out.find((w) => sameWindow(w, { start, end }));
    if (planHit !== undefined) { remember(planHit, bn); continue; } // the plan row's own number wins; the board's number is remembered next to it
    const hit = extra.find((w) => sameWindow(w, { start, end }));
    if (hit === undefined) { const w: SprintWindow = { n, start: String(start).slice(0, 10), end: String(end).slice(0, 10) }; extra.push(w); remember(w, bn); }
    else { if (n < hit.n) hit.n = n; remember(hit, bn); }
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
  const bn = boardOf(f.sprint_name); // no days: the number this board gives a plan sprint (`ST 78` is plan sprint 10 when a row says boards.st = 78), else the number in the name
  if (bn) { const w = windows.find((x) => x.boards?.[bn.b] === bn.n); if (w !== undefined) return w.n; }
  return sprintNumber(typeof f.sprint_name === 'string' ? f.sprint_name : null);
}
