// Line citations: a project requirement that says which statement of a specification it implements, inside its own text (`(E L1269-1270)`, `lines 12 to 15`).
// A citation is deterministic evidence, stronger than any word overlap, so the proposer lists it first (band `cited`). Everything language-specific is data:
// the marker words (`l`, `linea`, `line`), the words that join two places (`y`, `and`) and the word for `to` come from the lexicons and the config
// (`spec.link.cite`); the labels that say which document a citation is about come from the config. The reader folds the text (no accents, lower case) and
// finds a marker word, a number right after it (`L12`, `linea 12`, `l. 12`), an optional range (`-`, a dash, or a `to` word) and, after a comma, a
// semicolon or a joiner, more places that repeat the marker. A bare number after a comma is not a place (`L12, 2 cases`). A page is not a line:
// `p. 12` is not read unless the project lists `p` as a marker for a document whose line numbers are pages. Pure: no I/O.
import { fold } from './text.ts';

export interface CiteSpec {
  markers: readonly string[]; joiners: readonly string[]; to: readonly string[];
  /** document id -> the labels that tell a citation is about that document (folded on use); an empty label stands for a citation with none */
  labels: ReadonlyMap<string, readonly string[]>;
  /** the ids of the documents of the project: a citation with no label is about the only document, when there is one */
  docs: readonly string[];
}
export interface Cite { label: string; from: number; to: number }
export interface CiteHit { req: string; target: string; from: number; to: number; kind: 'exact' | 'range'; label: string }
export interface Span { id: string; doc: string; line: number; end: number }

/** The widest range of lines a citation may name: a wider one names a section, not a place. */
export const CITE_MAX_LINES = 100;
const MAX_NUM = 9_999_999, MAX_TEXT = 20000;
const DASH = '[-\\u2010-\\u2015\\u2212]';
const alt = (xs: readonly string[]): string => [...new Set(xs)].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).join('|');

/** The citations a text holds, in order, with the label (folded; empty when none) each one carries. */
export function parseCites(text: string, spec: Pick<CiteSpec, 'markers' | 'joiners' | 'to' | 'labels'>): Cite[] {
  if (spec.markers.length === 0) return [];
  const f = fold(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text).replace(/\s+/g, ' ');
  const marker = alt(spec.markers), first = new RegExp(`(?<![\\p{L}\\p{N}])(?:${marker})\\.?\\s*(\\d{1,7})(?![\\p{L}\\p{N}])`, 'gu');
  const range = new RegExp(`\\s*(?:${DASH}|(?:${spec.to.length > 0 ? alt(spec.to) : '(?!)'})(?![\\p{L}\\p{N}]))\\s*(?:(?:${marker})\\.?\\s*)?(\\d{1,7})(?![\\p{L}\\p{N}])`, 'uy');
  const labels = [...new Set([...spec.labels.values()].flat().map((l) => fold(l).replace(/\s+/g, ' ').trim()).filter((l) => l !== ''))].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const join = new RegExp(`^[\\s,;]*(?:(?:${spec.joiners.length > 0 ? alt(spec.joiners) : '(?!)'})[\\s,;]*)?$`, 'u');
  const out: Cite[] = [];
  let prevEnd = -1, prevLabel = '';
  for (let m = first.exec(f); m !== null; m = first.exec(f)) {
    const a = Math.min(Number(m[1]), MAX_NUM);
    let end = m.index + m[0].length, b = a;
    range.lastIndex = end;
    const r = range.exec(f);
    if (r !== null && Number(r[1]) >= a) { b = Math.min(Number(r[1]), MAX_NUM); end = range.lastIndex; }
    first.lastIndex = end;
    const before = f.slice(Math.max(0, m.index - 60), m.index).replace(/[\s:]+$/, '');
    let label = labels.find((l) => before.endsWith(l) && !/[\p{L}\p{N}]/u.test(before[before.length - l.length - 1] ?? ' ')) ?? '';
    if (label === '' && prevEnd >= 0 && join.test(f.slice(prevEnd, m.index))) label = prevLabel;
    out.push({ label, from: a, to: b });
    prevEnd = end; prevLabel = label;
  }
  return out;
}

/** Does a citation with `label` speak about document `doc`? A label names its documents in the config; no label speaks about the only document when the config names no labels at all, or about one that lists the empty label. */
export function speaksAbout(spec: Pick<CiteSpec, 'labels' | 'docs'>, doc: string, label: string): boolean {
  const own = (spec.labels.get(doc) ?? []).map((l) => fold(l).replace(/\s+/g, ' ').trim());
  if (label !== '') return own.includes(label);
  // no label: the only document, but not when the project names labels (it tells its documents apart, so a citation with none, or with a label of nobody's, is not guessed)
  return own.includes('') || (spec.docs.length === 1 && spec.docs[0] === doc && [...spec.labels.values()].every((l) => l.length === 0));
}

/**
 * The statements each target cites. A citation reaches the statements of its document whose lines [line, end] meet the cited range. It is `exact` for a
 * statement that holds the whole cited range, and `range` for any other: when one range meets several statements, each gets the candidate, marked `range`,
 * and nothing is guessed. A citation wider than CITE_MAX_LINES, or reaching no statement, gives nothing.
 */
export function resolveCites(targets: readonly { id: string; text: string }[], spans: readonly Span[], spec: CiteSpec): CiteHit[] {
  const byDoc = new Map<string, Span[]>();
  for (const s of spans) { const l = byDoc.get(s.doc) ?? []; l.push(s); byDoc.set(s.doc, l); }
  const out: CiteHit[] = [], seen = new Set<string>();
  for (const t of targets) {
    for (const c of parseCites(t.text, spec)) {
      if (c.to - c.from + 1 > CITE_MAX_LINES) continue;
      for (const [doc, list] of byDoc) {
        if (!speaksAbout(spec, doc, c.label)) continue;
        for (const s of list) {
          if (s.end < c.from || s.line > c.to) continue;
          const key = `${s.id}\u0000${t.id}`;
          const kind = s.line <= c.from && c.to <= s.end ? 'exact' : 'range', old = seen.has(key);
          if (old) { const i = out.findIndex((h) => h.req === s.id && h.target === t.id); if (kind === 'exact' && (out[i] as CiteHit).kind === 'range') out[i] = { req: s.id, target: t.id, from: c.from, to: c.to, kind, label: c.label }; continue; }
          seen.add(key);
          out.push({ req: s.id, target: t.id, from: c.from, to: c.to, kind, label: c.label });
        }
      }
    }
  }
  return out;
}
