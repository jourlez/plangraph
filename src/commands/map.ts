// plangraph status [--repo ID] [-v] [--json]: the bounded repository digest (lib/digest.ts buildMap), at most 500 estimated tokens. Read-only.
import { buildMap, render, MAP_BUDGET } from '../../lib/digest.ts';
import { modelFromDb, needBrain, verbose } from './shared.ts';
import { loadExtras } from '../../lib/extras.ts';
import { doneCounts } from './done-source.ts';
import { knowledgeFreshness, readKnowledgeRows } from '../../lib/knowledge.ts';
import { isoDay } from '../../lib/clock.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

function map(ctx: Ctx, args: Args<{ repo?: string }>): number {
  needBrain(ctx);
  const model = modelFromDb(ctx), extras = loadExtras(ctx, { model });
  const fp = (ctx.db() as { fingerprint?: string }).fingerprint;
  const done = doneCounts(ctx, model), line = `done ${done.done}/${done.tasks} tasks (${done.fromPlan} from plan snapshot, ${done.fromTracker} from tracker cache)`;
  const fresh = knowledgeFreshness(readKnowledgeRows(ctx.dir), isoDay(ctx.now()));
  const kline = fresh.sources ? `knowledge: ${fresh.sources} saved sources, newest ${fresh.newest}, ${fresh.stale} stale` : null;
  const extra = Math.ceil((line.length + (kline?.length ?? 0) + 2) / 4); // the lines appended below count against the 500-token bound
  const d = buildMap(model, { maxTokens: MAP_BUDGET - extra, extras, fresh: { fp: fp ?? '', ageDays: null }, ...(args.values.repo !== undefined ? { repo: args.values.repo } : {}), verbose: verbose(args) });
  ctx.io.data?.({ ...(d.data as object), done, ...(fresh.sources ? { knowledge: fresh } : {}) }, { next: [] });
  ctx.io.outBlock([...render(d).text.split('\n'), ...(d.single ? [] : [line]), ...(kline && !d.single ? [kline] : [])]);
  return 0;
}
export const commands: CommandMap = {
  map: {
    run: map as never, positionals: [0, 0], writes: 'none', guard: 'soft', options: { repo: { type: 'string' } },
    summary: '[--repo ID] [-v]: what an agent cannot find in the repository (owners, requirements, decisions, epics, hotspots), at most 500 estimated tokens',
  },
};
