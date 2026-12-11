// Percent done per product module, from the same closed-ticket facts as every other reader (lib/done.ts through the model). Pure: rows in, numbers out.
// Only leaf tickets count (an epic or a parent never double-counts its children); percent by points counts sized tickets only and says so when none is sized.
import { planEpics } from './flow/deps.ts';
import type { Model } from './model.ts';

export interface ProgressTicket { key: string; module: string; sp: number | null; done: boolean; leaf: boolean; sprint?: number | null }
export interface ModuleProgress { module: string; tickets: number; done: number; pctCount: number; pts: number; donePts: number; pctPts: number | null; unsized: number; unsizedPct: number; open: number; openPts: number }
export interface Progress { modules: ModuleProgress[]; total: ModuleProgress; unmapped: ModuleProgress | null }

const round1 = (x: number): number => Math.round(x * 10) / 10;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function tally(module: string, rows: readonly ProgressTicket[]): ModuleProgress {
  let done = 0, pts = 0, donePts = 0, unsized = 0, openPts = 0;
  for (const r of rows) {
    const sized = r.sp !== null;
    if (r.done) done++;
    if (sized) { pts += r.sp as number; if (r.done) donePts += r.sp as number; else openPts += r.sp as number; } else unsized++;
  }
  const n = rows.length;
  return { module, tickets: n, done, pctCount: n ? round1((100 * done) / n) : 0, pts, donePts, pctPts: pts > 0 ? round1((100 * donePts) / pts) : null, unsized, unsizedPct: n ? round1((100 * unsized) / n) : 0, open: n - done, openPts };
}

/** Percent per module over the leaf rows: modules by open points (most first, a tie: id), the project total over every leaf, and the leaves no module holds (module ''). */
export function progressByModule(rows: readonly ProgressTicket[]): Progress {
  const leaves = rows.filter((r) => r.leaf), by = new Map<string, ProgressTicket[]>();
  for (const r of leaves) by.set(r.module, [...(by.get(r.module) ?? []), r]);
  const modules = [...by].filter(([m]) => m !== '').map(([m, rs]) => tally(m, rs)).sort((a, b) => b.openPts - a.openPts || cmp(a.module, b.module));
  const unmapped = by.has('') ? tally('', by.get('') as ProgressTicket[]) : null;
  return { modules, total: tally('', leaves), unmapped };
}

/** Is a ticket a leaf: not a plan epic, not the `epic` of another ticket, and not the tracker parent of another (`parentKeys`, as plan keys). */
export function leafOf(model: Model, parentKeys: ReadonlySet<string>): (key: string) => boolean {
  const epics = planEpics(model), epicOf = new Set<string>();
  for (const t of model.tickets.values()) if (typeof t.epic === 'string' && t.epic !== '' && t.epic !== t.key) epicOf.add(t.epic);
  return (key) => model.tickets.has(key) && !epics.has(key) && !epicOf.has(key) && !parentKeys.has(key);
}

/** The modules that are behind plan: done points more than 10 percentage points of the module's points below the points scheduled before `current`. */
export function behindModules(rows: readonly ProgressTicket[], current: number): string[] {
  const by = new Map<string, { pts: number; done: number; due: number }>();
  for (const r of rows) {
    if (!r.leaf || r.module === '' || r.sp === null) continue;
    const m = by.get(r.module) ?? { pts: 0, done: 0, due: 0 };
    m.pts += r.sp;
    if (r.done) m.done += r.sp;
    if (typeof r.sprint === 'number' && r.sprint < current) m.due += r.sp;
    by.set(r.module, m);
  }
  return [...by].filter(([, m]) => m.pts > 0 && (m.due - m.done) / m.pts > 0.1).map(([id]) => id).sort(cmp);
}
