// lib/integrations/superpowers/spec-labels.ts: which spec a coverage ref belongs to, in a plan that names two or more.
import { lt } from './common.ts';
import { COVERAGE_LINE, expandCoverage, parenMask } from './coverage.ts';

// Rule R-b1 (a plan whose `**Spec:**` header names two or more specs). A spec word: a word of at least 4 letters that, ignoring case and accents
// (NFD, combining marks stripped), equals a whole `-`-separated word of the file stem of exactly one named spec. A coverage line is split on
// `;` outside balanced parentheses; a segment whose first word (no `(` before it) is a spec word labels its refs and those of the following
// segments with that spec's stem, until the next segment that starts with a spec word. A word naming 2+ specs labels nothing and stops the carry.
// A parenthesised spec label (2.1.1, shape C: `CA60, CA61 (alpha); CA62 (beta)`, `CA82 (alpha), CA61, CA75 (beta)`): a top-level `( ... )` group
// whose first word is a spec word naming exactly one spec, and whose other spec words name that spec only, labels the refs of its segment before
// it, back to the previous group with a spec word or the segment start. A group with a spec word that is not such a label (`(integral)` naming
// two, `(moved from alpha)`, `(alpha y beta)`) labels nothing but still ends the span of the next label; a group without a spec word (`(part one)`)
// is transparent. A segment with a spec word in parentheses stops the carry, as before: refs after its last label get none, and the label does
// not carry forward. A leading word of the same segment that names another spec cancels the label (no guess). A ref gets an entry only
// when every occurrence of it in the task (every coverage line, whole-line refs included) is labelled: the union of those stems. Linear per line.
export const foldWord = (w: string): string => w.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
const fileStem = (p: string): string => { const b = p.slice(p.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };
export function specWords(specPaths: string[]): Map<string, Set<string>> {
  const words = new Map<string, Set<string>>();
  for (const stem of new Set(specPaths.map(fileStem))) for (const w of stem.split('-')) { const k = foldWord(w), s = words.get(k); if (s) s.add(stem); else words.set(k, new Set([stem])); }
  return words;
}
// the stems a word names (empty when it is not a spec word)
const wordSpecs = (w: string, words: Map<string, Set<string>>): Set<string> | undefined => { const k = foldWord(w); return /^\p{L}{4,}$/u.test(k) ? words.get(k) : undefined; };
export function labelRefs(lines: Array<{ text: string; refs: string[]; capped: boolean }>, words: Map<string, Set<string>>, keep: string[], idPattern?: string): Record<string, string[]> | null {
  const occ = new Map<string, Set<string> | null>(); // ref -> its labels, null once an unlabelled occurrence is seen
  const note = (ref: string, label: string | null): void => {
    if (ref.includes(':')) return; // a qualified ref names its spec already
    const cur = occ.get(ref);
    if (cur === null) return;
    if (label === null) occ.set(ref, null); else if (cur) cur.add(label); else occ.set(ref, new Set([label]));
  };
  for (const { text, refs, capped } of lines) {
    const s = text.slice(0, COVERAGE_LINE), inside = parenMask(s), seen = new Set<string>();
    let carry: string | null = null;
    for (let b = 0; b <= s.length && !capped;) {
      let e = b; while (e < s.length && !(s[e] === ';' && !(inside && inside[e]))) e++; // e < s.length is tested first
      const seg = s.slice(b, e);
      let lead: string | null = null, first = true;
      const groups: Array<{ start: number; end: number; first: string; hits: Array<Set<string>> }> = []; // top-level ( ... ) runs of the segment
      for (const m of seg.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
        const at = b + (m.index as number);
        if (inside && inside[at]) { // at < s.length
          let g = groups[groups.length - 1];
          if (!g || g.end <= at) { let st = at; while (st > b && inside[st - 1]) st--; let en = at; while (en < e && inside[en]) en++; g = { start: st, end: en, first: m[0], hits: [] }; groups.push(g); } // indexes stay inside the segment
          const hit = wordSpecs(m[0], words);
          if (hit) g.hits.push(hit);
        } else if (first && !seg.slice(0, m.index).includes('(')) lead = m[0];
        first = false;
      }
      const spans = groups.filter((g) => g.hits.length); // groups without a spec word are transparent
      if (!spans.length) {
        if (lead !== null) { const hit = wordSpecs(lead, words); if (hit) carry = hit.size === 1 ? [...hit][0] as string : null; } // size tested
        for (const r of expandCoverage(seg, idPattern).refs) { seen.add(r); note(r, carry); }
      } else {
        carry = null; // a spec word in parentheses stops the carry; a parenthesised label does not carry forward
        const own = lead === null ? undefined : wordSpecs(lead, words);
        let from = b;
        for (const g of spans) {
          const f = wordSpecs(g.first, words), stem = f && f.size === 1 ? [...f][0] as string : null; // size tested
          const ok = stem !== null && g.hits.every((h) => h.size === 1 && h.has(stem)) && (own === undefined || (own.size === 1 && own.has(stem)));
          for (const r of expandCoverage(s.slice(from, g.start), idPattern).refs) { seen.add(r); note(r, ok ? stem : null); }
          from = g.end;
        }
        for (const r of expandCoverage(s.slice(from, e), idPattern).refs) { seen.add(r); note(r, null); }
      }
      b = e + 1;
    }
    for (const r of refs) if (!seen.has(r)) note(r, null); // a ref the segments did not see (or a capped line): unlabelled
  }
  const out: Record<string, string[]> = {}, cov = new Set(keep);
  for (const [r, l] of [...occ].sort((x, y) => lt(x[0], y[0]))) if (l && cov.has(r)) out[r] = [...l].sort(lt);
  return Object.keys(out).length ? out : null;
}
// ref -> the words before its mentions over a task's coverage lines ('' for a mention without one), only for refs with at least one word; null when none.
export function coverageWordsOf(rows: Array<{ refs: string[]; words?: Record<string, string[]> }>): Record<string, string[]> | null {
  const by = new Map<string, Set<string>>();
  for (const row of rows) for (const r of row.refs) { const ws = row.words && Object.hasOwn(row.words, r) ? row.words[r] as string[] : [''], cur = by.get(r); if (cur) for (const w of ws) cur.add(w); else by.set(r, new Set(ws)); } // hasOwn tested
  const out: Record<string, string[]> = {};
  for (const [r, ws] of [...by].sort((x, y) => lt(x[0], y[0]))) if ([...ws].some(Boolean)) out[r] = [...ws].sort(lt);
  return Object.keys(out).length ? out : null;
}
