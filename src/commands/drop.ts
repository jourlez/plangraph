// plangraph record drop KEY|EPIC --reason TEXT [--dry-run] [--by WHO]  and  record drop KEY|EPIC --undo [--reason TEXT]: remove scope from the plan without breaking the graph.
// A dropped ticket becomes a tombstone (see the task text): its ticket row leaves the `tickets` kind, its node file keeps its links and xrefs, and its `ref` row records
// state, day, reason, the removed row and the slot. The index, the solver input, verify, readiness and capacity then never see it. Done tickets are never dropped.
// A key that has no ticket row but xrefs or links (its task left the plan document) gets a tombstone with no `dropped_row`, so those rows name a node again; --undo only takes it away.
// Run `plangraph maintain build` after it: the text changed, the index did not.
import { openStore } from '../../lib/planstore.ts';
import { marksOf, mergeTarget, withMarks } from '../../lib/plan-marks.ts';
import { buildModel } from '../../lib/model.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { withDerivedStatus } from '../../lib/status-derive.ts';
import { fenceInline, ident, oneLine } from '../../lib/sanitize.ts';
import { PlangraphError } from '../errors.ts';
import { dataError, needBrain, usage } from './shared.ts';
import { flowMarks } from './flow-util.ts';
import { metaOf, writeScheduleText } from './schedule-write.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Row = Record<string, unknown>;
/** The columns a tombstone adds to a ref row. */
export const DROP_COLS = ['state', 'dropped_at', 'dropped_reason', 'dropped_owner', 'dropped_sprint', 'dropped_row'] as const;
const COLS = DROP_COLS;
export const isDropped = (r: Row): boolean => r.state === 'dropped';
export const isCurrent = (r: Row): boolean => (r.version ?? 'current') === 'current';
const current = isCurrent;
/** Every key a rename moves: the tickets of the plan and the tasks that are out of it. */
export const storedKeys = (store: ReturnType<typeof openStore>): string[] => [...new Set([...store.readKind('ticket', { defaults: false }) as Row[], ...(store.readKind('ref', { defaults: false }) as Row[]).filter(isDropped)].map((r) => String(r.key)))];
export const droppedRow = (r: Row): Row | null => { try { const t = JSON.parse(String(r.dropped_row)) as unknown; return t !== null && typeof t === 'object' && (t as Row).key === r.key ? t as Row : null; } catch { return null; } };

/** `dropped 2026-12-09: <fenced reason> (...)` for a key that is a tombstone, else null; used by `ticket KEY` for a key that is not in the plan. */
export function droppedNote(ctx: Ctx, key: string): string | null {
  const store = openStore(ctx), gone = new Map((store.readKind('ref', { defaults: false }) as Row[]).filter(isDropped).map((x) => [String(x.key), x])), r = gone.get(key), marks = r ? marksOf(store.readKind('meta', { defaults: false }) as Row[]) : new Map<string, never>(), into = mergeTarget(marks, (k) => !gone.has(k), key);
  if (r && marks.has(key)) return `dropped ${oneLine(r.dropped_at, 20)}: ${fenceInline(r.dropped_reason, 80)}${into !== null ? `, its links moved to ${ident(into, 120)}` : ''} (the plan file marks it: remove that line and run plangraph ingest plan to restore it)`;
  return r ? `dropped ${oneLine(r.dropped_at, 20)}: ${fenceInline(r.dropped_reason, 80)} (plangraph record drop ${oneLine(key, 120)} --undo restores it)` : null;
}

/** The meta write that forgets the plan-text marks of `keys`, or none when they have no mark: a task dropped or brought back by hand is no longer the plan text's, so a later `ingest plan` neither restores nor forgets it. */
function forgetMarks(store: ReturnType<typeof openStore>, keys: Iterable<string>): Array<{ kind: 'meta'; rows: never; old: never }> {
  const meta = store.readKind('meta', { defaults: false }) as Row[], marks = marksOf(meta), n = marks.size;
  for (const k of keys) marks.delete(k);
  return marks.size === n ? [] : [{ kind: 'meta', rows: withMarks(meta, marks) as never, old: meta as never }];
}

function recordDrop(ctx: Ctx, args: Args<{ reason?: string; 'dry-run'?: boolean; undo?: boolean; by?: string }>): number {
  needBrain(ctx);
  const v = args.values, key = args.positionals[0] as string, out = ctx.io.out, store = openStore(ctx);
  if (key.length > 200) throw usage('record drop needs a ticket or epic key of at most 200 characters');
  if (v.undo && v['dry-run']) throw usage('--undo and --dry-run do not go together');
  const meta = metaOf(ctx, { reason: v.reason ?? (v.undo ? `undo drop ${oneLine(key, 100)}` : undefined), by: v.by });
  if (!v.undo && meta.reason === undefined) throw usage('record drop needs --reason TEXT');
  const tickets = store.readKind('ticket', { defaults: false }) as Row[], refs = store.readKind('ref', { defaults: false }) as Row[], sched = store.readKind('schedule', { defaults: false }) as Row[];
  const cur = new Map(sched.filter(current).map((r) => [String(r.key), r]));
  const day = ctx.now().toISOString().slice(0, 10);

  if (v.undo) {
    const tombs = refs.filter((r) => isDropped(r) && (r.key === key || droppedRow(r)?.epic === key));
    if (!tombs.length) { out(`nothing to restore: ${ident(key, 120)} is not dropped`); return 1; }
    const live = new Set(tickets.map((t) => String(t.key))), back: Row[] = [], slots: Row[] = [], nextRefs = refs.filter((r) => !tombs.includes(r));
    const bare: string[] = []; // tombstones of a key that had no ticket
    for (const r of tombs) {
      const t = droppedRow(r); if (live.has(String(r.key)) || (!t && r.dropped_row !== undefined)) continue;
      if (t) back.push(t); else bare.push(String(r.key));
      const rest: Row = Object.fromEntries(Object.entries(r).filter(([k]) => !(COLS as readonly string[]).includes(k)));
      if (Object.keys(rest).length > 1) nextRefs.push(rest); // the ref row had columns of its own (plans, files, ...): they stay
      if (typeof r.dropped_owner === 'string' && Number.isInteger(r.dropped_sprint) && !cur.has(String(r.key))) slots.push({ version: 'current', key: r.key, owner: r.dropped_owner, sprint: r.dropped_sprint });
    }
    store.writeChangedWithDelta([{ kind: 'ref', rows: nextRefs as never, old: refs as never }, ...forgetMarks(store, back.map((t) => String(t.key)))], { kind: 'ticket', old: tickets as never, next: [...tickets, ...back] as never }, { validate: true });
    if (slots.length) writeScheduleText(ctx, [...sched, ...slots], meta);
    const keys = [...back.map((t) => t.key), ...bare];
    out(`restored ${keys.length}`); out('run plangraph maintain build: the index must follow the text');
    ctx.io.data?.({ restored: keys.length, keys: keys.slice(0, 50).map((k) => oneLine(k, 120)) }, { next: [] });
    return keys.length ? 0 : 1;
  }

  const members = tickets.filter((t) => t.epic === key), epicRow = tickets.find((t) => t.key === key);
  const names = (kind: 'xref' | 'link'): Row[] => store.readKind(kind, { defaults: false }) as Row[]; // a key with no ticket can still be named
  const bare = !members.length && !epicRow && !refs.some((r) => r.key === key && isDropped(r)) && (names('xref').some((x) => x.type === 'ticket' && x.id === key) || names('link').some((l) => (l.from_type === 'ticket' && l.from === key) || (l.to_type === 'ticket' && l.to === key)));
  if (!members.length && !epicRow && !bare) throw new PlangraphError('DATA', `unknown ticket or epic ${oneLine(key, 80)}`, { hint: 'plangraph status lists the epics' });
  const pool = members.length ? members : [epicRow ?? { key }], model = buildModel({ tickets: withDerivedStatus(ctx.dir, store, tickets as Array<Row & { key: string }>, closedStatuses(ctx.config())) as never, // format 6: the status is derived, so "done" is read from the derived value, never from the stored row
    schedule: sched as never, config: ctx.config() }), flow = flowMarks(ctx, pool.map((t) => String(t.key)));
  const targets = pool.filter((t) => !(isClosed(model, String(t.key)) || flow.get(String(t.key))?.state === 'done')), kept = pool.length - targets.length;
  const withEpic = members.length && epicRow && targets.length && !kept ? [...targets, epicRow] : targets;
  const tail = withEpic.length > targets.length ? ' (and the epic ticket)' : '';
  if (v['dry-run']) { out(`would drop ${targets.length}, keep ${kept} done${tail}`); out('(dry run: nothing written; drop --dry-run to apply)'); return targets.length ? 0 : 1; }
  if (!targets.length) { out(`dropped 0, kept ${kept} done`); return 1; }

  const byKey = new Map(refs.map((r) => [String(r.key), r])), nextRefs = new Map(byKey), gone = new Set(withEpic.map((t) => String(t.key)));
  for (const t of withEpic) {
    const text = bare ? '' : JSON.stringify(t), s = cur.get(String(t.key));
    if (text.length > 6000) throw dataError(`ticket ${oneLine(t.key, 80)} is too large to keep as a tombstone (over 6000 characters)`);
    nextRefs.set(String(t.key), { ...(byKey.get(String(t.key)) ?? { key: t.key }), state: 'dropped', dropped_at: day, dropped_reason: meta.reason, ...(bare ? {} : { dropped_row: text }), ...(s && typeof s.owner === 'string' && Number.isInteger(s.sprint) ? { dropped_owner: s.owner, dropped_sprint: s.sprint } : {}) });
  }
  // the ref rows and the ticket delta are written in ONE transaction (writeChangedWithDelta), so a crash leaves either the old plan or the new one
  store.writeChangedWithDelta([{ kind: 'ref', rows: [...nextRefs.values()] as never, old: refs as never }, ...forgetMarks(store, gone)], { kind: 'ticket', old: tickets as never, next: tickets.filter((t) => !gone.has(String(t.key))) as never }, { validate: true });
  if ([...gone].some((k) => cur.has(k))) { // the plan as it was stays as an archive; the dropped keys leave `current`
    const names = new Set(sched.map((r) => String(r.version ?? 'current')));
    let archive = `before-drop-${day}`; for (let i = 2; names.has(archive); i++) archive = `before-drop-${day}-${i}`;
    writeScheduleText(ctx, [...sched.filter((r) => !(current(r) && gone.has(String(r.key)))), ...sched.filter(current).map((r) => ({ ...r, version: archive }))], { ...meta, archive });
  }
  out(`dropped ${targets.length}, kept ${kept} done${tail}`); out('run plangraph maintain build: the index must follow the text');
  ctx.io.data?.({ dropped: targets.length, kept, epic_ticket: withEpic.length > targets.length, keys: targets.slice(0, 50).map((t) => oneLine(t.key, 120)) }, { next: [] });
  return 0;
}

export const commands: CommandMap = {
  'record drop': {
    run: recordDrop as never, positionals: [1, 1], writes: 'text', guard: 'strict',
    options: { reason: { type: 'string', missing: '--reason needs a text of one line' }, 'dry-run': { type: 'boolean' }, undo: { type: 'boolean' }, by: { type: 'string', missing: '--by needs a person id (a-z 0-9 _ -)' } },
    summary: 'KEY|EPIC --reason TEXT [--dry-run] [--by WHO]: remove scope (a ticket, or every open ticket of an epic) without breaking the graph: links and node files stay, the ticket leaves the plan, the schedule keeps the old plan as before-drop-DATE; done tickets are never dropped; KEY|EPIC --undo restores them with their owner and sprint',
  },
};
