// `status --velocity`: what the tracker cache says each closed sprint finished (tickets, and story points where the cache has them). Read-only, from the
// fetched cache alone (no network, no plan needed). A ticket counts in the sprint it last belonged to (the cache keeps one sprint per ticket); only a
// status in config.closed_statuses (and Done) is finished. Sprint names and statuses are tracker text: only the number a name ends with is printed.
import { sprintNumber } from '../../lib/graph/sprint.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { newestObs } from './tracker-obs.ts';
import type { Ctx } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number | null => { const s = str(v), x = Number(s); return s !== '' && Number.isFinite(x) && x >= 0 ? x : null; };
const round = (x: number): number => Math.round(x * 10) / 10;

function velocity(ctx: Ctx): number {
  const out = ctx.io.out, observed = newestObs(ctx);
  if (!observed.size) { ctx.io.data?.({ sprints: [] }, { next: [] }); out('no tracker cache: run plangraph ingest fetch'); return 1; }
  const closed = closedStatuses(ctx.config()), by = new Map<number, { done: number; pts: number; unsized: number }>();
  let unnumbered = 0, closedSprints = 0;
  for (const o of observed.values()) {
    if (str(o.fields.sprint_state) !== 'closed') continue;
    closedSprints++;
    if (!closed.has(str(o.fields.status))) continue;
    const n = sprintNumber(str(o.fields.sprint_name));
    if (n === null) { unnumbered++; continue; }
    const row = by.get(n) ?? { done: 0, pts: 0, unsized: 0 }, p = num(o.fields.story_points);
    row.done++; if (p === null) row.unsized++; else row.pts += p;
    by.set(n, row);
  }
  const rows = [...by.entries()].sort(([a], [b]) => a - b);
  ctx.io.data?.({ sprints: rows.map(([sprint, r]) => ({ sprint, done: r.done, points: r.pts, withoutPoints: r.unsized })), unnumbered }, { next: [] });
  if (!rows.length && !unnumbered) { out(closedSprints ? 'no finished ticket in a closed sprint of the tracker cache' : 'no closed sprint in the tracker cache'); return 1; }
  const anyPts = rows.some(([, r]) => r.pts > 0 || r.unsized < r.done);
  out(`velocity: ${rows.length} closed sprint(s) in the tracker cache`);
  for (const [n, r] of rows) out(`S${n}: ${r.done} done${anyPts ? `, ${round(r.pts)} pts${r.unsized ? ` (${r.unsized} without points)` : ''}` : ''}`);
  if (unnumbered) out(`${unnumbered} done in closed sprints with no number in the name`);
  if (rows.length) out(`mean: ${round(rows.reduce((s, [, r]) => s + r.done, 0) / rows.length)} done${anyPts ? `, ${round(rows.reduce((s, [, r]) => s + r.pts, 0) / rows.length)} pts` : ''} per closed sprint`);
  if (!anyPts) out('no story points in the cache (run plangraph ingest fetch with the story points field)');
  out('each ticket counts in the sprint it last belonged to: a ticket carried over counts once, in its last sprint');
  return 0;
}

export const commands: CommandMap = {
  velocity: { run: velocity as never, positionals: [0, 0], writes: 'none', guard: 'soft', summary: 'finished tickets and story points per closed sprint, from the fetched tracker cache' },
};
