// plangraph record sprint N [--start DATE --end DATE] [--state closed|active|future]: write one sprint row by hand (a project with no tracker, or a correction).
// A row that exists keeps its other fields. Dates are real calendar days, YYYY-MM-DD, both or neither; the state is compared case-insensitively. Run `maintain build` after it.
import { openStore } from '../../lib/planstore.ts';
import { needBrain, usage } from './shared.ts';
import type { SprintRow } from '../../lib/sprint-now.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const day = (s: string, what: string): string => {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) throw usage(`${what} must be a calendar day like 2026-12-14`);
  return s;
};

function recordSprint(ctx: Ctx, args: Args<{ start?: string; end?: string; state?: string }>): number {
  needBrain(ctx);
  const raw = args.positionals[0] as string, v = args.values;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) < 1) throw usage('record sprint needs a sprint number from 1');
  if (v.start === undefined && v.end === undefined && v.state === undefined) throw usage('record sprint needs --start and --end, or --state');
  const state = v.state === undefined ? undefined : v.state.toLowerCase();
  if (state !== undefined && !['closed', 'active', 'future'].includes(state)) throw usage('--state must be closed, active or future');
  const n = Number(raw), store = openStore(ctx), old = (store.readKind('sprint', { defaults: false }) as unknown as SprintRow[]).find((r) => r.n === n);
  const row: Record<string, unknown> = { ...(old ?? { n }), ...(v.start !== undefined ? { start: day(v.start, '--start') } : {}), ...(v.end !== undefined ? { end: day(v.end, '--end') } : {}), ...(state !== undefined ? { state } : {}) };
  if ((row.start === undefined) !== (row.end === undefined)) throw usage('a sprint needs both --start and --end (or neither)');
  if (typeof row.start === 'string' && row.start > (row.end as string)) throw usage('--start must not be after --end');
  store.addRows('sprint', [row] as never, { precheck: true });
  ctx.io.out(`sprint ${n}: ${[row.state !== undefined ? `state ${String(row.state)}` : '', row.start !== undefined ? `start ${String(row.start)}, end ${String(row.end)}` : ''].filter(Boolean).join(', ')}`);
  ctx.io.out('run plangraph maintain build: sprint rows are plan text');
  return 0;
}

export const commands: CommandMap = {
  'record sprint': { run: recordSprint as never, positionals: [1, 1], writes: 'text', guard: 'strict', options: { start: { type: 'string' }, end: { type: 'string' }, state: { type: 'string' } }, summary: 'N [--start DATE --end DATE] [--state closed|active|future]: write one sprint row (dates as YYYY-MM-DD, both or neither); `check` and `try` then treat a closed sprint as over, `current` names the active one' },
};
