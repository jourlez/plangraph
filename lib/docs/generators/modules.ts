// modules: the product modules (modules.jsonl): id, name, owners (pseudonyms unless docs.include lists names), the paths each declares and how many tickets it holds, with the coverage line.
// Names and paths come from the repository: printed only when they carry no URL, host or token, and fenced when they hold a space.
import { WITHHELD, idText } from '../fence.ts';
import { hasD24 } from '../policy.ts';
import { defineGenerator, mdTable, peopleNames, sorted, who } from './common.ts';

const MAX_PATHS = 3;
/** A text that came from the repository, for print: withheld when it holds D24 material, else one line with `|` cut out. */
export const repoText = (s: unknown): string => (hasD24(String(s ?? '')) ? WITHHELD : idText(s));

export const modules = defineGenerator({
  id: 'modules', title: () => '# Product modules', v: 1, out: () => 'modules.md',
  data: (_model, policy, c) => {
    const mods = c.extras.productModules ?? [], links = c.extras.moduleLinks ?? [], count = new Map<string, number>();
    for (const l of links) if (l.module !== '') count.set(l.module, (count.get(l.module) ?? 0) + 1);
    const mapped = links.filter((l) => l.module !== '' && (l.conf === 'high' || l.conf === 'medium')).length, low = links.filter((l) => l.conf === 'low').length, unknown = links.filter((l) => l.module === '').length;
    return {
      have: mods.length > 0, tickets: links.length, mapped, low, unknown,
      pct: links.length ? Math.round((100 * mapped) / links.length) : 0,
      rows: sorted(mods, (m) => m.id).map((m) => [repoText(m.id), repoText(m.name), m.owners.map((o) => who(o, policy, peopleNames(c.extras))).join(', ') || '-', m.paths.slice(0, MAX_PATHS).map(repoText).join(', ') + (m.paths.length > MAX_PATHS ? `, ... ${m.paths.length - MAX_PATHS} more` : ''), count.get(m.id) ?? 0]),
    };
  },
  view: (d) => (d.have
    ? [`${d.rows.length} product modules. Coverage: mapped at medium confidence or better ${d.mapped}/${d.tickets} tickets (${d.pct}%), ${d.low} low confidence, ${d.unknown} unknown.`, '', ...mdTable(['Module', 'Name', 'Owners', 'Paths', 'Tickets'], d.rows)]
    : ['No product modules yet: run `plangraph ingest modules`.']),
  extraInputs: (c) => (c.extras.inputs ? [c.extras.inputs.moduleMap, c.extras.inputs.covered] : []),
});
