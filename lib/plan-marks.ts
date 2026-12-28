// lib/plan-marks.ts: which dropped tasks the plan text took out of the plan, and the task each one was merged into. Kept as rows of the `meta` kind (k = `plan_state:<ticket key>`,
// v = JSON `{"kind": "removed" | "cancelled" | "parked", "into"?: KEY}`), so the tombstone of `record drop` keeps its six columns and an older reader sees nothing new. Pure.
const PREFIX = 'plan_state:';
export interface PlanMark { kind: string; into?: string }
type MetaRow = Record<string, unknown>;

/** The marks held by the meta rows, by ticket key. A row that is not a mark, or whose value is not the JSON above, is skipped. */
export function marksOf(meta: ReadonlyArray<MetaRow>): Map<string, PlanMark> {
  const out = new Map<string, PlanMark>();
  for (const r of meta) {
    if (typeof r.k !== 'string' || !r.k.startsWith(PREFIX) || typeof r.v !== 'string') continue;
    let v: unknown; try { v = JSON.parse(r.v); } catch { continue; }
    if (v === null || typeof v !== 'object' || typeof (v as PlanMark).kind !== 'string') continue;
    const into = (v as PlanMark).into;
    out.set(r.k.slice(PREFIX.length), { kind: (v as PlanMark).kind, ...(typeof into === 'string' && into !== '' ? { into } : {}) });
  }
  return out;
}
/** The meta rows with the marks replaced by `marks`; every other row is kept as it is. */
export function withMarks(meta: ReadonlyArray<MetaRow>, marks: ReadonlyMap<string, PlanMark>): MetaRow[] {
  const rest = meta.filter((r) => !(typeof r.k === 'string' && r.k.startsWith(PREFIX)));
  return [...rest, ...[...marks].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, m]) => ({ k: `${PREFIX}${key}`, v: JSON.stringify(m.into !== undefined ? { kind: m.kind, into: m.into } : { kind: m.kind }) }))];
}
