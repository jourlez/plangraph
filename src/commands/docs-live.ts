// The facts every document command hands to lib/docs: the plan store's extras plus, when the project has product modules, the progress numbers that need the tracker
// cache and the index (one row per ticket, what the per-module forecast resamples). One function, so `docs check`, `docs build`, `docs build --auto` and the refresh
// agree on what a document says.
import { openStore } from '../../lib/planstore.ts';
import { loadExtras } from '../../lib/docs/extras.ts';
import { moduleForecastFacts, progressRows } from './progress-view.ts';
import type { Extras } from '../../lib/docs/types.ts';
import type { Model } from '../../lib/model.ts';
import type { Ctx } from '../context.ts';

export function docsExtras(ctx: Ctx, model: Model): Extras {
  const extras = loadExtras(openStore(ctx) as never);
  if (!extras.productModules?.length) return extras;
  try {
    const got = progressRows(ctx, model), facts = moduleForecastFacts(ctx, 1, got);
    return { ...extras, progress: { rows: got.rows, problem: got.problem, forecast: facts.input } };
  } catch { return extras; } // numbers that cannot be computed leave the progress document without its table, never a failed build
}
