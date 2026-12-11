// The sprint word `current` and the end date of a sprint: the callers of lib/sprint-now.ts. Rows are read from the plan text (the store), so
// the card line, which must work without a fresh index, uses the same code as `status`.
import { openStore } from '../../lib/planstore.ts';
import { isoDay } from '../../lib/clock.ts';
import { currentSprint, sprintDates, sprintLength } from '../../lib/sprint-now.ts';
import type { SprintRow } from '../../lib/sprint-now.ts';
import { usage } from './shared.ts';
import type { Ctx } from '../context.ts';

export const sprintRowsOf = (ctx: Ctx): SprintRow[] => openStore(ctx).readKind('sprint', { defaults: false }) as unknown as SprintRow[];

/** The current sprint of the plan (lib/sprint-now.ts currentSprint), or exit 2 when there is none. */
export function resolveCurrent(ctx: Ctx): { n: number; source: string } {
  const c = currentSprint(sprintRowsOf(ctx), isoDay(ctx.now()), ctx.config());
  if (!c) throw usage('no current sprint: record sprint N --state active, or set current_sprint in config.json');
  return c;
}

/** The option values with `--sprint current` replaced by the number. `all` lets the word `all` through (status --blockers only); any other word is refused. */
export function withSprintNumber<V extends object>(ctx: Ctx, values: V, opts: { all?: boolean } = {}): V {
  const s = (values as { sprint?: unknown }).sprint;
  if (s === 'current') return { ...values, sprint: resolveCurrent(ctx).n };
  if (s === 'all' && !opts.all) throw usage('--sprint all goes with --blockers');
  return values;
}

/** The end date of sprint n and how it was found, or null when no sprint of the plan is dated. */
export function endDateOf(ctx: Ctx, n: number): { end: string; extrapolated: boolean; anchor: number | null; len: number } | null {
  const rows = sprintRowsOf(ctx), len = sprintLength(ctx.config()), d = sprintDates(rows, n, len);
  return d === null ? null : { end: d.end, extrapolated: d.extrapolated, anchor: d.anchor, len };
}
