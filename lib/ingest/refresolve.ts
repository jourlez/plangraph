// Shared by the decisions, errata and rules readers: pull criterion ids out of a text and resolve them to requirement ids with the trace resolver
// (lib/ingest/trace.ts), so `stem:CA12`, `stem.md CA12` and a bare `CA12` mean here what they mean in a plan. Pure: no I/O.
// A bare id with a spec stem on its row is qualified with that stem; a bare id with no stem resolves only when exactly one spec holds it.
import { resolveTrace } from './trace.ts';
import { DEFAULT_CRITERIA, ID_END } from './requirements.ts';

export interface ReqLite { id: string; ref?: string; source?: string; text?: string; scope?: string; status?: string }
export const specOf = (source: string): string => { const i = source.indexOf('#'); return i < 0 ? source : source.slice(0, i); };
/** The lowercase file stem of a path (`docs/specs/Widget-Rules.md` gives `widget-rules`). */
export const stemOf = (p: string): string => { const f = specOf(p), b = f.slice(f.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };

/** The live criteria: a ref, not dropped, not a cross-cutting rule. */
export const criteriaOf = (reqs: readonly ReqLite[]): ReqLite[] => reqs.filter((r) => typeof r.ref === 'string' && r.ref !== '' && r.status !== 'dropped' && r.scope !== 'cross-cutting');
export const knownStems = (reqs: readonly ReqLite[]): Set<string> => new Set(criteriaOf(reqs).filter((r) => typeof r.source === 'string').map((r) => stemOf(r.source as string)));

const ID_RE = new RegExp(`(?<![A-Za-z0-9_-])(?:${DEFAULT_CRITERIA.idPattern})${ID_END}`, 'g');

/** The longest table row, cell or line the readers look into; a longer one is reported ROW_TOO_LONG and skipped. */
export const ROW_MAX = 2000;
const NEAR = 80; // how far from an id a stem word is looked for
const SEP = /[\s:]/;
const stemWord = (w: string, stems: ReadonlySet<string>): string => { let e = w.length; while (e > 0 && '.,;:)]'.includes(w[e - 1] as string)) e--; const t = w.slice(0, e).replace(/^[(\[]+/, ''), st = stemOf(t); return stems.has(st) ? st : ''; };
/** The word right before `at` (skipping spaces and one colon), by a bounded scan back: at most NEAR characters, never a regex over the text. */
function wordBefore(text: string, at: number): string {
  let i = at;
  const lo = Math.max(0, at - NEAR);
  while (i > lo && (text[i - 1] === ' ' || text[i - 1] === ':' || text[i - 1] === '\t') && at - i < 3) i--; // a colon or a few spaces between the word and the id
  if (i === at && at > 0 && !SEP.test(text[at - 1] as string)) return ''; // glued to other text: no separate word
  const end = i;
  while (i > lo && !/\s/.test(text[i - 1] as string) && text[i - 1] !== ':') i--;
  return text.slice(i, end);
}
const AFTER = /^\s*(?:de|of|en|in|del|from)\s+([A-Za-z0-9._/-]{1,100})/i;

export interface RefsIn { refs: string[]; /** bare ids with two competing stems (one before, one after): never linked */ competing: string[] }
/** Criterion ids in `text`, each qualified by its nearest stem: a known stem written right before it (`widget-rules:CA3`, `widget-rules.md CA3`)
 * or right after it (`CA3 de widget-rules`, `CA3 of widget-rules`); else by `rowStem`, else bare. Two different stems around one id: `competing`,
 * the id is not in `refs`. Unique, in order. The text is cut at ROW_MAX characters; callers report ROW_TOO_LONG before. */
export function refsInDetailed(text: string, stems: ReadonlySet<string>, rowStem?: string): RefsIn {
  const refs: string[] = [], competing: string[] = [], t = text.slice(0, ROW_MAX);
  for (const m of t.matchAll(ID_RE)) {
    const at = m.index as number, b = stemWord(wordBefore(t, at), stems), a = AFTER.exec(t.slice(at + m[0].length, at + m[0].length + NEAR)), af = a ? stemWord(a[1] as string, stems) : '';
    if (b && af && b !== af) { if (!competing.includes(m[0])) competing.push(m[0]); continue; }
    const qual = b || af || (rowStem && stems.has(rowStem) ? rowStem : '');
    const r = qual ? `${qual}:${m[0]}` : m[0];
    if (!refs.includes(r)) refs.push(r);
  }
  return { refs, competing };
}

export interface Resolved { ids: Map<string, string[]>; unresolved: string[]; ambiguous: Map<string, string[]> }
/** ref (as refsInDetailed gives it) to the requirement ids it names. Not found: unresolved. More than one: ambiguous (no id is picked). */
export function resolveRefs(reqs: readonly ReqLite[], refs: readonly string[]): Resolved {
  const live = criteriaOf(reqs), uniq = [...new Set(refs)].sort();
  const specPaths = [...new Set(live.filter((r) => typeof r.source === 'string').map((r) => specOf(r.source as string)))].sort();
  const res = resolveTrace({ tasks: uniq.map((k) => ({ key: k, plan: '', coverage: [k], enabling: false, specPaths })), requirements: live.map((r) => ({ id: r.id, ...(r.ref !== undefined ? { ref: r.ref } : {}), ...(r.source !== undefined ? { source: r.source } : {}) })) });
  const ids = new Map<string, string[]>(), ambiguous = new Map<string, string[]>();
  for (const l of res.links) ids.set(l.from, [...(ids.get(l.from) ?? []), l.to]);
  for (const a of res.ambiguous) ambiguous.set(a.key, a.candidates);
  return { ids, unresolved: res.unresolved.map((u) => u.key), ambiguous };
}
