// `status --velocity`: what the tracker cache says each closed sprint finished (tickets, and story points where the cache has them). Read-only, from the
// fetched cache alone (no network, no plan needed). A ticket counts in the sprint it last belonged to (the cache keeps one sprint per ticket); only a
// status in config.closed_statuses (and Done) is finished. Sprint names and statuses are tracker text: only the number a name ends with is printed.
import { trackerSprints } from '../../lib/sprint-history.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { newestObs, newestPerTicket, sprintWindowsOf } from './tracker-obs.ts';
import type { Ctx } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const round = (x: number): number => Math.round(x * 10) / 10;

function velocity(ctx: Ctx): number {
  const out = ctx.io.out, observed = newestObs(ctx);
  if (!observed.size) { ctx.io.data?.({ sprints: [] }, { next: [] }); out('no tracker data: run plangraph ingest source jira (or plangraph ingest fetch)'); return 1; }
  const { all, ambiguous, closedSprints, unnumbered } = trackerSprints(newestPerTicket(observed).map((o) => o.fields), closedStatuses(ctx.config()), undefined, sprintWindowsOf(ctx)); // the aggregation `record history` uses too
  const rows = all.filter((r) => r.doneTickets > 0).map((r) => ({ n: r.sprint, id: r.id, done: r.doneTickets, pts: r.done, unsized: r.doneUnsized, shared: ambiguous.has(r.sprint) })); // a tracker sprint is its id: two boards' "Sprint 1" are two rows
  ctx.io.data?.({ sprints: rows.map((r) => ({ sprint: r.n, ...(r.id !== null ? { trackerSprint: Number(r.id) } : {}), done: r.done, points: r.pts, withoutPoints: r.unsized })), unnumbered }, { next: [] });
  if (!rows.length && !unnumbered) { out(closedSprints ? 'no finished ticket in a closed sprint of the tracker data' : 'no closed sprint in the tracker data'); return 1; }
  const anyPts = rows.some((r) => r.pts > 0 || r.unsized < r.done);
  out(`velocity: ${rows.length} closed sprint(s) in the tracker data (fetch cache and history tier)`);
  for (const r of rows) out(`S${r.n}${r.shared ? ` (${r.id !== null ? `tracker sprint ${r.id}` : 'no tracker sprint id'})` : ''}: ${r.done} done${anyPts ? `, ${round(r.pts)} pts${r.unsized ? ` (${r.unsized} without points)` : ''}` : ''}`);
  for (const [n, g] of ambiguous) out(`S${n} is the number of ${g.length} different tracker sprints (${g.map((x) => x.id ?? 'no id').join(', ')}): shown apart, never added together`);
  if (unnumbered) out(`${unnumbered} done in closed sprints with no number in the name`);
  if (rows.length) out(`mean: ${round(rows.reduce((s, r) => s + r.done, 0) / rows.length)} done${anyPts ? `, ${round(rows.reduce((s, r) => s + r.pts, 0) / rows.length)} pts` : ''} per closed sprint`);
  if (!anyPts) out('no story points in the cache (run plangraph ingest fetch with the story points field)');
  out('each ticket counts in the sprint it last belonged to: a ticket carried over counts once, in its last sprint');
  return 0;
}

export const commands: CommandMap = {
  velocity: { run: velocity as never, positionals: [0, 0], writes: 'none', guard: 'soft', summary: 'finished tickets and story points per closed sprint, from the fetched tracker cache' },
};
