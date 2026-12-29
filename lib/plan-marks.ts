// lib/plan-marks.ts: which dropped tasks the plan text took out of the plan, and the task each one was merged into. Kept as rows of the `meta` kind (k = `plan_state:<ticket key>`,
// v = JSON `{"kind": "removed" | "cancelled" | "parked", "into"?: KEY}`), so the tombstone of `record drop` keeps its six columns and an older reader sees nothing new. Pure.
import { oneLine } from './sanitize.ts';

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
/** The live task the links of a dropped task go to: the task it was merged into, or, when that one was merged too, the one after it, to the end of the chain. Null when the chain ends on a task that is out of
 *  the plan, or runs in a circle. */
export function mergeTarget(marks: ReadonlyMap<string, { into?: string }>, isLive: (key: string) => boolean, key: string): string | null {
  const seen = new Set([key]);
  for (let k = marks.get(key)?.into; k !== undefined && !seen.has(k); k = marks.get(k)?.into) { if (isLive(k)) return k; seen.add(k); }
  return null;
}
/** The note of a link that was moved from `key` to the task it was merged into: ` (was KEY)` always fits, the text before it is cut. */
export const movedNote = (note: string, key: string, max = 120): string => { const tail = `(was ${key})`; return `${oneLine(note, Math.max(1, max - tail.length - 1))} ${tail}`.trim(); };
/** The marks after a key rename: the marked tasks and the tasks they were merged into; the same map when no mark names a renamed key. */
export function renameMarks(marks: ReadonlyMap<string, PlanMark>, map: ReadonlyMap<string, string>): ReadonlyMap<string, PlanMark> {
  if (![...marks].some(([k, m]) => map.has(k) || (m.into !== undefined && map.has(m.into)))) return marks;
  return new Map([...marks].map(([k, m]) => [map.get(k) ?? k, m.into === undefined ? m : { ...m, into: map.get(m.into) ?? m.into }]));
}
/** A link's note after a key rename: the `(was KEY)` that movedNote wrote names the new key. */
export const renameNote = (note: string, map: ReadonlyMap<string, string>): string => note.replace(/\(was ([^\s()]+)\)/g, (all, k: string) => (map.has(k) ? `(was ${map.get(k)})` : all));
/** The meta rows with the marks replaced by `marks`; every other row is kept as it is. */
export function withMarks(meta: ReadonlyArray<MetaRow>, marks: ReadonlyMap<string, PlanMark>): MetaRow[] {
  const rest = meta.filter((r) => !(typeof r.k === 'string' && r.k.startsWith(PREFIX)));
  return [...rest, ...[...marks].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, m]) => ({ k: `${PREFIX}${key}`, v: JSON.stringify(m.into !== undefined ? { kind: m.kind, into: m.into } : { kind: m.kind }) }))];
}
