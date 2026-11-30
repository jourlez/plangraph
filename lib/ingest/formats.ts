// Document shapes that a project may configure (config.json `decisions`, `errata`, `registers`), each with a neutral default. A key that is not
// usable (wrong type, over 200 characters, a pattern that does not compile, can match nothing, or that the backtracking guard in
// lib/regexsafe.ts refuses) is reported by name only (`BAD_CONFIG decisions.id_pattern`, never the value) and its default is used. Pure; no I/O.
import { regexSafe } from '../regexsafe.ts';
import { DEFAULT_CRITERIA } from './requirements.ts';

const MAX_PATTERN = 200, MAX_WORDS = 20, MAX_WORD = 60;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Strings a pattern is tried on: a usable pattern never matches the empty string there (`(?=\S)`, `\b`, `^` and `$` match with length 0 and are refused). */
const PROBES = ['D1', 'x', ' ', 'a-1', '1', 'DEC-3 text', '- [a](b.md#c)'];
/** A user pattern is usable when it is a string of 1 to 200 characters that compiles, passes the backtracking guard, consumes at least one character wherever it matches (also on probe strings), and has at least `groups` capture groups. */
export function usablePattern(p: unknown, groups = 0): p is string {
  if (typeof p !== 'string' || !p || p.length > MAX_PATTERN || !regexSafe(p)) return false;
  try {
    const re = new RegExp(`(?:${p})|`, 'u'), n = (re.exec('') as RegExpExecArray).length - 1;
    if (n < groups || new RegExp(`^(?:${p})$`, 'u').test('')) return false;
    const g = new RegExp(p, 'gu');
    for (const s of PROBES) for (const m of s.matchAll(g)) if (m[0].length === 0) return false;
    return true;
  } catch { return false; }
}

/** The words as a safe alternation source: each is matched literally, case-insensitively with the flag `i`, a space matches any whitespace, a vowel matches its accented form. */
export function wordsAlternation(words: readonly string[], fold: boolean): string {
  const cls: Record<string, string> = { a: '[aáàâä]', e: '[eéèêë]', i: '[iíìîï]', o: '[oóòôö]', u: '[uúùûü]' };
  return words.map((w) => w.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().split(/\s+/).map((t) => [...t].map((c) => (fold && cls[c] ? cls[c] : c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))).join('')).join('\\s+')).join('|');
}

function wordList(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_WORDS) return null;
  const out: string[] = [];
  for (const w of v as unknown[]) { if (typeof w !== 'string' || w.length > MAX_WORD || /[\u0000-\u001f]/.test(w) || !w.normalize('NFD').replace(/[̀-ͯ]/g, '').trim()) return null; out.push(w); }
  return out;
}

/** A config section: undefined is absent (no problem); anything but an object is `bad` (the section name is reported). */
function section(cfg: unknown, name: string): { sec: Record<string, unknown>; bad: string[] } {
  const v = isObj(cfg) ? cfg[name] : undefined;
  if (v === undefined) return { sec: {}, bad: [] };
  return isObj(v) ? { sec: v, bad: [] } : { sec: {}, bad: [`BAD_CONFIG ${name}`] };
}

// ---- decisions ----
const BASE_DECISION_ID = '(?:D|DEC|ADR)-?\\d+';
/** The default decision id: anything the criteria id pattern (config `requirements.id_pattern`, default CA or AC ids) accepts is not a decision id. */
const defaultDecisionId = (criteria: string): string => `(?!(?:${criteria})(?![A-Za-z0-9_]))${BASE_DECISION_ID}`;
export const DEFAULT_DECISION_ID = defaultDecisionId(DEFAULT_CRITERIA.idPattern);
/** A bullet whose first token links `path#fragment`: a plain index of `[text](file.md)` links is not an entry. */
export const DEFAULT_DECISION_ENTRY = '^[-*+]\\s+\\[[^\\]]+\\]\\(([^)\\s#]{1,300}#[^)\\s]{1,200})\\)';
export const DEFAULT_ANSWER_MARKER: readonly string[] = ['Decisión tomada', 'Decision made', 'Decided'];

export interface DecisionFormat {
  /** The id pattern source. */
  idSrc: string;
  /** A whole cell or token is an id. */
  id: RegExp;
  /** The head of a generated entry; group 1 is the link target. */
  entry: RegExp;
  /** The answer marker (global, case-insensitive): group 1 the words, group 2 the id (optional), the LAST group the parenthesised note (optional). */
  marker: RegExp;
  /** A bullet that starts with an id: group 1 is the id; the match ends where the title starts. */
  bullet: RegExp;
  /** Long rows that start with an id (table or bullet): reported, never cut. */
  tableHead: RegExp; bulletHead: RegExp;
  /** An id as a whole word, global, group 1 the id (used by readers that look for decision ids inside text). */
  inText: RegExp;
}

export function buildDecisionFormat(idSrc: string, entrySrc: string, words: readonly string[]): DecisionFormat {
  return {
    idSrc,
    id: new RegExp(`^(?:${idSrc})$`, 'u'),
    entry: new RegExp(`^(?:${entrySrc})`, 'u'),
    marker: new RegExp(`(?<!\\p{L})(${wordsAlternation(words, true)})(?!\\p{L})(?:[\\s:(]{0,4}(${idSrc})(?![A-Za-z0-9]))?(?:\\s*\\(([^)]{0,40})\\))?`, 'giu'),
    bullet: new RegExp(`^(?:[-*+]|\\d+[.)])\\s+\\**(${idSrc})(?![A-Za-z0-9])\\**\\s*[:.)\\-–—]?\\s*`, 'u'),
    tableHead: new RegExp(`^\\|\\s*(?:${idSrc})(?![A-Za-z0-9_])`, 'u'),
    bulletHead: new RegExp(`^(?:[-*+]|\\d+[.)])\\s+\\**(?:${idSrc})(?![A-Za-z0-9_])`, 'u'),
    inText: new RegExp(`(?<![A-Za-z0-9_-])(${idSrc})(?![A-Za-z0-9_])`, 'gu'),
  };
}
export const DEFAULT_DECISION_FORMAT: DecisionFormat = buildDecisionFormat(DEFAULT_DECISION_ID, DEFAULT_DECISION_ENTRY, DEFAULT_ANSWER_MARKER);

/** The decisions format from `config.decisions` (id_pattern, entry_pattern, answer_marker); never throws. `bad` lists `BAD_CONFIG decisions.<key>` lines. */
export function readDecisionFormat(cfg: unknown): { fmt: DecisionFormat; bad: string[] } {
  const { sec, bad } = section(cfg, 'decisions');
  const rq = isObj(cfg) && isObj(cfg.requirements) ? cfg.requirements.id_pattern : undefined, crit = usablePattern(rq) ? rq : DEFAULT_CRITERIA.idPattern;
  let id = defaultDecisionId(crit), entry = DEFAULT_DECISION_ENTRY, words: readonly string[] = DEFAULT_ANSWER_MARKER;
  if (sec.id_pattern !== undefined) { if (usablePattern(sec.id_pattern)) id = sec.id_pattern; else bad.push('BAD_CONFIG decisions.id_pattern'); }
  if (sec.entry_pattern !== undefined) { if (usablePattern(sec.entry_pattern, 1)) entry = sec.entry_pattern; else bad.push('BAD_CONFIG decisions.entry_pattern'); }
  if (sec.answer_marker !== undefined) { const w = wordList(sec.answer_marker); if (w) words = w; else bad.push('BAD_CONFIG decisions.answer_marker'); }
  if (id === DEFAULT_DECISION_ID && entry === DEFAULT_DECISION_ENTRY && words === DEFAULT_ANSWER_MARKER) return { fmt: DEFAULT_DECISION_FORMAT, bad };
  try { return { fmt: buildDecisionFormat(id, entry, words), bad }; } catch { return { fmt: DEFAULT_DECISION_FORMAT, bad: [...bad, 'BAD_CONFIG decisions'] }; }
}

/** The ids that `ingest history-reqs` reads as decisions in commit messages and criterion text: the decisions id pattern or the errata id pattern, as a whole token (global).
 * A token shaped like a ticket key (`ABC-12`) stays a ticket when neither pattern is configured: `tickets` tells the caller to drop those. */
export function readHistoryIds(cfg: unknown): { re: RegExp; tickets: boolean; bad: string[] } {
  const d = readDecisionFormat(cfg), e = readErrataFormat(cfg), sd = isObj(cfg) && isObj(cfg.decisions) ? cfg.decisions : {}, se = isObj(cfg) && isObj(cfg.errata) ? cfg.errata : {};
  const dSrc = d.fmt.idSrc, eSrc = e.fmt.idSrc, configured = (usablePattern(sd.id_pattern) || usablePattern(se.id_pattern));
  const bad = [...d.bad, ...e.bad].filter((b) => b === 'BAD_CONFIG decisions.id_pattern' || b === 'BAD_CONFIG decisions' || b === 'BAD_CONFIG errata.id_pattern' || b === 'BAD_CONFIG errata');
  return { re: new RegExp(`(?<![A-Za-z0-9_-])(?:${dSrc}|${eSrc})(?![A-Za-z0-9_])`, 'gu'), tickets: !configured, bad };
}

// ---- errata ----
export const DEFAULT_ERRATA_ID = 'E\\d+';
export const DEFAULT_ERRATA_COLUMNS = { where: ['where', 'donde', 'ubicacion', 'lugar'], wrong: ['wrong', 'incorrect', 'error', 'equivoc'], correct: ['correct', 'corrig'] } as const;
export interface ErrataFormat { idSrc: string; id: RegExp; where: RegExp; wrong: RegExp; correct: RegExp }
const plain = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const colRe = (words: readonly string[]): RegExp => new RegExp(words.map((w) => plain(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
export const DEFAULT_ERRATA_FORMAT: ErrataFormat = { idSrc: DEFAULT_ERRATA_ID, id: new RegExp(`^(?:${DEFAULT_ERRATA_ID})$`), where: colRe(DEFAULT_ERRATA_COLUMNS.where), wrong: colRe(DEFAULT_ERRATA_COLUMNS.wrong), correct: colRe(DEFAULT_ERRATA_COLUMNS.correct) };

/** The errata format from `config.errata`: `id_pattern` and `columns` ({where, wrong, correct}: word lists; a header cell that contains one of the words, accents and case ignored, is that column). */
export function readErrataFormat(cfg: unknown): { fmt: ErrataFormat; bad: string[] } {
  const { sec, bad } = section(cfg, 'errata');
  let idSrc = DEFAULT_ERRATA_ID, cols: { where: readonly string[]; wrong: readonly string[]; correct: readonly string[] } = DEFAULT_ERRATA_COLUMNS;
  if (sec.id_pattern !== undefined) { if (usablePattern(sec.id_pattern)) idSrc = sec.id_pattern; else bad.push('BAD_CONFIG errata.id_pattern'); }
  if (sec.columns !== undefined) {
    const c = isObj(sec.columns) ? sec.columns : null, next = { ...DEFAULT_ERRATA_COLUMNS } as { where: readonly string[]; wrong: readonly string[]; correct: readonly string[] };
    let ok = c !== null;
    for (const k of ['where', 'wrong', 'correct'] as const) {
      if (c?.[k] === undefined) continue;
      const w = wordList(c[k]);
      if (w && w.some((x) => plain(x).trim())) next[k] = w; else ok = false;
    }
    if (c !== null) for (const k of Object.keys(c)) if (k !== 'where' && k !== 'wrong' && k !== 'correct') ok = false;
    if (ok) cols = next; else bad.push('BAD_CONFIG errata.columns');
  }
  if (idSrc === DEFAULT_ERRATA_ID && cols === DEFAULT_ERRATA_COLUMNS) return { fmt: DEFAULT_ERRATA_FORMAT, bad };
  try { return { fmt: { idSrc, id: new RegExp(`^(?:${idSrc})$`, 'u'), where: colRe(cols.where), wrong: colRe(cols.wrong), correct: colRe(cols.correct) }, bad }; } catch { return { fmt: DEFAULT_ERRATA_FORMAT, bad: [...bad, 'BAD_CONFIG errata'] }; }
}

// ---- registers ----
export interface RegisterFormat { id: RegExp; near: RegExp }
/** `TES-02`, and an area letter with a kind letter: `R-Q1`, `CT-Q10`, `P-C3`. */
export const DEFAULT_REGISTER_FORMAT: RegisterFormat = { id: /^(?:[A-Z]{2,5}-\d+|[A-Z]{1,5}-[A-Z]{1,2}\d+)$/, near: /^(?:[A-Za-z]{2,5}-\d+|[A-Za-z]{1,5}-[A-Za-z]{1,3}\d+)[A-Za-z0-9._]*$/ };

/** The register format from `config.registers.id_pattern`. A custom pattern's near-miss test is the pattern, case-insensitive, followed by more id characters. */
export function readRegisterFormat(cfg: unknown): { fmt: RegisterFormat; bad: string[] } {
  const { sec, bad } = section(cfg, 'registers');
  if (sec.id_pattern === undefined) return { fmt: DEFAULT_REGISTER_FORMAT, bad };
  if (!usablePattern(sec.id_pattern)) return { fmt: DEFAULT_REGISTER_FORMAT, bad: [...bad, 'BAD_CONFIG registers.id_pattern'] };
  try { return { fmt: { id: new RegExp(`^(?:${sec.id_pattern})$`, 'u'), near: new RegExp(`^(?:${sec.id_pattern})[A-Za-z0-9._]*$`, 'iu') }, bad }; } catch { return { fmt: DEFAULT_REGISTER_FORMAT, bad: [...bad, 'BAD_CONFIG registers.id_pattern'] }; }
}
