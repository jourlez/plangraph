// The sprint rows the fetched tracker cache implies (state only; two boards that run the same days are one sprint, see lib/graph/sprint.ts), shared by `record history` and `record schedule tracker`.
import { openStore } from '../../lib/planstore.ts';
import { mergeSprintRows, trackerSprintStates } from '../../lib/sprint-now.ts';
import type { SprintRow } from '../../lib/sprint-now.ts';
import { newestObs, newestPerTicket, sprintNo } from './tracker-obs.ts';
import type { Ctx } from '../context.ts';

/** null when the cache names no sprint. With write, adds the new and changed rows (one transaction); the dry run only counts. */
export function syncSprintRows(ctx: Ctx, write: boolean): { added: number; changed: number; line: string } | null {
  const seen = trackerSprintStates(newestPerTicket(newestObs(ctx)).map((o) => o.fields), sprintNo(ctx));
  if (!seen.size) return null;
  const store = openStore(ctx), { rows, added, changed } = mergeSprintRows(store.readKind('sprint', { defaults: false }) as unknown as SprintRow[], seen);
  if (write && rows.length) store.addRows('sprint', rows as never, { precheck: true });
  const count = (s: string) => [...seen.values()].filter((x) => x.state === s).length;
  return { added, changed, line: `sprints from tracker: ${seen.size} known (${count('closed')} closed, ${count('active')} active, ${count('future')} future): ${added} new, ${changed} changed (${write ? 'written; run plangraph maintain build' : 'dry run: add --write'})` };
}
