// The completeness table takeover prints last: every layer of the graph, how many rows it holds, and the exact command that fills a layer that is still empty.
// Counts only: nothing is derived here, and a layer a source cannot read says which command reads it.
import { openStore } from '../../lib/planstore.ts';
import type { Kind } from '../../lib/planstore.ts';
import { readHistory } from '../../lib/history/shards.ts';
import { readModules } from '../../lib/modules/store.ts';
import type { Ctx } from '../context.ts';

export interface Layer { name: string; count: number; fill: string }

const safe = (count: () => number): number => { try { return count(); } catch { return 0; } }; // an unreadable layer counts as empty, and the table says how to fill it
const stored = (ctx: Ctx, kind: Kind): number => safe(() => openStore(ctx).readKind(kind, { defaults: false }).length);
const history = (ctx: Ctx, kind: string): number => safe(() => readHistory(ctx.dir, kind).length);

export function completeness(ctx: Ctx): Layer[] {
  const modules = safe(() => readModules(ctx.dir).length);
  return [
    { name: 'plan tasks', count: stored(ctx, 'ticket'), fill: 'plangraph ingest adopt --all-open --write (from the tracker) or plangraph ingest plan DIR' },
    { name: 'blocker links', count: stored(ctx, 'edge'), fill: 'plangraph ingest adopt --all-open --write, or Consumes lines in the plan documents' },
    { name: 'people', count: stored(ctx, 'person'), fill: 'plangraph record link person --from-owners' },
    { name: 'repositories', count: Math.max(stored(ctx, 'repo'), history(ctx, 'repo')), fill: 'plangraph ingest repos --all' },
    { name: 'modules', count: modules, fill: 'plangraph ingest modules' },
    { name: 'ticket to repository links', count: stored(ctx, 'link'), fill: 'plangraph record link repo --auto' },
    { name: 'requirements and criteria', count: stored(ctx, 'requirement'), fill: 'plangraph ingest requirements DOC...' },
    { name: 'decisions', count: stored(ctx, 'decision') + history(ctx, 'decision'), fill: 'plangraph ingest docs' },
    { name: 'commit references', count: history(ctx, 'commit_ref'), fill: 'plangraph ingest source git' },
    { name: 'documents', count: history(ctx, 'doc'), fill: 'plangraph ingest source docs' },
    { name: 'tracker issues', count: history(ctx, 'work_item'), fill: 'plangraph ingest source jira (after plangraph setup connect jira)' },
    { name: 'pull requests', count: history(ctx, 'pull_request'), fill: 'plangraph ingest source github or ado (after plangraph setup connect)' },
    { name: 'API operations', count: history(ctx, 'api_operation'), fill: 'plangraph ingest source openapi' },
    { name: 'code symbols', count: history(ctx, 'symbol'), fill: 'plangraph ingest source symbols' },
    { name: 'infrastructure resources', count: history(ctx, 'resource'), fill: 'plangraph ingest infra (from the repository files) or plangraph ingest source azure' },
  ];
}

/** Two lines, so the gaps and questions after them are never pushed past the output budget: every layer with its count, then the command for each empty one. */
export function completenessLines(layers: readonly Layer[]): string[] {
  const empty = layers.filter((l) => l.count === 0);
  return [
    `graph layers: ${layers.length - empty.length} of ${layers.length} hold rows: ${layers.map((l) => `${l.name} ${l.count}`).join(', ')}`,
    ...(empty.length ? [`to fill the empty layers: ${empty.map((l) => `${l.name}: ${l.fill}`).join('; ')}`] : []),
  ];
}
