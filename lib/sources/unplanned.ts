// What the graph holds that a run did not plan to read: a source with history and no unit, a repository, a pull request list, a tracker project or a tenant with rows and no unit of its own.
// Such a run did not see the people those rows name, so without the identity cache it cannot say who is gone (lib/sources/run.ts). Asked only then: it reads ids of the history.
import { KIND_NAMES, readHistory } from '../history/index.ts';
import type { HistoryCtx } from '../history/index.ts';
import { historyLookup } from '../history/lookup.ts';

/** The `src.system` of a source's rows, where it is not the source's own id. */
const SYSTEM_OF: Readonly<Record<string, string>> = { ado: 'azure-devops' };

/** One line for each source or unit that has history and was not planned. `planned`: per source id of the run, the ids of the units it planned (none: not configured, or nothing found). */
export function unplanned(ctx: HistoryCtx, planned: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [], lookup = historyLookup(ctx), units = (source: string): readonly string[] => planned.get(source) ?? [];
  const idle = [...planned].filter(([, u]) => u.length === 0).map(([source]) => source);
  if (idle.length > 0) {
    const held = new Set((readHistory(ctx, 'source_run') as Array<{ source?: unknown }>).map((r) => r.source));
    for (const kind of KIND_NAMES) for (const system of lookup.liveBySystem(kind).keys()) held.add(system);
    for (const source of idle) if (held.has(source) || held.has(SYSTEM_OF[source] ?? source)) out.push(`${source}: has history but nothing to read here`);
  }
  const miss = (unit: string): void => { out.push(`${unit}: has history but was not planned`); };
  if (units('git').length > 0) {
    const read = new Set(units('git'));
    // a repository known only from its server has no commit rows: git never read it. One marked gone still names the authors of its commits
    for (const id of (readHistory(ctx, 'repo') as Array<{ id: string }>).map((r) => r.id).sort()) if (!read.has(id) && lookup.liveIds('commit_ref', `${id}@`, { ownFolder: true }).length > 0) miss(`git ${id}`);
  }
  if (units('ado').length + units('github').length > 0) {
    const ado = new Set(units('ado')), github = new Set(units('github').map((u) => u.toLowerCase()));
    for (const repo of new Set(lookup.liveIds('pull_request', '').map((id) => id.slice(0, id.lastIndexOf('#'))))) {
      const [host, ...rest] = repo.split('/');
      const unit = `prs:${rest.slice(host === 'github' ? 0 : 1).join('/')}`; // an Azure DevOps id holds the organization, its unit does not
      if (host === 'github' ? github.size > 0 && !github.has(unit) : host === 'azure-devops' && ado.size > 0 && !ado.has(unit)) miss(`${host === 'github' ? 'github' : 'ado'} ${unit}`);
    }
  }
  if (units('jira').length > 0) {
    const read = new Set(units('jira'));
    for (const id of lookup.liveIds('project', 'jira:')) { const key = id.slice('jira:'.length); if (!read.has(`project:${key}`) && lookup.liveIds('work_item', `${id}-`).length > 0) miss(`jira project:${key}`); }
  }
  if (units('entra').length > 0) {
    const read = new Set(units('entra'));
    for (const id of lookup.liveIds('directory', 'entra:')) { const tenant = id.slice('entra:'.length).toLowerCase(); if (!read.has(tenant)) miss(`entra ${tenant}`); }
  }
  return out;
}
