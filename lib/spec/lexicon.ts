// Language data of the spec reader. Every language fact (modal verbs, stop words, suffixes, abbreviations, lead-in phrases) lives in a JSON file
// under lib/spec/lexicon/ or in the config (`spec.lexicons.extra`); no code here or elsewhere names a language. Entries are phrases of folded
// words (no accents, lower case): `debe de` is two words in a row, `al menos ... siguientes` is two phrases in order with anything between, and a
// leading `^` pins the phrase to the start of a sentence. No regular expression is compiled from a lexicon.
import fs from 'node:fs';
import path from 'node:path';
import { fold, words } from './text.ts';

interface Phrase { parts: string[][]; anchored: boolean }
/** A set of phrases over folded words. */
export class PhraseSet {
  private readonly byFirst = new Map<string, Phrase[]>();
  readonly size: number;
  constructor(entries: readonly unknown[]) {
    let n = 0;
    for (const e of entries) {
      if (typeof e !== 'string' || e.length > 200) continue;
      const anchored = e.trimStart().startsWith('^'), body = anchored ? e.trimStart().slice(1) : e;
      const parts = body.split('...').map((p) => words(p)).filter((p) => p.length > 0);
      const first = parts[0]?.[0];
      if (first === undefined) continue;
      const list = this.byFirst.get(first) ?? [];
      list.push({ parts, anchored });
      this.byFirst.set(first, list);
      n++;
    }
    this.size = n;
  }
  /** How many phrases of the set `ws` holds, counted without overlap (the longest phrase at a place wins, and the next one starts after it): `se debe` is one, not two. With `first`, stops at the first. */
  hits(ws: readonly string[], first = false): number {
    if (this.size === 0) return 0;
    let n = 0;
    for (let i = 0; i < ws.length; i++) {
      let end = -1;
      for (const ph of this.byFirst.get(ws[i] as string) ?? []) {
        if (ph.anchored && i > 0) continue;
        end = Math.max(end, matchFrom(ws, i, ph));
      }
      if (end < 0) continue;
      n++;
      if (first) return n;
      i = end - 1;
    }
    return n;
  }
  has(ws: readonly string[]): boolean { return this.hits(ws, true) > 0; }
}
function at(ws: readonly string[], i: number, p: readonly string[]): boolean {
  if (i + p.length > ws.length) return false;
  for (let k = 0; k < p.length; k++) if (ws[i + k] !== p[k]) return false;
  return true;
}
/** The word index just after a match of `ph` that starts at `i`, or -1. */
function matchFrom(ws: readonly string[], i: number, ph: Phrase): number {
  let pos = i;
  for (const [idx, part] of ph.parts.entries()) {
    if (idx === 0) { if (!at(ws, pos, part)) return -1; pos += part.length; continue; }
    let found = -1;
    for (let j = pos; j + part.length <= ws.length; j++) if (at(ws, j, part)) { found = j; break; }
    if (found < 0) return -1;
    pos = found + part.length;
  }
  return pos;
}

export interface Lexicon {
  lang: string; stop: ReadonlySet<string>; suffixes: readonly string[]; /** how many suffixes `stemWord` may strip in a row (1 when the lexicon names none) */ stemPasses: number; abbr: ReadonlySet<string>;
  mandatory: PhraseSet; optional: PhraseSet; prohibition: PhraseSet; leadIn: PhraseSet; note: PhraseSet; gherkin: PhraseSet;
  /** phrases that make a lead line ask for the data a thing carries (`incluir`, `con los siguientes datos`): the verbless items under it are its attributes */
  attrLead: PhraseSet;
  /** finite verb forms and other words whose presence says an item is a sentence, not a name; with the verbs and the infinitive suffixes, the only verb knowledge */
  verbHints: ReadonlySet<string>;
  verbs: ReadonlySet<string>; infSuffix: readonly string[]; moduleWords: ReadonlySet<string>;
  /** characters, besides capitals and digits, that start a sentence in this language (`¿¡` in Spanish) */
  openers: string;
  /** false when the language has no modal phrase at all (nothing can be read as a requirement: NO_LEXICON) */
  usable: boolean;
  /** a list item of at most this many words with no verb is a heading or a name (a fragment), not a requirement; 0: never */
  fragmentWords: number;
  /** words that mark a line citation (`l`, `linea`, `line`, `p`), words that join two cited places (`y`, `and`), and words that stand for `to` in a range (`a`, `to`); folded */
  citeMarkers: readonly string[]; citeJoiners: readonly string[]; citeTo: readonly string[];
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 500) : []);
const LANG = /^[a-z]{2,3}$/;
const DIR = path.join(import.meta.dirname, 'lexicon');

/** Builds a lexicon from parsed JSON (a shipped file or a config entry): anything that is not a list of strings counts as empty. */
export function buildLexicon(lang: string, j: Record<string, unknown>): Lexicon {
  const set = (k: string): PhraseSet => new PhraseSet(strs(j[k]));
  const mandatory = set('mandatory');
  return {
    lang, stop: new Set(strs(j.stopwords).map(fold)), suffixes: strs(j.suffixes).map(fold).sort((a, b) => b.length - a.length || (a < b ? -1 : 1)), abbr: new Set(strs(j.abbreviations).map(fold)), stemPasses: typeof j.stem_passes === 'number' && Number.isInteger(j.stem_passes) ? Math.min(Math.max(j.stem_passes, 1), 3) : 1,
    mandatory, attrLead: set('attribute_lead'), verbHints: new Set(strs(j.verb_hints).map(fold)), optional: set('optional'), prohibition: set('prohibition'), leadIn: set('lead_in'), note: set('note'), gherkin: set('gherkin'),
    verbs: new Set(strs(j.verbs).map(fold)), infSuffix: strs(j.infinitive_suffixes).map(fold), moduleWords: new Set(strs(j.module_words).map(fold)), openers: typeof j.sentence_openers === 'string' ? j.sentence_openers.slice(0, 20) : '', usable: mandatory.size > 0,
    fragmentWords: typeof j.fragment_max_words === 'number' && Number.isInteger(j.fragment_max_words) ? Math.min(Math.max(j.fragment_max_words, 0), 30) : 0,
    citeMarkers: strs(j.cite_markers).map(fold).filter((m) => /^[\p{L}]{1,12}$/u.test(m)), citeJoiners: strs(j.cite_joiners).map(fold).filter((m) => /^[\p{L}]{1,12}$/u.test(m)), citeTo: strs(j.cite_to).map(fold).filter((m) => /^[\p{L}]{1,12}$/u.test(m)),
  };
}
const shipped = new Map<string, Lexicon | null>();
/** The shipped lexicon of a language, or null when there is none (or the name is not a language code). */
export function shippedLexicon(lang: string): Lexicon | null {
  if (!LANG.test(lang)) return null;
  const hit = shipped.get(lang);
  if (hit !== undefined) return hit;
  let lex: Lexicon | null = null;
  try {
    const j: unknown = JSON.parse(fs.readFileSync(path.join(DIR, `${lang}.json`), 'utf8'));
    if (j !== null && typeof j === 'object' && !Array.isArray(j)) lex = buildLexicon(lang, j as Record<string, unknown>);
  } catch { lex = null; }
  shipped.set(lang, lex);
  return lex;
}
/** The languages that ship a lexicon, sorted. */
export const shippedLangs = (): string[] => fs.readdirSync(DIR).filter((f) => /^[a-z]{2,3}\.json$/.test(f)).map((f) => f.slice(0, -5)).sort();

/** The lexicon to read a document of `lang` with: the config's entry laid over the shipped one (a list it names replaces the shipped list) or the shipped one alone; null when neither exists. */
export function lexiconFor(lang: string, extra: Readonly<Record<string, Record<string, unknown>>> = {}): Lexicon | null {
  const own = Object.hasOwn(extra, lang) ? extra[lang] : undefined;
  if (own === undefined) return shippedLexicon(lang);
  return buildLexicon(lang, { ...(rawShipped(lang) ?? {}), ...own });
}
function rawShipped(lang: string): Record<string, unknown> | null {
  if (!LANG.test(lang)) return null;
  try { const j: unknown = JSON.parse(fs.readFileSync(path.join(DIR, `${lang}.json`), 'utf8')); return j !== null && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null; } catch { return null; }
}
/** A word without its suffix (the longest suffix of the lexicon that leaves at least four letters); the lexicon's own stemming, shared by the module names and the proposer. */
export function stemWord(w: string, lex: Lexicon | null): string {
  if (lex === null) return w;
  let cur = w;
  for (let pass = lex.stemPasses; pass > 0; pass--) {
    const s = lex.suffixes.find((x) => cur.length - x.length >= 4 && cur.endsWith(x));
    if (s === undefined) break;
    cur = cur.slice(0, -s.length);
  }
  return cur;
}
/** The content words of a name, folded and stemmed, without stop words: `ARREGLOS DE PAGO` and `Arreglo de pago` have the same key. */
export function nameKey(name: string, lex: Lexicon | null): Set<string> {
  return new Set(words(name).filter((w) => lex === null || !lex.stop.has(w)).map((w) => stemWord(w, lex)));
}
/** The language of a text by stop-word votes over the given lexicons: the one with most hits when it has at least `min` and beats the next; else null. */
export function guessLang(text: string, lexicons: readonly Lexicon[], min = 3): string | null {
  const ws = words(text);
  let best: [string, number] | null = null, second = -1;
  for (const lx of lexicons) {
    if (lx.stop.size === 0) continue;
    let n = 0;
    for (const w of ws) if (lx.stop.has(w)) n++;
    if (best === null || n > best[1]) { if (best !== null) second = best[1]; best = [lx.lang, n]; } else if (n > second) second = n;
  }
  return best !== null && best[1] >= min && best[1] > second ? best[0] : null;
}
