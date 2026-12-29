// The plan documents follow the schedule: after a command changed the current schedule, the Assignee and Sprint lines of every plan task whose slot changed are rewritten in its plan document
// (lib/plan-slots.ts), and a task that left the schedule loses both lines. Only a task that came from a plan document (key `sp:SLUG/ID`, a ref row naming its document) has such lines.
// `check` reports a task whose document and schedule disagree (PLAN_SLOT_MISMATCH): a document edited by hand and not read again, or a schedule written by an older plangraph.
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../lib/planstore.ts';
import { checkRepoPath } from '../../lib/gitsafe.ts';
import { assertInside, writeAtomicSafe } from '../../lib/fsafe.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { planSlugOf } from '../../lib/integrations/superpowers.ts';
import { setSlots, slotsOf } from '../../lib/plan-slots.ts';
import type { Slot } from '../../lib/plan-slots.ts';
import type { Ctx } from '../context.ts';

type Row = Record<string, unknown>;
const MAX_PLAN = 8 << 20;
const current = (rows: ReadonlyArray<Row>): Map<string, Slot> => new Map(rows.filter((r) => (r.version ?? 'current') === 'current' && typeof r.owner === 'string' && Number.isInteger(r.sprint)).map((r) => [String(r.key), { owner: r.owner as string, sprint: r.sprint as number }]));
const slugOf = (plan: string): string => { try { return planSlugOf(plan); } catch { return ''; } }; // a file name that cannot be a key: no key has an empty slug
/** The plan document (repository-relative) of each plan task, from the ref rows. A row may name other plans too (`record link plan`): only the entry whose file name and task make the key is the task's own,
 *  and a row without one has no document here. Of several such entries (a plan that was moved) the one that can be read counts; when that does not settle it, none does. Read before the schedule is written: records that cannot be read stop the command while nothing has changed. */
export function planOf(ctx: Ctx): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of openStore(ctx).readKind('ref', { defaults: false }) as Row[]) {
    const key = String(r.key), own = [...new Set((Array.isArray(r.plans) ? (r.plans as Array<{ plan?: unknown; task?: unknown } | null>) : []).flatMap((p) => (typeof p?.plan === 'string' && key === `sp:${slugOf(p.plan)}/${String(p.task)}` ? [p.plan] : [])))];
    const [plan, more] = own.length > 1 ? own.filter((p) => readPlan(ctx, p) !== null) : own;
    if (plan !== undefined && more === undefined) out.set(key, plan);
  }
  return out;
}
/** A plan document inside the repository, or null (gone, a link, outside through a linked folder, not a file, too large): the caller says so and goes on. `exact`: the text holds every byte of the
 *  file (valid UTF-8, a byte order mark included), so it can be written back; the text of another file is only good to read. */
function readPlan(ctx: Ctx, rel: string): { file: string; text: string; exact: boolean; mode: number } | null {
  try {
    const file = path.join(ctx.root, checkRepoPath(rel)); assertInside(ctx.root, file);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_PLAN) return null;
    const bytes = fs.readFileSync(file), at = { file, mode: st.mode & 0o777 };
    try { return { ...at, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), exact: true }; } catch { return { ...at, text: bytes.toString('utf8'), exact: false }; }
  } catch { return null; }
}
const taskId = (key: string): string => key.slice(key.indexOf('/') + 1);

/** Rewrites the plan documents for the tasks whose slot differs between two schedules (`before`, `after`: schedule rows of any version; only `current` counts; `plans`: planOf, read before the write). Returns the counts; a document
 *  that cannot be read or written is named in `skipped`, a task whose lines are left as they are in `refused`: neither stops the command (the schedule is already written). */
export function syncPlanSlots(ctx: Ctx, before: ReadonlyArray<Row>, after: ReadonlyArray<Row>, plans: ReadonlyMap<string, string>): { tasks: number; files: number; skipped: string[]; refused: string[] } {
  const was = current(before), now = current(after), keys = [...new Set([...was.keys(), ...now.keys()])].filter((k) => { const a = was.get(k), b = now.get(k); return a?.owner !== b?.owner || a?.sprint !== b?.sprint; });
  if (!keys.length) return { tasks: 0, files: 0, skipped: [], refused: [] };
  const byPlan = new Map<string, Map<string, Slot | null>>();
  for (const k of keys) { const p = plans.get(k); if (p !== undefined) (byPlan.get(p) ?? byPlan.set(p, new Map()).get(p) as Map<string, Slot | null>).set(taskId(k), now.get(k) ?? null); }
  let tasks = 0, files = 0; const skipped: string[] = [], refused: string[] = [];
  for (const [rel, slots] of byPlan) {
    const doc = readPlan(ctx, rel);
    if (doc === null || !doc.exact) { skipped.push(rel); continue; }
    try {
      const held = new Set(slotsOf(doc.text, rel).keys()), mine = new Map([...slots].filter(([id]) => held.has(id))); // a task the document no longer holds has no lines to follow
      const r = setSlots(doc.text, rel, mine);
      if (r.changed > 0) { writeAtomicSafe(doc.file, r.text, { root: ctx.root, mode: doc.mode, keepMode: true }); tasks += r.changed; files++; }
      for (const x of r.refused) refused.push(`${ident(keys.find((k) => plans.get(k) === rel && taskId(k) === x.id), 120)} (${x.why})`);
    } catch { skipped.push(rel); }
  }
  return { tasks, files, skipped, refused };
}
/** The line a schedule-changing command prints about the documents, or null when there is nothing to say. */
export function planSlotsLine(r: ReturnType<typeof syncPlanSlots>): string | null {
  if (!r.tasks && !r.skipped.length && !r.refused.length) return null;
  const n = (k: number, w: string): string => `${k} ${w}${k === 1 ? '' : 's'}`, some = (l: readonly string[]): string => `${l.slice(0, 3).join(', ')}${l.length > 3 ? ', ...' : ''}`;
  return [r.tasks ? `plan documents: owner and sprint lines of ${n(r.tasks, 'task')} updated in ${n(r.files, 'file')}` : 'plan documents: nothing updated',
    ...(r.skipped.length ? [`${n(r.skipped.length, 'file')} left as ${r.skipped.length === 1 ? 'it is' : 'they are'} (gone, not UTF-8 text, or not safe to rewrite): ${some(r.skipped.map((p) => oneLine(p, 120)))}`] : []),
    ...(r.refused.length ? [`${n(r.refused.length, 'task')} to edit by hand: ${some(r.refused)}`] : [])].join('; ');
}

/** Every plan task whose document states an owner or a sprint that the current schedule does not hold: one line each. Only what a line of the document states is judged: an owner or a sprint that
 *  came from `ingest plan --owner --sprint` has no line. A task the schedule does not hold is reported also when its own lines state only an owner or only a sprint; the `**Sprint:**` of the plan header
 *  supplies the sprint of a task that names its owner (that task states both), and a task with no slot line of its own is never reported. A finished task (`closed`) needs no slot: one the schedule does not hold is not reported. */
export function planSlotMismatches(ctx: Ctx, closed: (key: string) => boolean): string[] {
  const store = openStore(ctx), now = current(store.readKind('schedule', { defaults: false }) as Row[]), live = new Set((store.readKind('ticket', { defaults: false }) as Row[]).map((t) => String(t.key)));
  const byPlan = new Map<string, string[]>(); for (const [k, p] of planOf(ctx)) if (live.has(k)) (byPlan.get(p) ?? byPlan.set(p, []).get(p) as string[]).push(k);
  const out: string[] = [];
  for (const [rel, keys] of byPlan) {
    const doc = readPlan(ctx, rel); if (doc === null) continue; // a missing document is reported by check --stale
    let stated: ReturnType<typeof slotsOf>; try { stated = slotsOf(doc.text, rel); } catch { continue; } // a document that no longer parses is reported when it is read
    for (const k of keys.sort()) {
      const { owner, sprint } = stated.get(taskId(k)) ?? { owner: null, sprint: null }, s = now.get(k);
      const says = oneLine([...(owner === null ? [] : [owner]), ...(sprint === null ? [] : [`sprint ${sprint}`])].join(', '), 100);
      if (s === undefined) {
        if ((owner === null && sprint === null) || closed(k)) continue; // no slot line of its own (the header sprint alone places nothing), or finished work
        const half = owner === null || sprint === null, both = half ? `${owner ?? 'no owner'}, ${sprint === null ? 'no sprint' : `sprint ${sprint}`}` : says;
        out.push(`PLAN_SLOT_MISMATCH ${ident(k, 120)}: the plan document says ${oneLine(both, 100)}, the schedule does not hold the task; ${half ? 'write the missing line or take the other out, then ' : ''}read the document again (plangraph ingest plan ${oneLine(rel, 160)})`);
      } else if ((owner !== null && owner.toLowerCase() !== s.owner.toLowerCase()) || (sprint !== null && sprint !== s.sprint)) out.push(`PLAN_SLOT_MISMATCH ${ident(k, 120)}: the plan document says ${says}, the schedule says ${oneLine(s.owner, 80)}, sprint ${s.sprint}; ${owner === null ? `the document names no owner, so reading it again does not move the task: record the move (plangraph record repair ${ident(k, 120)} --sprint ${sprint} --reason TEXT)` : `read the document again to follow it (plangraph ingest plan ${oneLine(rel, 160)} --reassign) or record a move to rewrite it (plangraph record repair)`}`);
    }
  }
  return out;
}
