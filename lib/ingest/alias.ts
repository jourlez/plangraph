// Id aliases of a criterion (`ingest trace`): a criterion row of a spec that says `Alias: WID-CA13` (also `Aliases:`, `Alias de`, `Also known as`)
// names the same criterion under another id, so a plan that cites the other id reaches it. Pure: the text of the stored criterion in, refs out.
// Only ids that read as criterion ids (the configured or default id pattern) count, a short list of them separated by commas, `/`, `y`, `and` or `;`,
// right after the marker; the first token that is not an id ends the list. The criterion's own ref is never its alias. At most ALIASES_MAX.
import { DEFAULT_CRITERIA, ID_END } from './requirements.ts';

export const ALIASES_MAX = 8;
const MARK = /(?:\balias(?:es)?\b(?:\s+(?:de|of|for))?|\balso\s+known\s+as|\btambi[eé]n\s+(?:como|llamad[ao]))\s*[:=]?\s*/giu;
const compiled = new Map<string, RegExp>();
function idRe(pattern: string): RegExp {
  let re = compiled.get(pattern);
  if (!re) { re = new RegExp(`^(?:${pattern})${ID_END}`); if (compiled.size < 16) compiled.set(pattern, re); }
  return re;
}

/** The alias refs a criterion's text declares (sorted, unique, without `own`). A pattern that does not compile gives the default. */
export function aliasesOf(text: string, own?: string, idPattern?: string): string[] {
  const t = String(text ?? '').slice(0, 2000);
  let re: RegExp;
  try { re = idRe(idPattern && idPattern.length <= 200 ? idPattern : DEFAULT_CRITERIA.idPattern); } catch { re = idRe(DEFAULT_CRITERIA.idPattern); }
  const out = new Set<string>();
  for (const m of t.matchAll(MARK)) {
    let i = (m.index as number) + m[0].length;
    for (let n = 0; n < ALIASES_MAX; n++) {
      const id = re.exec(t.slice(i, i + 80));
      if (!id) break;
      if (id[0] !== own) out.add(id[0]);
      i += id[0].length;
      const sep = /^\s*(?:[,;/]|\by\b|\band\b)\s*/i.exec(t.slice(i, i + 12));
      if (!sep) break;
      i += sep[0].length;
    }
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, ALIASES_MAX);
}
