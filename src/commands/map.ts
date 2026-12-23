// plangraph status [--repo ID] [-v] [--json]: the bounded repository digest (lib/digest.ts buildMap), at most 500 estimated tokens. Read-only.
import { buildMap, render, MAP_BUDGET } from '../../lib/digest.ts';
import { modelFromDb, needBrain, verbose, indexKind } from './shared.ts';
import { loadExtras } from '../../lib/extras.ts';
import { doneCounts } from './done-source.ts';
import { lagText, trackerLag } from './sync.ts';
import { hygiene } from './queries.ts';
import { carriedOver } from '../../lib/sprint-now.ts';
import { knowledgeFreshness, readKnowledgeRows } from '../../lib/knowledge.ts';
import { isoDay } from '../../lib/clock.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

async function map(ctx: Ctx, args: Args<{ repo?: string }>): Promise<number> {
  needBrain(ctx);
  const model = modelFromDb(ctx), extras = loadExtras(ctx, { model, index: indexKind(ctx) });
  const fp = (ctx.db() as { fingerprint?: string }).fingerprint;
  const done = doneCounts(ctx, model), lag = await trackerLag(ctx, model), co = carriedOver(model);
  // where each number comes from: the plan's own status wins when a ticket has one, the tracker (fetch cache and history tier) answers for a ticket whose plan status is empty; what the tracker closed
  // and the plan still holds open is named, not counted
  const line = `done ${done.done}/${done.tasks} tasks in the plan (${done.fromPlan} from plan snapshot, ${done.fromTracker} from the tracker's fetch cache or history tier)${lag.tasks ? `; ${lagText(lag, '')}` : ''}`;
  const sline = co.keys.length ? `${co.keys.length} open task${co.keys.length === 1 ? '' : 's'} (${co.sp} SP) sit${co.keys.length === 1 ? 's' : ''} in closed sprints (${co.sprints.map((x) => `S${x}`).join(', ')}): plangraph check names the next step` : null;
  const hy = hygiene(ctx), hline = hy.unsized.length + hy.capacityMissing.length ? `hygiene: ${hy.unsized.length} unsized, ${hy.capacityMissing.length} owner${hy.capacityMissing.length === 1 ? '' : 's'} without capacity: plangraph check --hygiene lists them (open tasks in closed sprints are named above)` : null; // the closed-sprint count is the line above's
  const fresh = knowledgeFreshness(readKnowledgeRows(ctx.dir), isoDay(ctx.now()));
  const kline = fresh.sources ? `knowledge: ${fresh.sources} saved sources, newest ${fresh.newest}, ${fresh.stale} stale` : null;
  const extra = Math.ceil((line.length + (kline?.length ?? 0) + (sline?.length ?? 0) + (hline?.length ?? 0) + 3) / 4); // the lines appended below count against the 500-token bound
  const d = buildMap(model, { maxTokens: MAP_BUDGET - extra, extras, fresh: { fp: fp ?? '', ageDays: null }, ...(args.values.repo !== undefined ? { repo: args.values.repo } : {}), verbose: verbose(args) });
  ctx.io.data?.({ ...(d.data as object), done: { ...done, lag }, ...(hline ? { hygiene: { unsized: hy.unsized.length, closed_sprint_open: hy.closedSprintOpen.length, capacity_missing: hy.capacityMissing.length } } : {}), ...(fresh.sources ? { knowledge: fresh } : {}) }, { next: [] });
  ctx.io.outBlock([...render(d).text.split('\n'), ...(d.single ? [] : [line]), ...(kline && !d.single ? [kline] : []), ...(sline && !d.single ? [sline] : []), ...(hline && !d.single ? [hline] : [])]);
  return 0;
}
export const commands: CommandMap = {
  map: {
    run: map as never, positionals: [0, 0], writes: 'none', guard: 'soft', options: { repo: { type: 'string' } },
    summary: '[--repo ID] [-v]: what an agent cannot find in the repository (owners, requirements, decisions, epics, hotspots), at most 500 estimated tokens',
  },
};
