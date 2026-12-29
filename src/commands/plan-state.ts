// What `ingest plan` does with a task the plan text marks as out of the plan (`**Removed:**`, `**Cancelled:**`, `**Backlog:**`, `**Parked:**`): the task becomes a tombstone, exactly as
// `plangraph record drop` makes one (src/commands/drop.ts), so the index, the solver, verify and readiness never see it and its schedule slot is freed. A finished task is never dropped.
// A task removed as the same work as another (`**Removed:** Same work as KEY`, `Merged into sp:SLUG/ID`) hands its links to that task, or to the one that task was merged into: every task that needed it now
// needs the other one, and the links it held that no plan text states (recorded by hand or from the tracker) move too. A link that cannot move (it would close a loop, or the other task is not in the plan)
// stays, and `check` reports it (NEEDS_DROPPED). A task whose mark is gone from the text is restored with the slot its text states, else with the slot it had; the links that moved stay where they are and are listed. Which
// tombstones the text made, and the task each was merged into, are kept as meta rows (lib/plan-marks.ts), deleted when the task is live and unmarked: a tombstone made by `record drop` is never touched here.
// One transaction for refs, links, marks and tickets; then the schedule.
import { openStore } from '../../lib/planstore.ts';
import { buildModel } from '../../lib/model.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { withDerivedStatus } from '../../lib/status-derive.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { marksOf, mergeTarget, movedNote, withMarks } from '../../lib/plan-marks.ts';
import { flowMarks } from './flow-util.ts';
import { DROP_COLS, droppedRow, isCurrent, isDropped } from './drop.ts';
import { metaOf, writeScheduleText } from './schedule-write.ts';
import type { PlanState } from '../../lib/integrations/superpowers/common.ts';
import type { Ctx } from '../context.ts';

type Row = Record<string, unknown>;
const LABEL: Readonly<Record<PlanState['kind'], string>> = { removed: 'Removed', cancelled: 'Cancelled', parked: 'Backlog' };
/** `ignored`: marked tasks that stay in the plan, and why. `left`: the links moved by a merge whose mark is gone: they still name the task they moved to (`now`); `was` is the restored task, `stated` a link another plan's text states. */
export interface PlanStateResult { dropped: string[]; restored: string[]; moved: number; unmoved: number; ignored: Array<{ key: string; why: string }>; left: Array<{ consumer: string; producer: string; was: string; now: string | null; stated: boolean }> }

/** Applies the marks of one plan (`states`: the marked tasks; `restored`: tasks with a stored mark and none in the text; `stated`: the owner and the sprint the text states, by key). Writes nothing when nothing changes. */
export function applyPlanStates(ctx: Ctx, states: ReadonlyArray<{ key: string } & PlanState>, restored: readonly string[], stated: ReadonlyMap<string, { owner: string | null; sprint: number | null }>): PlanStateResult {
  const none: PlanStateResult = { dropped: [], restored: [], moved: 0, unmoved: 0, ignored: [], left: [] };
  if (!states.length && !restored.length) return none;
  const store = openStore(ctx), day = ctx.now().toISOString().slice(0, 10);
  const tickets = store.readKind('ticket', { defaults: false }) as Row[], refs = store.readKind('ref', { defaults: false }) as Row[], sched = store.readKind('schedule', { defaults: false }) as Row[], edges = store.readKind('edge', { defaults: false }) as Row[];
  const meta = store.readKind('meta', { defaults: false }) as Row[], marks = marksOf(meta), nextMarks = new Map(marks);
  const xrefs = store.readKind('xref', { defaults: false }) as Row[], tracked = new Map(xrefs.filter((x) => String(x.sys).split(':')[0] === 'jira').map((x) => [String(x.xid), String(x.id)]));
  const cur = new Map(sched.filter(isCurrent).map((r) => [String(r.key), r])), live = new Map(tickets.map((t) => [String(t.key), t])), byKey = new Map(refs.map((r) => [String(r.key), r]));
  const model = buildModel({ tickets: withDerivedStatus(ctx.dir, store, tickets as Array<Row & { key: string }>, closedStatuses(ctx.config())) as never, edges: edges as never, schedule: sched as never, config: ctx.config() });
  const flow = flowMarks(ctx, states.map((s) => s.key), model); // the model of the text: this run wrote the plan, so the index may be stale
  const nextRefs = new Map(byKey), gone = new Set<string>(), back: Row[] = [], slots: Row[] = [], into = new Map<string, string>(), { ignored, left } = none;
  const stored = (k: string): boolean => live.has(k) || isDropped(byKey.get(k) ?? {});
  for (const s of states) {
    const t = live.get(s.key), was = byKey.get(s.key), target = s.into === undefined ? undefined : stored(s.into) ? s.into : tracked.get(s.into);
    const reason = oneLine(`${LABEL[s.kind]}: ${s.reason}`, 300), mark = { kind: s.kind, ...(target !== undefined && target !== s.key && stored(target) ? { into: target } : {}) };
    if (t !== undefined) {
      if (isClosed(model, s.key) || flow.get(s.key)?.state === 'done') { nextMarks.delete(s.key); ignored.push({ key: s.key, why: 'the task is finished' }); continue; } // a finished task is never dropped: its mark is a note
      const text = JSON.stringify(t), slot = cur.get(s.key);
      if (text.length > 6000) { nextMarks.delete(s.key); ignored.push({ key: s.key, why: 'its row is too large to keep as a tombstone (over 6000 characters)' }); continue; } // too large to keep as a tombstone: it stays in the plan, as record drop refuses it
      nextRefs.set(s.key, { ...(was ?? { key: s.key }), state: 'dropped', dropped_at: day, dropped_reason: reason, dropped_row: text, ...(slot && typeof slot.owner === 'string' && Number.isInteger(slot.sprint) ? { dropped_owner: slot.owner, dropped_sprint: slot.sprint } : {}) });
      gone.add(s.key); nextMarks.set(s.key, mark);
    } else if (was !== undefined && isDropped(was) && marks.has(s.key)) { // already out: the reason and the task it was merged into follow the text
      if (was.dropped_reason !== reason) nextRefs.set(s.key, { ...was, dropped_reason: reason });
      nextMarks.set(s.key, mark);
    }
  }
  for (const key of restored) {
    if (live.has(key)) { nextMarks.delete(key); continue; } // brought back by hand: the old mark must not restore it after a later `record drop`
    const r = byKey.get(key), t = r === undefined ? null : droppedRow(r);
    if (r === undefined || t === null || !isDropped(r) || !marks.has(key)) continue;
    back.push(t); nextMarks.delete(key);
    const rest: Row = Object.fromEntries(Object.entries(r).filter(([k]) => !(DROP_COLS as readonly string[]).includes(k)));
    if (Object.keys(rest).length > 1) nextRefs.set(key, rest); else nextRefs.delete(key);
    const says = stated.get(key), owner = says?.owner ?? r.dropped_owner, sprint = says?.sprint ?? r.dropped_sprint; // what the user wrote wins: the schedule is copied into the document after this
    if (typeof owner === 'string' && Number.isInteger(sprint) && !cur.has(key)) slots.push({ version: 'current', key, owner, sprint });
  }
  // the merges, now that it is known which tasks this load takes out and brings back: a chain of merges ends on its last task, and one that ends on no live task moves nothing
  const returned = new Set(back.map((t) => String(t.key))), isLive = (k: string): boolean => returned.has(k) || (live.has(k) && !gone.has(k));
  for (const s of states) if (nextMarks.has(s.key) && !isLive(s.key)) { const to = mergeTarget(nextMarks, isLive, s.key); if (to !== null) into.set(s.key, to); }
  for (const key of returned) if (marks.get(key)?.into !== undefined) for (const e of edges) if (String(e.note ?? '').includes(`(was ${key})`)) left.push({ consumer: String(e.consumer), producer: String(e.producer), was: key, now: mergeTarget(marks, (k) => k !== key && isLive(k), key), stated: e.kind === 'sp_needs' });
  // links: what needed a merged task now needs the task it was merged into; a link that would close a loop, repeat a pair or point a task at itself is not moved
  const pair = (c: unknown, p: unknown): string => `${String(c)}\u0000${String(p)}`, have = new Set(edges.map((e) => pair(e.consumer, e.producer)));
  const needs = new Map<string, Set<string>>(), link = (c: string, p: string): void => { const set = needs.get(c) ?? new Set<string>(); set.add(p); needs.set(c, set); };
  for (const e of edges) link(String(e.consumer), String(e.producer));
  const reaches = (from: string, to: string): boolean => { const seen = new Set([from]), stack = [from]; while (stack.length) { const u = stack.pop() as string; if (u === to) return true; for (const p of needs.get(u) ?? []) if (!seen.has(p)) { seen.add(p); stack.push(p); } } return false; };
  let moved = 0, unmoved = 0;
  const nextEdges: Row[] = [];
  for (const e of edges) {
    const c = String(e.consumer), p = String(e.producer), toP = into.get(p), toC = e.kind === 'sp_needs' ? undefined : into.get(c); // a link a plan text states is read again from that text
    if (toP === undefined && toC === undefined) { nextEdges.push(e); continue; }
    const nc = toC ?? c, np = toP ?? p;
    if (nc === np || have.has(pair(nc, np))) { moved++; continue; } // the other task already holds it (or it would need itself): the old link just goes
    if (reaches(np, nc)) { unmoved++; nextEdges.push(e); continue; }
    have.add(pair(nc, np)); link(nc, np); moved++;
    nextEdges.push({ ...e, consumer: nc, producer: np, note: movedNote(String(e.note ?? ''), toP !== undefined ? p : c) });
  }
  const sameMarks = nextMarks.size === marks.size && [...nextMarks].every(([k, m]) => marks.get(k)?.kind === m.kind && marks.get(k)?.into === m.into);
  if (!gone.size && !back.length && !moved && sameMarks && [...nextRefs.keys()].every((k) => nextRefs.get(k) === byKey.get(k)) && nextRefs.size === byKey.size) return { ...none, unmoved }; // none holds the ignored marks
  const nextTickets = [...tickets.filter((t) => !gone.has(String(t.key))), ...back];
  store.writeChangedWithDelta([{ kind: 'ref', rows: [...nextRefs.values()] as never, old: refs as never }, { kind: 'edge', rows: nextEdges as never, old: edges as never }, { kind: 'meta', rows: withMarks(meta, nextMarks) as never, old: meta as never }], { kind: 'ticket', old: tickets as never, next: nextTickets as never }, { validate: true });
  if ([...gone].some((k) => cur.has(k)) || slots.length) writeScheduleText(ctx, [...sched.filter((r) => !(isCurrent(r) && gone.has(String(r.key)))), ...slots], metaOf(ctx, { reason: 'the plan text marks tasks as removed, cancelled or parked' }));
  return { ...none, dropped: [...gone], restored: [...returned], moved, unmoved };
}
