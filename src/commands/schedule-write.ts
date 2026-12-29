// Writing a schedule as text, and the one line every schedule-changing command prints. `reason` and `by` are stored by Task 15 (version headers).
import { openStore } from '../../lib/planstore.ts';
import { readScheduleHeaders, writeSchedule, setCurrent, currentVersion } from '../../lib/store2/batches.ts';
import { movedCounts, nextHeaders } from '../../lib/changes.ts';
import { actorOf } from './flow-util.ts';
import type { ScheduleDiff } from '../../lib/changes.ts';
import { usage } from './shared.ts';
import { planOf, planSlotsLine, syncPlanSlots } from './plan-slots.ts';
import type { Ctx } from '../context.ts';

export interface ScheduleMeta { reason?: string; by?: string; archive?: string }

/** Replaces the schedule kind by `rows` (every version's rows, as the index holds them): one new schedule version file with its headers, and CURRENT. */
export function writeScheduleText(ctx: Ctx, rows: ReadonlyArray<Record<string, unknown>>, meta: ScheduleMeta = {}): void {
  openStore(ctx).precheck(['schedule']);
  const before = openStore(ctx).readKind('schedule', { defaults: false }) as Array<Record<string, unknown>>, plans = planOf(ctx); // as they are now: the plan documents follow what changes (plan-slots.ts)
  const names = new Set(rows.map((r) => (typeof r.version === 'string' && r.version !== '' ? r.version : 'current'))); names.add('current');
  const headers = nextHeaders(readScheduleHeaders(ctx.dir), names, { ...(meta.archive !== undefined ? { archive: meta.archive } : {}), ...(meta.reason !== undefined ? { reason: meta.reason } : {}), by: meta.by ?? actorOf(ctx, undefined), at: ctx.now().toISOString().replace(/\.\d{3}Z$/, 'Z') });
  const v = writeSchedule(ctx.dir, rows as never, { headers });
  if (currentVersion(ctx.dir) !== v) setCurrent(ctx.dir, v);
  const line = planSlotsLine(syncPlanSlots(ctx, before, rows, plans));
  if (line !== null) ctx.io.out(line);
}

/** The `--reason` and `--by` options of a schedule-changing command as a ScheduleMeta (both validated here: exit 2 on a bad value). */
export function metaOf(ctx: Ctx, v: { reason?: unknown; by?: unknown }): ScheduleMeta {
  const reason = reasonOf(v.reason);
  return { ...(reason !== undefined ? { reason } : {}), ...(v.by !== undefined ? { by: actorOf(ctx, v.by) } : {}) };
}

/** `--reason`: one line of 1 to 200 characters. */
function reasonOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '' || v.length > 200 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(v)) throw usage('--reason must be one line of at most 200 characters');
  return v.trim();
}

const movedLine = (d: ScheduleDiff): string => { const c = movedCounts(d); return `moved: ${c.sprint} sprint, ${c.owner} owner, ${c.later} later; end sprint ${d.endBefore} -> ${d.endAfter}`; };
export function printMoved(ctx: Ctx, d: ScheduleDiff): void { ctx.io.out(movedLine(d)); }
