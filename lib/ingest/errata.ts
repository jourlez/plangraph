// Errata and conflict findings. Two readers, both pure (no I/O, no store writes; ingest errata gives the stored requirements and decisions and
// writes the nodes):
//  1. An errata table, one row `E1 | spec line | correction`, gives one `finding` node: kind 'conflict', left = the spec file:line the row corrects,
//     right = this file:line, refs = the criterion ids on the row, state 'candidate', linked `affects` (attrs.why 'erratum') to each criterion.
//  2. Heuristic candidates: a line that names a criterion or decision id and a conflict word (contradice, contradicts, corregido, no coincide,
//     errata, does not match) becomes a `finding` with origin 'heuristic', state 'candidate'. It is a lead for the owner, never a fact: nothing is
//     resolved, confirmed or dropped here, and its text is the line as written (untrusted, fenced when printed).
// An id the store no longer holds is STALE_REF (reported; a candidate left with no live id is not written). Ids are seeded from the repo path and
// the row id (or the whole normalized line), never from a line number, so a second run writes the same nodes; a moved file gets new ones.
import { newId } from '../store2/layout.ts';
import type { Node } from '../store2/pg.ts';
import { MAX_DOC_BYTES, cleanSource } from './adr.ts';
import { ROW_MAX, criteriaOf, knownStems, refsInDetailed, resolveRefs, specOf, stemOf, type ReqLite } from './refresolve.ts';
import { citeStem } from './decisions.ts';

export interface ErrataProblem { code: 'TOO_LARGE' | 'STALE_REF' | 'AMBIGUOUS_REF' | 'NO_REF' | 'DUP_REF' | 'ROW_TOO_LONG'; line: number; ref?: string; message: string }
export interface Candidate { line: number; word: string; refs: string[] }
export interface ErrataResult { nodes: Node[]; problems: ErrataProblem[]; tableRows: number; candidates: Candidate[] }
export interface DecisionLite { id: string; ref?: string; source?: string; title?: string }

// `corregido` and `errata` are not here: an errata table has its own reader, and those words flood register text.
export const CONFLICT_RE = /\b(contradice|contradicen|contradicts?|contradict|no coincide|does not match|doesn['’]t match)\b/i;
/** A negated contradiction (`no contradice`, `does not contradict`) is not a conflict. */
const NEGATED = /(?:\b(?:no|nunca|jam[aá]s|not|never)\s+(?:se\s+)?|\b(?:does|do|did)\s+not\s+|n['’]t\s+)contradic/i;
/** A line whose status says the matter is settled is not a lead. */
const SETTLED = /\b(?:resuelt[oa]s?|aplicad[oa]s?|cerrad[oa]s?|resolved|applied|closed)\b/i;
const TEXT_MAX = 500;
const normLine = (s: string): string => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const tidy = (s: string): string => s.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const cellsOf = (line: string): string[] => { const c = line.split(/(?<!\\)\|/).map((x) => x.replace(/\\\|/g, '|').trim()); if (c[0] === '') c.shift(); if (c.length && c[c.length - 1] === '') c.pop(); return c; };
const lineNo = (s: string): number | undefined => { const m = /(?::|\b(?:l[ií]nea|line|ln|l)\.?\s*)(\d{1,6})\b/i.exec(s); return m ? Number(m[1]) : undefined; };

export function parseErrata(text: string, path: string, reqs: readonly ReqLite[] = [], decisions: readonly DecisionLite[] = []): ErrataResult {
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) return { nodes: [], tableRows: 0, candidates: [], problems: [{ code: 'TOO_LARGE', line: 0, message: `errata document over ${MAX_DOC_BYTES / 1024} KiB: not read` }] };
  const stems = knownStems(reqs), crit = criteriaOf(reqs), reqById = new Map(reqs.map((r) => [r.id, r] as const));
  const specPaths = (stem: string): string[] => [...new Set(crit.filter((r) => typeof r.source === 'string' && stemOf(r.source) === stem).map((r) => specOf(r.source as string)))];
  const here = cleanSource(path) ?? 'errata';
  const nodes: Node[] = [], problems: ErrataProblem[] = [], candidates: Candidate[] = [], tableLines = new Set<number>(), seen = new Set<string>();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fence = false;
  const fenced = new Set<number>();
  lines.forEach((raw, i) => { const l = raw.trim(); if (l.startsWith('```') || l.startsWith('~~~')) { fence = !fence; fenced.add(i + 1); } else if (fence) fenced.add(i + 1); });
  const links = (ids: string[], why: string): Array<{ rel: string; to: string; to_type: string; attrs: { why: string } }> => [...new Set(ids)].sort().map((to) => ({ rel: 'affects', to, to_type: 'requirement', attrs: { why } }));

  // 1. the table
  lines.forEach((raw, i) => {
    const l = raw.trim(), n = i + 1;
    if (!l.startsWith('|') || fenced.has(n)) return;
    const c = cellsOf(l), ref = tidy(c[0] ?? '');
    if (!/^E\d+$/.test(ref)) return;
    tableLines.add(n);
    if (l.length > ROW_MAX) { problems.push({ code: 'ROW_TOO_LONG', line: n, ref, message: `${ref} row over ${ROW_MAX} characters: not read` }); return; }
    if (seen.has(ref)) { problems.push({ code: 'DUP_REF', line: n, ref, message: `${ref} repeats an earlier row: the first is kept` }); return; }
    seen.add(ref);
    const specCell = tidy(c[1] ?? ''), correction = tidy(c.slice(2).join(' | '));
    const stem = citeStem(specCell, stems), { refs: ids, competing } = refsInDetailed(`${specCell} ${correction}`, stems, stem), r = resolveRefs(reqs, ids);
    for (const c of competing) problems.push({ code: 'AMBIGUOUS_REF', line: n, ref: c, message: `${ref} names ${c} with two different specs around it` });
    for (const u of r.unresolved) problems.push({ code: 'STALE_REF', line: n, ref: u, message: `${ref} names ${u}, no such criterion is stored` });
    for (const a of r.ambiguous.keys()) problems.push({ code: 'AMBIGUOUS_REF', line: n, ref: a, message: `${ref} names ${a}, more than one spec holds it` });
    if (!ids.length && !competing.length) problems.push({ code: 'NO_REF', line: n, message: `${ref} names no criterion id` });
    const file = stem !== undefined ? (specPaths(stem).length === 1 ? specPaths(stem)[0] as string : cleanSource(/[A-Za-z0-9._/-]+\.md/i.exec(specCell)?.[0] ?? '') ?? `${stem}.md`) : undefined, ln = lineNo(specCell);
    const to = [...r.ids.values()].flat();
    const node: Node = {
      id: newId('finding', `${here}/${ref}`), kind: 'conflict', ref, origin: 'erratum', state: 'candidate', derivation: 'extracted',
      left: file !== undefined ? `${file}${ln !== undefined ? `:${ln}` : ''}` : cap(specCell, 120), right: `${here}:${n}`, refs: ids, text: cap(correction, TEXT_MAX), source: here,
    };
    if (to.length) node.links = links(to, 'erratum');
    nodes.push(node);
  });

  // 2. heuristic candidates: every other line with an id and a conflict word
  const decByRef = new Map<string, DecisionLite[]>();
  for (const d of decisions) if (typeof d.ref === 'string') decByRef.set(d.ref, [...(decByRef.get(d.ref) ?? []), d]);
  lines.forEach((raw, i) => {
    const n = i + 1, l = raw.trim();
    if (tableLines.has(n) || fenced.has(n) || l === '') return;
    const w = CONFLICT_RE.exec(l);
    if (!w) return;
    if (l.length > ROW_MAX) { problems.push({ code: 'ROW_TOO_LONG', line: n, message: `line over ${ROW_MAX} characters: not read` }); return; }
    if ((/contradic/i.test(w[1] as string) && NEGATED.test(l)) || SETTLED.test(l)) return;
    const { refs: crits, competing } = refsInDetailed(l, stems, citeStem(l, stems));
    for (const c of competing) problems.push({ code: 'AMBIGUOUS_REF', line: n, ref: c, message: `${c} has two different specs around it` });
    const dids = decisions.length ? [...new Set([...l.matchAll(/(?<![A-Za-z0-9_-])((?:K|D)\d+)(?![A-Za-z0-9_])/g)].map((m) => m[1] as string))] : [];
    if (!crits.length && !dids.length) return;
    const r = resolveRefs(reqs, crits), to: string[] = [], good: string[] = [];
    let right: string | undefined;
    for (const c of crits) {
      const ids = r.ids.get(c);
      if (ids?.length) { good.push(c); to.push(...ids); const req = reqById.get(ids[0] as string); right ??= typeof req?.source === 'string' ? specOf(req.source) : undefined; }
      else if (r.ambiguous.has(c)) problems.push({ code: 'AMBIGUOUS_REF', line: n, ref: c, message: `${c} is held by more than one spec` });
      else problems.push({ code: 'STALE_REF', line: n, ref: c, message: `${c} no longer exists in the store` });
    }
    for (const d of dids) {
      const hit = decByRef.get(d);
      if (hit?.length === 1) { good.push(d); to.push((hit[0] as DecisionLite).id); right ??= (hit[0] as DecisionLite).source; }
      else problems.push({ code: hit ? 'AMBIGUOUS_REF' : 'STALE_REF', line: n, ref: d, message: hit ? `${d} is held by more than one decision list` : `${d} is not a stored decision` });
    }
    if (!good.length) return;
    candidates.push({ line: n, word: (w[1] as string).toLowerCase(), refs: good });
    const node: Node = {
      id: newId('finding', `${here}/candidate/${normLine(l)}`), kind: 'conflict', origin: 'heuristic', state: 'candidate', derivation: 'inferred',
      left: `${here}:${n}`, refs: good, text: cap(tidy(l), TEXT_MAX), source: here,
    };
    if (right !== undefined) node.right = right;
    node.links = links(to, 'candidate');
    if (!nodes.some((x) => x.id === node.id)) nodes.push(node);
  });
  return { nodes, problems, tableRows: seen.size, candidates };
}
