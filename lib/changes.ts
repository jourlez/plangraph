// lib/changes.ts: what a re-plan changed. Pure: plain rows in, counts and lists out. diffSchedules is the one comparison of two schedules;
// `maintain schedule`, `record repair`, `record drop` and `status --changes` all print from it.
import type { Model, Placement } from './model.ts';
import type { ScheduleHeader } from './store2/batches.ts';

interface Slot { owner: string; sprint: number }
/** One placed ticket of a schedule; sp is the ticket's points when the caller has them (perOwner sums it, absent counts 0). */
export interface SlotRow { key: string; owner: string; sprint: number; sp?: number }
export interface ScheduleDiff {
  added: string[]; removed: string[];
  moved: Array<{ key: string; from: Slot; to: Slot }>;
  endBefore: number; endAfter: number;
  perOwner: Record<string, { before: number; after: number }>;
}
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const end = (rows: readonly SlotRow[]): number => rows.reduce((m, r) => Math.max(m, r.sprint), 0);

export function diffSchedules(a: readonly SlotRow[], b: readonly SlotRow[]): ScheduleDiff {
  const ma = new Map(a.map((r) => [r.key, r])), mb = new Map(b.map((r) => [r.key, r]));
  const added = [...mb.keys()].filter((k) => !ma.has(k)).sort(cmp), removed = [...ma.keys()].filter((k) => !mb.has(k)).sort(cmp);
  const moved: ScheduleDiff['moved'] = [];
  for (const k of [...ma.keys()].filter((x) => mb.has(x)).sort(cmp)) {
    const x = ma.get(k) as SlotRow, y = mb.get(k) as SlotRow;
    if (x.owner !== y.owner || x.sprint !== y.sprint) moved.push({ key: k, from: { owner: x.owner, sprint: x.sprint }, to: { owner: y.owner, sprint: y.sprint } });
  }
  const per = new Map<string, { before: number; after: number }>();
  for (const [rows, side] of [[a, 'before'], [b, 'after']] as const) for (const r of rows) { const c = per.get(r.owner) ?? { before: 0, after: 0 }; c[side] += r.sp ?? 0; per.set(r.owner, c); }
  const perOwner: ScheduleDiff['perOwner'] = {};
  for (const o of [...per.keys()].sort(cmp)) perOwner[o] = per.get(o) as { before: number; after: number };
  return { added, removed, moved, endBefore: end(a), endAfter: end(b), perOwner };
}

export interface MovedCounts { sprint: number; owner: number; later: number }
export const movedCounts = (d: ScheduleDiff): MovedCounts => ({
  sprint: d.moved.filter((m) => m.from.sprint !== m.to.sprint).length,
  owner: d.moved.filter((m) => m.from.owner !== m.to.owner).length,
  later: d.moved.filter((m) => m.to.sprint > m.from.sprint).length,
});

/** The placed rows of a schedule map (non-empty owner, whole sprint), with each ticket's points. */
export function slotRowsOf(model: Pick<Model, 'tickets'>, sched: ReadonlyMap<string, Placement>): SlotRow[] {
  const out: SlotRow[] = [];
  for (const [key, p] of sched) {
    if (typeof p.owner !== 'string' || p.owner === '' || !Number.isInteger(p.sprint)) continue;
    const sp = model.tickets.get(key)?.sp;
    out.push({ key, owner: p.owner, sprint: p.sprint as number, ...(typeof sp === 'number' && Number.isFinite(sp) ? { sp } : {}) });
  }
  return out;
}

export interface VersionInfo { name: string; at: string; by: string; reason: string; parent: string }

/** Every named version, oldest first, `current` last: the chain current -> parent -> parent ... reversed; names outside the chain first, ascending. */
export function versionList(names: readonly string[], headers: readonly ScheduleHeader[]): VersionInfo[] {
  const hb = new Map(headers.map((h) => [h.name, h])), have = new Set(names), chain: string[] = [], seen = new Set<string>();
  for (let n: string | undefined = have.has('current') ? 'current' : undefined; n !== undefined && have.has(n) && !seen.has(n); n = hb.get(n)?.parent || undefined) { chain.push(n); seen.add(n); }
  const rest = [...have].filter((n) => !seen.has(n)).sort(cmp);
  return [...rest, ...chain.reverse()].map((name) => { const h = hb.get(name); return { name, at: h?.at ?? '', by: h?.by ?? '', reason: h?.reason ?? '', parent: h?.parent ?? '' }; });
}

export function pickBaseline(list: readonly VersionInfo[], since?: string): { name: string } | { error: string } {
  if (since === undefined) {
    const p = list.find((v) => v.name === 'current')?.parent;
    return p && list.some((v) => v.name === p) ? { name: p } : { error: 'no earlier schedule version is recorded for the current plan: name a baseline with --since NAME (status --versions lists them)' };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    let best: VersionInfo | null = null;
    for (const v of list) if (v.at !== '' && v.at.slice(0, 10) <= since && (best === null || v.at >= best.at)) best = v;
    return best ? { name: best.name } : { error: `no schedule version is dated on or before ${since} (status --versions lists them)` };
  }
  return list.some((v) => v.name === since) ? { name: since } : { error: 'no schedule version has that name (status --versions lists them)' };
}

const byHeaderName = (a: ScheduleHeader, b: ScheduleHeader): number => (a.name === 'current' ? -1 : b.name === 'current' ? 1 : cmp(a.name, b.name));
export function nextHeaders(old: readonly ScheduleHeader[], names: ReadonlySet<string>, meta: { archive?: string; reason?: string; by: string; at: string }): ScheduleHeader[] {
  const out = new Map<string, ScheduleHeader>(), prev = old.find((h) => h.name === 'current');
  const blank = (name: string): ScheduleHeader => ({ k: 'version', name, at: '', by: '', reason: '', parent: '' });
  if (meta.archive !== undefined) {
    for (const h of old) if (h.name !== 'current') out.set(h.name, h);
    out.set(meta.archive, prev ? { ...prev, name: meta.archive } : blank(meta.archive));
    out.set('current', { k: 'version', name: 'current', at: meta.at, by: meta.by, reason: meta.reason ?? '', parent: meta.archive });
  } else {
    for (const h of old) out.set(h.name, h);
    out.set('current', { k: 'version', name: 'current', at: meta.at, by: meta.by, reason: meta.reason ?? prev?.reason ?? '', parent: prev?.parent ?? '' });
  }
  return [...out.values()].filter((h) => names.has(h.name)).sort(byHeaderName);
}
