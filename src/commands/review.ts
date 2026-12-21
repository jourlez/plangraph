// `status --sprint N --review`: the sprint review (lib/review.ts) from the sprint row, the schedule versions and the tickets. Read-only. Keys and names go through ident.
import { openStore } from '../../lib/planstore.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { withDerivedStatus } from '../../lib/status-derive.ts';
import { isoDay } from '../../lib/clock.ts';
import { versionList } from '../../lib/changes.ts';
import { buildReview } from '../../lib/review.ts';
import type { Review, ReviewInput, ReviewRow, ReviewTicket } from '../../lib/review.ts';
import { readScheduleHeaders } from '../../lib/store2/batches.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { buildModel } from '../../lib/model.ts';
import { sprintRowsOf } from './sprint-word.ts';
import type { Ctx } from '../context.ts';

function loadReviewInput(ctx: Ctx, n: number): ReviewInput {
  // from the plan text, not the index: `record history` calls this right after it may have written sprint rows (which leaves the index stale)
  const store = openStore(ctx), sched = store.readKind('schedule', { defaults: false }) as Array<Record<string, unknown>>, rows = store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>;
  const model = buildModel({ tickets: withDerivedStatus(ctx.dir, store, rows as Array<Record<string, unknown> & { key: string }>, closedStatuses(ctx.config())) as never, // format 6: "closed" is read from the derived status
    schedule: sched as never, config: ctx.config() }), by = new Map<string, ReviewRow[]>();
  for (const r of sched) {
    const v = typeof r.version === 'string' && r.version !== '' ? r.version : 'current';
    if (typeof r.key === 'string' && typeof r.owner === 'string' && r.owner !== '' && Number.isInteger(r.sprint)) by.set(v, [...(by.get(v) ?? []), { key: r.key, owner: r.owner, sprint: r.sprint as number }]);
  }
  const headers = readScheduleHeaders(ctx.dir), list = versionList([...new Set([...by.keys(), ...headers.map((h) => h.name)])], headers), tickets = new Map<string, ReviewTicket>();
  for (const t of model.tickets.values()) tickets.set(t.key, { sp: typeof t.sp === 'number' && Number.isFinite(t.sp) ? t.sp : 0, closed: isClosed(model, t.key) });
  for (const r of store.readKind('ref', { defaults: false }) as Array<Record<string, unknown>>) { // dropped tickets (Task 29) are no longer tickets: their points are in the tombstone
    if (r.state !== 'dropped' || typeof r.key !== 'string' || tickets.has(r.key)) continue;
    let sp = 0; try { const t = JSON.parse(String(r.dropped_row)) as { sp?: unknown }; if (typeof t.sp === 'number' && Number.isFinite(t.sp)) sp = t.sp; } catch { /* a damaged tombstone counts 0 points */ }
    tickets.set(r.key, { sp, closed: false, dropped: true });
  }
  return { sprint: sprintRowsOf(ctx).find((r) => r.n === n) ?? { n }, versions: list.map((v) => ({ name: v.name, at: v.at, rows: by.get(v.name) ?? [] })), tickets };
}

/** The commitment of sprint n for history.jsonl: points, or null when unknown (any failure reading the plan is "unknown"). */
export function committedOf(ctx: Ctx, n: number): number | null {
  try { return buildReview(loadReviewInput(ctx, n), isoDay(ctx.now())).committed; } catch { return null; }
}

export async function reviewView(ctx: Ctx, o: { sprint: number; verbose: boolean }): Promise<number> {
  const input = loadReviewInput(ctx, o.sprint), r: Review = buildReview(input, isoDay(ctx.now())), out = ctx.io.out, today = isoDay(ctx.now());
  const keys = (ks: readonly string[]) => ks.slice(0, 200).map((k) => oneLine(k, 120));
  ctx.io.data?.({ view: 'review', sprint: r.sprint, start: r.start, end: r.end, state: r.state, over: r.over, committed: r.committed, commitVersion: r.commitVersion, done: r.done, sayDo: r.sayDo, added: r.added, carried: { points: r.carried.points, keys: keys(r.carried.keys) }, descoped: { points: r.descoped.points, keys: keys(r.descoped.keys) }, people: r.people.map((p) => ({ ...p, person: oneLine(p.person, 60) })) }, { next: [] });
  if (r.committed === null && !r.carried.keys.length && r.done === 0 && !r.descoped.keys.length) { out(`sprint ${r.sprint} review: no tickets`); return 1; }
  const when = [r.start !== null && r.end !== null ? `${r.start} to ${r.end}` : '', r.state ?? ''].filter(Boolean).join(', ');
  out(`sprint ${r.sprint} review${when ? ` (${when})` : ''}`);
  if (!r.over) out(`(sprint not over: figures are as of ${today})`);
  if (r.commitVersion) out(`committed ${r.committed} (schedule version ${ident(r.commitVersion.name, 60)}, loaded ${r.commitVersion.at.slice(0, 10)})`);
  else out(r.start === null ? `committed unknown (sprint ${r.sprint} has no start date: record sprint ${r.sprint} --start DATE --end DATE)` : `committed unknown (no schedule version is dated on or before ${r.start}; load plans with maintain schedule before a sprint starts)`);
  out(`done ${r.done}, say/do ${r.sayDo === null ? 'unknown' : `${r.sayDo}%`}`);
  out(`added ${r.added === null ? 'unknown' : r.added}, carried over ${r.carried.points} (${r.carried.keys.length} ticket${r.carried.keys.length === 1 ? '' : 's'})`);
  if (r.descoped.keys.length) out(`dropped from the sprint: ${r.descoped.keys.length} ticket${r.descoped.keys.length === 1 ? '' : 's'} (${r.descoped.points} SP)`);
  if (r.people.length) { out('by person:'); for (const p of r.people) out(`  ${ident(p.person, 60)}: committed ${p.committed === null ? 'unknown' : p.committed}, done ${p.done}, carried ${p.carried}`); }
  if (r.carried.keys.length) { const cap = o.verbose ? 50 : 10; out(`carried over: ${r.carried.keys.slice(0, cap).map((k) => ident(k, 120)).join(' ')}${r.carried.keys.length > cap ? ` +${r.carried.keys.length - cap} more` : ''}`); }
  return 0;
}
