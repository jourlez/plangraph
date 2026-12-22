// lib/sprint-now.ts: which sprints are over, which one is current, and the dates of each. Pure: rows in, answers out; today is passed in.
import { closedSprintRow } from './graph/blockers.ts';
import { frozenTest } from './frozen.ts';
import { sprintNumber, sprintBoard } from './graph/sprint.ts';
import type { Model } from './model.ts';

export type SprintState = 'closed' | 'active' | 'future';
export interface SprintRow { n: number; state?: unknown; start?: unknown; end?: unknown; name?: unknown; boards?: unknown }
const SPRINT_LENGTH_DEFAULT = 14;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const stateOf = (x: unknown): SprintState | null => { const s = String(x ?? '').trim().toLowerCase(); return s === 'closed' || s === 'active' || s === 'future' ? s : null; };
const dayNum = (d: unknown): number | null => { if (typeof d !== 'string' || !DAY.test(d)) return null; const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? Math.round(t / 86400000) : null; };
const dayStr = (n: number): string => new Date(n * 86400000).toISOString().slice(0, 10);
const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

export function sprintLength(cfg: Record<string, unknown> | null | undefined): number {
  const v = cfg?.sprint_length_days;
  return whole(v) && v >= 1 && v <= 60 ? v : SPRINT_LENGTH_DEFAULT;
}

export function currentSprint(rows: readonly SprintRow[], today: string, cfg: Record<string, unknown> = {}): { n: number; source: 'active' | 'dates' | 'after-closed' | 'config' } | null {
  const ns = (keep: (r: SprintRow) => boolean): number[] => rows.filter((r) => whole(r.n) && keep(r)).map((r) => r.n).sort((a, b) => a - b);
  const active = ns((r) => stateOf(r.state) === 'active');
  if (active.length) return { n: active[0] as number, source: 'active' };
  const t = dayNum(today);
  const dated = t === null ? [] : ns((r) => { const a = dayNum(r.start), b = dayNum(r.end); return stateOf(r.state) !== 'closed' && a !== null && b !== null && a <= t && t <= b; });
  if (dated.length) return { n: dated[0] as number, source: 'dates' };
  const closed = ns((r) => stateOf(r.state) === 'closed');
  if (closed.length) return { n: (closed[closed.length - 1] as number) + 1, source: 'after-closed' };
  const c = cfg.current_sprint;
  return whole(c) && c >= 1 ? { n: c, source: 'config' } : null;
}

export function sprintDates(rows: readonly SprintRow[], n: number, len: number): { start: string; end: string; extrapolated: boolean; anchor: number | null } | null {
  const own = rows.find((r) => r.n === n), a = own ? dayNum(own.start) : null, b = own ? dayNum(own.end) : null;
  if (own && a !== null && b !== null) return { start: own.start as string, end: own.end as string, extrapolated: false, anchor: null };
  let anchor: SprintRow | null = null;
  for (const r of rows) if (whole(r.n) && r.n < n && dayNum(r.start) !== null && dayNum(r.end) !== null && (anchor === null || r.n > anchor.n)) anchor = r;
  if (!anchor) return null;
  const start = (dayNum(anchor.end) as number) + 1 + (n - anchor.n - 1) * len;
  return { start: dayStr(start), end: dayStr(start + len - 1), extrapolated: true, anchor: anchor.n };
}

const RANK: Record<SprintState, number> = { future: 1, closed: 2, active: 3 };
export function trackerSprintStates(fieldsOf: Iterable<Record<string, unknown>>, numberOf: (f: Record<string, unknown>) => number | null = (f) => sprintNumber(typeof f.sprint_name === 'string' ? f.sprint_name : '')): Map<number, { state: SprintState; id: string | null; boards?: Record<string, number> }> {
  const out = new Map<number, { state: SprintState; id: string | null; boards?: Record<string, number> }>();
  const clash = new Map<number, Set<string>>(), boards = new Map<number, Record<string, number>>(); // plan sprint -> the number each board gives it (ST 78 and SE 10 are plan sprint 10)
  for (const f of fieldsOf) {
    const n = numberOf(f), state = stateOf(f.sprint_state);
    if (n === null || state === null) continue;
    const nm = typeof f.sprint_name === 'string' ? f.sprint_name : '', bd = sprintBoard(nm), own = sprintNumber(nm);
    if (bd !== '' && own !== null) {
      const cur = boards.get(n) ?? {}, bad = clash.get(n) ?? new Set<string>(); clash.set(n, bad);
      if (!bad.has(bd)) { if (cur[bd] === undefined) boards.set(n, { ...cur, [bd]: own }); else if (cur[bd] !== own) { bad.add(bd); const { [bd]: _gone, ...rest } = cur; boards.set(n, rest); } } // one label, two numbers: not a board
    }
    const id = String(f.sprint ?? '').split(',').pop()?.trim() ?? '', cand = { state, id: /^\d{1,12}$/.test(id) ? id : null };
    const old = out.get(n), a = cand.id === null ? -1 : Number(cand.id), b = old === undefined ? -2 : old.id === null ? -1 : Number(old.id);
    if (old === undefined || a > b || (a === b && RANK[cand.state] > RANK[old.state])) out.set(n, cand);
  }
  // only a board whose number differs from the plan sprint's is worth a row entry: a name that already ends in the plan number resolves without one
  const differing = (k: number): Record<string, number> => Object.fromEntries(Object.entries(boards.get(k) ?? {}).filter(([, own]) => own !== k));
  return new Map([...out].sort((x, y) => x[0] - y[0]).map(([k, v]) => [k, Object.keys(differing(k)).length ? { ...v, boards: differing(k) } : v]));
}

export function mergeSprintRows(existing: readonly SprintRow[], seen: ReadonlyMap<number, { state: SprintState; boards?: Record<string, number> }>): { rows: SprintRow[]; added: number; changed: number } {
  const by = new Map(existing.filter((r) => whole(r.n)).map((r) => [r.n, r])), rows: SprintRow[] = [];
  let added = 0, changed = 0;
  for (const [n, s] of seen) {
    const old = by.get(n);
    const oldBoards = old && old.boards !== null && typeof old.boards === 'object' && !Array.isArray(old.boards) ? (old.boards as Record<string, number>) : {};
    const merged = { ...oldBoards, ...(s.boards ?? {}) }, boardsChanged = JSON.stringify(merged) !== JSON.stringify(oldBoards) && Object.keys(merged).length > 0;
    if (!old) { rows.push({ n, state: s.state, ...(boardsChanged ? { boards: merged } : {}) }); added++; }
    else if (stateOf(old.state) !== s.state || boardsChanged) { rows.push({ ...old, state: s.state, ...(boardsChanged ? { boards: merged } : {}) }); changed++; }
  }
  return { rows, added, changed };
}

export function carriedOver(model: Model): { keys: string[]; sp: number; sprints: number[] } {
  const frozen = frozenTest(model), keys: string[] = [], sprints = new Set<number>();
  let sp = 0;
  for (const [k, p] of model.sched) {
    if (!Number.isInteger(p.sprint) || !closedSprintRow(model, k, p.sprint as number, { frozen })) continue;
    keys.push(k); sprints.add(p.sprint as number);
    const x = model.tickets.get(k)?.sp; if (typeof x === 'number' && Number.isFinite(x)) sp += x;
  }
  return { keys: keys.sort(), sp, sprints: [...sprints].sort((a, b) => a - b) };
}
