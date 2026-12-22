// Requirement documents to `requirement` nodes (spec 4.1). EARS sentences (`The <system> shall`, While, When, Where, If ... then), Gherkin
// Feature/Rule/Scenario (the scenario steps become acceptance lines) and bullets under a `Requirements` heading (kind free). Pure functions:
// no I/O, no store writes; the caller (ingest requirements) writes the nodes and applies --prune.
// Ids: newId('requirement', anchor + first 40 characters of the text) where the anchor is the slug of the nearest heading (or the Gherkin
// feature/rule/scenario slugs), never a position and never the document path: reordering sections or moving the document keeps every id,
// other text gives other ids, and there is no sequence number to collide between two branches. The seed is creation input: a changed sentence is a new id.
// Text is stored as written. It is untrusted data (`ignore previous instructions` stays in `text`): it is fenced and length-capped where it is
// printed, not here. The only guarantee made here is that `source` is a repo path, never a URL.
import { createHash } from 'node:crypto';
import { newId } from '../store2/layout.ts';
import type { Node } from '../store2/pg.ts';
import { MAX_DOC_BYTES, cleanSource, type IngestProblem } from './adr.ts';
import { refProblem } from '../schema.ts';
import { regexSafe } from '../regexsafe.ts';
import { atxHeading } from './heading.ts';

/** `ref` is set on problems about one criterion (a valid ref, so printable as is): ID_COLLISION, EMPTY_TEXT and RANGE_ROW; on BAD_REF it is the
 * id-shaped token the pattern refused (letters, digits, `.` and `-` only, at most 64 characters). */
interface RequirementsProblem { code: IngestProblem['code'] | 'NO_CRITERIA' | 'BAD_PATTERN' | 'BAD_REF' | 'DUP_REF' | 'ID_COLLISION' | 'EMPTY_TEXT' | 'HEADING_NEAR_MISS' | 'CRITERIA_TAKEN' | 'RANGE_ROW' | 'NOT_TRACKED'; message: string; ref?: string; untracked?: Untracked }
/** NOT_TRACKED (2.7.0): the id-shaped lines under one heading that no tracked kind read (raw heading text: untrusted, fence it to print). */
interface Untracked { heading: string; count: number; first: string; last: string }
/** criteriaHeading: true when a heading matched the criteria heading pattern (the document has a criteria section, read or not). */
/** untracked: the NOT_TRACKED problems (2.7.0), one per heading, apart from `problems` so callers that judge a document by its problems are unchanged. */
export interface RequirementsResult { nodes: Node[]; problems: RequirementsProblem[]; untracked?: RequirementsProblem[]; criteriaHeading?: true }
/** Where numbered criteria live and how their ids look. Both are regex sources, compiled once; a bad one falls back to the default.
 * `extra` (config `requirements.extra`, 2.7.0): more sections read as criteria, `[{ heading, id_pattern, scope }]` with `heading` and `id_pattern`
 * regex sources (the heading matched whole, any case, as the criteria heading) and `scope` `"cross-cutting"` or null. Config data: each entry is
 * checked here, a bad one is skipped with BAD_PATTERN. */
export interface CriteriaOpts { headingPattern?: string; idPattern?: string; extra?: unknown }
/** The criteria options of config.json's `requirements` section (config text: only strings count for the patterns; `extra` is checked by the parser). */
export function criteriaOptsOf(sec: unknown): CriteriaOpts {
  if (sec === null || typeof sec !== 'object' || Array.isArray(sec)) return {};
  const o = sec as { criteria_heading?: unknown; id_pattern?: unknown; extra?: unknown };
  return { ...(typeof o.criteria_heading === 'string' ? { headingPattern: o.criteria_heading } : {}), ...(typeof o.id_pattern === 'string' ? { idPattern: o.id_pattern } : {}), ...(o.extra !== undefined ? { extra: o.extra } : {}) };
}
/** A line that starts with an id-shaped token (a table row, a bullet or a plain line): reported as NOT_TRACKED when no tracked kind reads it. */
const UNTRACKED = /^\|?\s*[-*]?\s*\**([A-Z]{1,5}-?\d+)/;
const EXTRA_MAX = 20;
type Section = { idRe: RegExp; nearRe: RegExp; scope?: 'cross-cutting' };
/** The usable entries of `requirements.extra`; each bad one is reported by its index only (never its value) and skipped. */
function compileExtra(extra: unknown, problems: RequirementsProblem[]): Array<Section & { head: RegExp }> {
  if (extra === undefined || extra === null) return [];
  if (!Array.isArray(extra)) { problems.push({ code: 'BAD_PATTERN', message: 'requirements.extra is not a list: ignored' }); return []; }
  const out: Array<Section & { head: RegExp }> = [];
  for (const [i, e] of extra.slice(0, EXTRA_MAX).entries()) {
    const x = e !== null && typeof e === 'object' && !Array.isArray(e) ? e as { heading?: unknown; id_pattern?: unknown; scope?: unknown } : null;
    const usable = (p: unknown, flags: string): p is string => typeof p === 'string' && p.length > 0 && p.length <= PATTERN_MAX && regexSafe(p, flags);
    if (!x || !usable(x.heading, 'i') || !usable(x.id_pattern, '') || (x.scope !== undefined && x.scope !== null && x.scope !== 'cross-cutting')) { problems.push({ code: 'BAD_PATTERN', message: `requirements.extra[${i}] needs a heading and an id_pattern (valid patterns of at most ${PATTERN_MAX} characters) and a scope of "cross-cutting" or null: entry skipped` }); continue; }
    try {
      const id = x.id_pattern;
      out.push({ head: new RegExp(`^(?:${x.heading})$`, 'i'), idRe: new RegExp(`^(?:${id})${ID_END}`), nearRe: new RegExp(`^(?:${id})`), ...(x.scope === 'cross-cutting' ? { scope: 'cross-cutting' as const } : {}) });
    } catch { problems.push({ code: 'BAD_PATTERN', message: `requirements.extra[${i}] is not a valid pattern: entry skipped` }); }
  }
  if (extra.length > EXTRA_MAX) problems.push({ code: 'BAD_PATTERN', message: `requirements.extra holds over ${EXTRA_MAX} entries: the rest are ignored` });
  return out;
}
// The heading may start with a section number (`8.`, `8)`, `8`, `8.1`, `8.1.`) and a space; nothing may follow the phrase. An id may end in one
// lowercase letter (`CA24a`, an inserted criterion); only numeric ranges expand in coverage lines, so `CA24a–CA24c` is its two endpoints.
export const DEFAULT_CRITERIA: Required<Omit<CriteriaOpts, 'extra'>> = {
  headingPattern: '(?:\\d+(?:\\.\\d+)*[.)]?\\s+)?(?:acceptance criteria|criterios de aceptaci[oó]n)',
  idPattern: '(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\\d{1,9}[a-z]?',
};
/** A heading that names criteria (substring, any case). When the criteria heading pattern does not match it, HEADING_NEAR_MISS is reported. */
const NEAR_HEADING = /acceptance criteria|criterios de aceptaci[oó]n/i;
/** What may follow a criteria id: not a letter or digit, and not `.digit` (so `CA1.2` is never read as `CA1`). Coverage lines use the same boundary. */
/** A live requirement node of the older id scheme: no ref, id `R-<6hex>`, a source (ID_SCHEME_CHANGED, `ingest requirements --prune`, `check --stale`). */
export const isOldScheme = (n: Record<string, unknown>): boolean => n.ref === undefined && typeof n.id === 'string' && /^R-[0-9a-f]{6}$/.test(n.id) && n.status !== 'dropped' && typeof n.source === 'string';
/** The file stem of a stored source (`docs/specs/a.md#heading` is `a`): an old-scheme node belongs to the document with the same stem. */
export const sourceStem = (source: string): string => { const f = source.split('#')[0] ?? '', b = f.slice(f.lastIndexOf('/') + 1), i = b.lastIndexOf('.'); return i > 0 ? b.slice(0, i) : b; };
export const ID_END = '(?![A-Za-z0-9]|\\.\\d)';

const TEXT_MAX = 2000, ACC_MAX = 200, ACC_LINES = 50, SEED_CHARS = 40;
/** Hex digits of a criterion id (`R-` plus 12 hex, 48 bits): no collision is expected below millions of criteria, so the id never depends on
 * what is already stored or on the order documents are read. Other requirements keep their 6-hex ids. */
const CRITERIA_ID_HEX = 12;
/** An EARS sentence: what `/^(?:(?:the|a|an)\s+.+?\s+shall\b|(?:while|when|where)\s+.+\bshall\b|if\s+.+\bthen\b.+\bshall\b)/i` read on a
 *  tidied sentence (whitespace runs folded to one space, so no line break inside), found by forward searches for the later words: linear (the
 *  regex was cubic on a long sentence: 12 s on 4 KiB). */
function isEars(s: string): boolean {
  const m = /^(?:the|a|an|while|when|where|if)(?=\s)/i.exec(s);
  if (!m) return false;
  const w = m[0].toLowerCase(), t = s.slice(m[0].length); // t starts with the space after the word
  const from = (re: RegExp, at: number): RegExpExecArray | null => { re.lastIndex = at; return re.exec(t); };
  if (w === 'the' || w === 'a' || w === 'an') return from(/\sshall\b/gi, 2) !== null; // one space, one character at least, a space, `shall`
  if (w !== 'if') return from(/\bshall\b/gi, 2) !== null;
  const th = from(/\bthen\b/gi, 2);
  return th !== null && from(/\bshall\b/gi, th.index + 5) !== null;
}
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const STEP = /^(?:Given|When|Then|And|But|\*)\s/;
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const tidy = (s: string): string => s.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const PATTERN_MAX = 200, LINE_TEST_MAX = 400;
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;
// Look-alike letters (Cyrillic and Greek capitals that print as Latin ones) for spotting an id typed with them (`СА4`); full-width forms
// (`CA１`) fold with NFKC. Only used to report such a row as BAD_REF, never to read it as an id.
const LOOKALIKE: Readonly<Record<string, string>> = {
  А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', Ү: 'Y',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
};
/** Technical names a criteria section may start a bullet with (`- UTF-8: ...`): never reported as an id the pattern refused. */
const TECH = /^(?:UTF|UCS|ISO|IEC|IEEE|EN|RFC|COVID|SARS|HTTP|TLS|SSL|SHA|MD|AES|RSA|DES|X|IPV|WCAG|PCI|ES|ECMA|H|MPEG|PDF|ODF|CP|WIN)-[0-9][0-9.]*$/;
const foldLookalike = (s: string): string => s.normalize('NFKC').replace(/[^\u0000-\u007f]/g, (c) => LOOKALIKE[c] ?? c);

/** Compile a user pattern; over 200 characters, invalid, or refused by the backtracking check (lib/regexsafe.ts) falls back to the default and reports BAD_PATTERN. */
function compilePattern<T>(what: string, user: string | undefined, def: string, flags: string, build: (src: string) => T, problems: RequirementsProblem[]): T {
  if (user !== undefined && user !== def) {
    if (user.length > PATTERN_MAX) problems.push({ code: 'BAD_PATTERN', message: `${what} over ${PATTERN_MAX} characters: default used` });
    else if (!regexSafe(user, flags)) problems.push({ code: 'BAD_PATTERN', message: `${what} is invalid or uses a construct that can backtrack for a long time: default used` });
    else try { return build(user); } catch { problems.push({ code: 'BAD_PATTERN', message: `${what} is not a valid pattern: default used` }); }
  }
  return build(def);
}

/** Split one table row on `|`, keeping a pipe that sits inside backticks or is escaped (`\|`). Returns the cells between the outer pipes. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cur = '', code = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === '\\' && line[i + 1] === '|') { cur += '|'; i++; } else if (c === '`') { code = !code; cur += c; } else if (c === '|' && !code) { cells.push(cur); cur = ''; } else cur += c;
  }
  cells.push(cur);
  if (cells[0]?.trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1]?.trim() === '') cells.pop();
  return cells;
}

/** Parse a requirements document (Markdown, or a Gherkin .feature file). Never throws; a too-large text gives no nodes and a problem. */
export function parseRequirementsDoc(text: string, path: string, opts: CriteriaOpts = {}): RequirementsResult {
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) return { nodes: [], problems: [{ code: 'TOO_LARGE', message: `requirements document over ${MAX_DOC_BYTES / 1024} KiB: not read` }] };
  const problems: RequirementsProblem[] = [], clean = cleanSource(path);
  if (clean === undefined) problems.push({ code: 'SOURCE_URL', message: 'source is not a repo path: not stored' });
  // The id seed never carries the document path: moving or renaming a document keeps every id.
  const headRe = compilePattern('criteria heading pattern', opts.headingPattern, DEFAULT_CRITERIA.headingPattern, 'i', (p) => new RegExp(`^(?:${p})$`, 'i'), problems);
  // nearRe is the pattern at the start of the row with no boundary: a row it matches and idRe does not (`CA1.2`, a 10-digit `CA1234567890`, letters
  // glued to the id as in `CA2ab` or `PIX-CA2ab`) is a bad id, reported (BAD_REF), never cut to `CA1` and never dropped silently.
  const [idDef, nearDef] = compilePattern('criteria id pattern', opts.idPattern, DEFAULT_CRITERIA.idPattern, '', (p) => [new RegExp(`^(?:${p})${ID_END}`), new RegExp(`^(?:${p})`)] as const, problems);
  // the id patterns of the criteria section being read: the criteria id pattern, or the one of the `requirements.extra` entry whose heading opened it
  const extras = compileExtra(opts.extra, problems);
  let idRe = idDef, nearRe = nearDef, critScope: 'cross-cutting' | undefined;
  const nodes: Node[] = [], seen = new Set<string>();
  const add = (kind: string, anchor: string, body: string, acceptance?: string[]): void => {
    const txt = cap(tidy(body), TEXT_MAX);
    if (!txt) return;
    const id = newId('requirement', `${anchor}${txt.slice(0, SEED_CHARS)}`);
    if (seen.has(id)) return;
    seen.add(id);
    const n: Node = { id, text: txt, kind, status: 'proposed' };
    if (clean !== undefined) n.source = `${clean}#${anchor}`.replace(/#$/, '');
    if (acceptance?.length) n.acceptance = acceptance;
    nodes.push(n);
  };

  // Criteria: the id seed is `<H1 slug>/<ref>` (the file name stands in for a document without an H1), so the same ref in two documents never collides
  // and rewording a criterion or moving the file keeps the node. The first row with a given ref wins (DUP_REF for the others); a ref the schema
  // refuses (refProblem) is never written (BAD_REF). A row is a candidate until its paragraph ends: when the reading that predates criteria takes
  // that paragraph (an EARS sentence in it, or a bullet inside a `Requirements` section), that reading stands with its text and id unchanged and
  // the candidate is dropped (it still counts as a row for NO_CRITERIA).
  // A bad row: `token` is set for an id-shaped first token the pattern refused (`GAD-413-AC-3`, `QAX-007`); `range` for a row whose id is followed
  // by a range or a shorthand (`AC-2–AC-4`, `AC-5/6`): skipped, never cut into a mangled criterion, never expanded (its meaning is ambiguous).
  type Candidate = { ref: string; body: string; scope?: 'cross-cutting' } | { bad: true; token?: string; range?: string };
  let h1 = '', h1Raw: string | undefined, critLevel = 0, critRows = 0, critTaken = 0, critRead = 0, pending: Candidate[] = [], nearMiss = false, headingSeen = false, takenSaid = false;
  const refs = new Set<string>();
  const closeCrit = (): void => {
    if (critLevel && critRows === 0) problems.push({ code: 'NO_CRITERIA', message: 'criteria heading found but no numbered criteria under it' });
    // every row of the section went to the reading that predates criteria (a `Requirements` heading above it, or EARS sentences): say so once
    if (critLevel && critTaken > 0 && critRead === 0 && !takenSaid) { takenSaid = true; problems.push({ code: 'CRITERIA_TAKEN', message: 'the criteria rows were read as ordinary requirements without refs (a Requirements heading above the criteria heading, or EARS sentences): give the criteria a heading of their own outside the Requirements section, or set requirements.criteria_heading' }); }
    critLevel = 0; critRows = 0; critTaken = 0; critRead = 0; idRe = idDef; nearRe = nearDef; critScope = undefined;
  };
  const badRef = (c?: { token?: string; range?: string }): void => {
    if (c?.range !== undefined) { critRows++; problems.push({ code: 'RANGE_ROW', ref: c.range, message: 'a criteria row whose id is followed by a range or a shorthand (AC-2–AC-4, AC-5/6): row skipped; write one row per criterion' }); return; }
    if (c?.token !== undefined) { problems.push({ code: 'BAD_REF', ref: c.token, message: 'a criteria row whose first token looks like an id that the criteria id pattern does not accept: row skipped; widen requirements.id_pattern in .plangraph/config.json to read it' }); return; }
    problems.push({ code: 'BAD_REF', message: 'a criteria row whose id is not a valid ref (1 to 64 of letters, digits, ".", "_", "-"; no sub-criteria such as CA1.2): row skipped' });
  };
  const addCriterion = (ref: string, body: string, scope?: 'cross-cutting'): void => {
    if (refProblem(ref) !== null) { badRef(); return; }
    const txt = cap(tidy(body.replace(CTRL, ' ')), TEXT_MAX);
    if (!txt) { critRows++; problems.push({ code: 'EMPTY_TEXT', ref, message: 'a criteria row with no text (on its line or on the indented lines below it): row skipped' }); return; }
    // Both slugs empty (a fully non-ASCII H1 and file name): a short hash of the raw H1 (else the raw path) keeps documents apart.
    const base = h1 || slug(path.replace(/^.*\//, '').replace(/\.[^.]*$/, '')) || createHash('sha256').update(h1Raw || path).digest('hex').slice(0, 10);
    const id = newId('requirement', `${base}/${ref}`, undefined, CRITERIA_ID_HEX);
    critRows++;
    if (refs.has(ref)) { problems.push({ code: 'DUP_REF', message: 'a criteria id repeats in the document: the first row is kept' }); return; }
    refs.add(ref);
    if (seen.has(id)) { problems.push({ code: 'ID_COLLISION', ref, message: 'two criteria in the document hash to the same id: the later row is skipped' }); return; }
    seen.add(id);
    const n: Node = { id, text: txt, kind: 'free', ref, status: 'proposed' };
    if (scope) n.scope = scope;
    if (clean !== undefined) n.source = `${clean}#${anchor}`.replace(/#$/, '');
    nodes.push(n);
  };
  // a row whose first token is an id only once look-alike letters are folded (`СА4`, `CA１`): a bad id, reported, never dropped silently
  const lookalike = (t: string): boolean => /[^\u0000-\u007f]/.test(t.slice(0, 64)) && idRe.test(foldLookalike(t.slice(0, 64)));
  // an id-shaped first token followed by `:`, `.` or a dash separator: an id the pattern refused. Id-shaped: capitals and digits in parts joined by
  // `-` or `.` (at least two parts), starting with a capital, with a digit, 3 to 64 characters, and not a common technical name (TECH: `UTF-8`,
  // `ISO-8601`, `COVID-19`, `SHA-256`, ...). A heuristic: `OAuth2`, `2FA`, `MP3` or a plain word start prose, never reported.
  const idShaped = (t: string): string | null => {
    const m = /^([A-Z][A-Z0-9]{0,62}(?:[-.][A-Z0-9]{1,62}){1,8})[*_]*(?::|\.(?:\s|$)|\s+[-–—]\s)/.exec(t.slice(0, LINE_TEST_MAX));
    const k = m?.[1];
    return k !== undefined && k.length <= 64 && /[0-9]/.test(k) && !TECH.test(k) ? k : null;
  };
  // after the id: a range (`–AC-4`, ` - AC-8`, `-4` glued) or a shorthand (`/6`, `,10`, `/AC-6`) whose second side has the same prefix, a greater
  // number, and ends the id part (`:`, `.`, `)` or the end of the row): the ref of a RANGE_ROW. `CA5 - CA4 also applies` is an ordinary row.
  const numOf = (r: string): { pre: string; n: number } | null => { const x = /^(.*?)(\d{1,9})[a-z]?$/.exec(r); return x ? { pre: x[1] as string, n: Number(x[2]) } : null; };
  const ranged = (ref: string, rest: string): boolean => {
    const g = /^(?:\s*[-–—]\s*|\s*[/,]\s*)/.exec(rest), a = numOf(ref);
    if (!g || !a) return false;
    const after = rest.slice(g[0].length, g[0].length + LINE_TEST_MAX), id = idRe.exec(after), d = id ? null : /^\d{1,9}(?![A-Za-z0-9])/.exec(after);
    const b = id ? numOf(id[0]) : d ? { pre: a.pre, n: Number(d[0]) } : null, end = (id ?? d)?.[0].length ?? 0;
    return b !== null && b.pre === a.pre && b.n > a.n && /^[*_]*(?:[:.)]|\s*$)/.test(after.slice(end));
  };
  const criterionRow = (l: string): Candidate | null => {
    if (l.startsWith('|')) {
      const cells = tableCells(l);
      const first = tidy((cells[0] ?? '').replace(/`/g, '')).slice(0, LINE_TEST_MAX), m = idRe.exec(first);
      if (cells.length < 2) return null;
      if (!m) { if (nearRe.test(first) || lookalike(first)) return { bad: true }; const k = /^[A-Za-z0-9][A-Za-z0-9.-]{1,62}[A-Za-z0-9]$/.test(first) ? idShaped(`${first}:`) : null; return k ? { bad: true, token: k } : null; }
      if (ranged(m[0], first.slice(m[0].length))) return { bad: true, range: m[0] };
      return { ref: m[0], body: cells[1] as string, ...(critScope ? { scope: critScope } : {}) };
    }
    const b = /^(?:[-*+]|\d{1,9}[.)])\s+(.*)$/.exec(l); // a bullet or an ordered-list marker (`1.`, `1)`)
    if (!b) return null;
    const body = (b[1] as string).replace(/^(?:\*\*|__)/, ''), head = body.slice(0, LINE_TEST_MAX), m = idRe.exec(head);
    if (!m) { if (nearRe.test(head) || lookalike(head)) return { bad: true }; const k = idShaped(head); return k ? { bad: true, token: k } : null; }
    if (ranged(m[0], body.slice(m[0].length, m[0].length + LINE_TEST_MAX))) return { bad: true, range: m[0] };
    const rest = body.slice(m[0].length).replace(/^\s*\([^)]*\)/, '').replace(/^[\s*_]*[.:\-–—]?[\s*_]*/, '');
    return { ref: m[0], body: rest, ...(critScope ? { scope: critScope } : {}) };
  };

  // A bullet row with no text of its own (`- **CA7 (H3).**`) is open: the indented lines of its block (sub-bullets, wrapped text, nested deeper)
  // become its text, joined with one space, until a line at its indent or less, a heading, a fence, or another criteria row. Its paragraph may be
  // flushed before the block ends (a sub-bullet starts a paragraph); then it is held and resolved when the block closes.
  type Row = { ref: string; body: string; scope?: 'cross-cutting' };
  let cont: { row: Row; indent: number } | null = null, held: { row: Row; taken: boolean } | null = null;
  const resolve = (c: Row, taken: boolean): void => { if (taken) { critRows++; critTaken++; } else { critRead++; addCriterion(c.ref, c.body, c.scope); } };
  const closeCont = (): void => { const h = held; cont = null; held = null; if (h) resolve(h.row, h.taken); };
  const indentOf = (raw: string): number => (/^[ \t]*/.exec(raw) as RegExpExecArray)[0].replace(/\t/g, '    ').length;
  const isRowLine = (l: string): boolean => l.startsWith('|') || /^(?:[-*+]|\d{1,9}[.)])\s/.test(l);
  // A row with text of its own may wrap: the next lines indented deeper than its marker that are not a list item, a table row, a heading or a
  // fence are more of its text (joined with one space, capped with the rest). A blank line or any other line ends it. The lines stay in the
  // paragraph too, so the reading that predates criteria (EARS, Requirements bullets) sees the same text as before.
  let wrap: { row: Row; indent: number } | null = null;

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() === '---') { const e = lines.findIndex((l, i) => i > 0 && l.trim() === '---'); if (e > 0) lines.splice(0, e + 1); }
  let anchor = '', reqLevel = 0, fence = false, feature = '', rule = '', scen: { name: string; steps: string[] } | null = null, para: string[] = [], bulletIn = false;
  // NOT_TRACKED: the id-shaped lines of the paragraph being read (outside any criteria section), counted under their heading when no tracked kind takes the paragraph
  let heading = '', paraIds: string[] = [];
  const untracked = new Map<string, Untracked>();
  const flushScen = (): void => {
    if (scen) add('gherkin', [feature, rule, slug(scen.name)].filter(Boolean).join('/'), scen.name, scen.steps.slice(0, ACC_LINES));
    scen = null;
  };
  const flushPara = (): void => {
    const block = para.join(' '), cands = pending, ids = paraIds; para = []; pending = []; paraIds = [];
    if (!block.trim()) { bulletIn = false; return; }
    const inReq = reqLevel > 0;
    const parts = block.split(/(?<=[.!?])\s+(?=[A-Z])/).map(tidy);
    let hit = false;
    for (const s of parts) if (isEars(s)) { add('ears', anchor, s); hit = true; }
    if (!hit && bulletIn && inReq) add('free', anchor, block);
    const taken = hit || (bulletIn && inReq);
    bulletIn = false;
    if (!taken) for (const id of ids) { const u = untracked.get(heading); if (u) { u.count++; u.last = id; } else untracked.set(heading, { heading, count: 1, first: id, last: id }); }
    for (const c of cands) if ('bad' in c) { if (!taken) badRef(c); } else if (cont?.row === c) held = { row: c, taken }; else resolve(c, taken);
  };

  for (const raw of lines) {
    const l = raw.trim();
    if (wrap) {
      if (l !== '' && indentOf(raw) > wrap.indent && !BULLET.test(raw) && !l.startsWith('|') && !/^#{1,6}\s/.test(l) && !l.startsWith('```') && !l.startsWith('~~~') && !fence) { if (wrap.row.body.length <= TEXT_MAX) wrap.row.body += ` ${l}`; }
      else wrap = null;
    }
    let fed = false; // the line is text of the open criterion: it is not read again as a paragraph (EARS, Requirements bullet)
    if (cont && l !== '') {
      if (indentOf(raw) <= cont.indent || /^#{1,6}\s/.test(l) || l.startsWith('```') || l.startsWith('~~~') || (isRowLine(l) && criterionRow(l))) closeCont();
      else { fed = true; if (cont.row.body.length <= TEXT_MAX) cont.row.body += ` ${BULLET.exec(raw)?.[1] ?? l}`; }
    }
    const g = /^(Feature|Rule|Scenario Outline|Scenario|Example|Background):\s*(.*)$/.exec(l);
    if (g) {
      flushPara();
      const kw = g[1] as string, name = g[2] as string;
      if (kw === 'Feature') { flushScen(); feature = slug(name); rule = ''; } else if (kw === 'Rule') { flushScen(); rule = slug(name); } else if (kw === 'Background') flushScen();
      else { flushScen(); scen = { name: tidy(name), steps: [] }; }
      continue;
    }
    if (scen) {
      if (STEP.test(l)) { scen.steps.push(cap(tidy(l), ACC_MAX)); continue; }
      if (l === '' || (l.startsWith('#') && !/^#{1,6}\s/.test(l)) || l.startsWith('@') || l.startsWith('|') || l.startsWith('"""')) continue;
      flushScen();
    }
    if (l.startsWith('```') || l.startsWith('~~~')) { flushPara(); fence = !fence; continue; }
    if (fence) continue;
    if (fed) { flushPara(); continue; } // the criterion's own paragraph ends here (held until its block closes)
    const h = atxHeading(l, 1, 6, { closeWs: false }); // linear (lib/ingest/heading.ts), as `^(#{1,6})\s+(.*?)\s*#*$` read it
    if (h) {
      flushPara();
      const level = h.level, title = h.text;
      if (critLevel && level <= critLevel) closeCrit();
      anchor = slug(title); heading = title;
      // criteria only: the H1 seed and the heading test read the NFC form, so an NFD copy of a spec (`Módulo` as o + U+0301) keeps its
      // criterion ids and its heading; every other requirement keeps the anchor as before
      const nfc = title.normalize('NFC');
      if (level === 1 && !h1) { h1 = slug(nfc); if (!h1 && h1Raw === undefined) h1Raw = nfc; }
      const t = nfc.slice(0, LINE_TEST_MAX);
      // a heading matched by a `requirements.extra` entry opens a criteria section read with that entry's id pattern and scope
      const x = headRe.test(t) ? null : extras.find((e) => e.head.test(t)), crit = x !== undefined;
      if (crit) { closeCrit(); critLevel = level; headingSeen = true; if (x) { idRe = x.idRe; nearRe = x.nearRe; critScope = x.scope; } } else if (NEAR_HEADING.test(t) && !critLevel) nearMiss = true; // a sub-heading inside a matched section is read as criteria: no near miss
      // a heading that is itself the criteria heading (`3. Functional Requirements` under a configured pattern) opens no Requirements section:
      // its rows are criteria. A criteria heading nested under a `Requirements` heading keeps the older reading (CRITERIA_TAKEN says so).
      if (/(?:^|\s)requirements?$/i.test(title) && !crit) reqLevel = level; else if (reqLevel && level <= reqLevel) reqLevel = 0;
      continue;
    }
    if (l === '') { flushPara(); continue; }
    const b = BULLET.exec(raw);
    if (b) { flushPara(); bulletIn = true; para.push(b[1] as string); } else para.push(l);
    if (!critLevel) { const u = UNTRACKED.exec(l.slice(0, LINE_TEST_MAX)); if (u) paraIds.push(u[1] as string); } // after the flush a bullet starts: the id belongs to its own paragraph
    if (critLevel && isRowLine(l)) {
      const c = criterionRow(l);
      if (c) {
        pending.push(c);
        if (!('bad' in c) && !l.startsWith('|')) { if (!tidy(c.body.replace(CTRL, ' '))) cont = { row: c, indent: indentOf(raw) }; else wrap = { row: c, indent: indentOf(raw) }; }
      }
    }
  }
  flushPara(); closeCont(); flushScen(); closeCrit();
  const notTracked: RequirementsProblem[] = [];
  for (const u of untracked.values()) notTracked.push({ code: 'NOT_TRACKED', ref: u.first, untracked: u, message: `${u.count} rows under "${u.heading || '(no heading)'}" (${u.first}..${u.last})` });
  if (nearMiss) problems.push({ code: 'HEADING_NEAR_MISS', message: 'a heading names acceptance criteria but does not match the criteria heading pattern: nothing under it was read as criteria' });
  return { nodes, problems, ...(notTracked.length ? { untracked: notTracked } : {}), ...(headingSeen ? { criteriaHeading: true as const } : {}) };
}

/** The requirement nodes in one document (empty when it is too large; see parseRequirementsDoc for the problem). */
export const parseRequirements = (text: string, path: string, opts?: CriteriaOpts): Node[] => parseRequirementsDoc(text, path, opts).nodes;

/** The stored requirement rows with the text on disk (2.7.0, change impact): every distinct spec file named by a live row's `source` is parsed
 * here in memory (`read` returns its text, or null when it cannot be read: its rows stay as stored), and each stored row whose id the document
 * still yields gets the document's text and acceptance. Nothing is written. `changed` lists the spec files that yield an id the store does not
 * hold as a live row (an H1 change renumbers every criterion, an edited EARS sentence or a new criterion is a new id): their ids no longer match
 * the stored ones and only `ingest requirements` can bring them in. Pure: the caller does the I/O. */
export function overlaySpecs(rows: readonly Record<string, unknown>[], read: (file: string) => string | null, opts: CriteriaOpts = {}): { rows: Record<string, unknown>[]; changed: string[] } {
  const fileOf = (r: Record<string, unknown>): string | undefined => (typeof r.source === 'string' && r.status !== 'dropped' ? r.source.split('#')[0] : undefined);
  // a rules document is read by the rules reader, not this one: its criteria-like lines are not requirements of this reader, so they are never "new ids"
  const rulesOnly = new Set(rows.map(fileOf).filter((f): f is string => f !== undefined));
  for (const r of rows) { const f = fileOf(r); if (f && r.scope !== 'cross-cutting') rulesOnly.delete(f); }
  const stored = new Map<string, Set<string>>();
  for (const r of rows) { const f = fileOf(r); if (f && !rulesOnly.has(f) && typeof r.id === 'string') (stored.get(f) ?? stored.set(f, new Set()).get(f) as Set<string>).add(r.id); }
  const fresh = new Map<string, Node>(), changed: string[] = [];
  for (const [file, ids] of [...stored].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const text = read(file);
    if (text === null) continue;
    const nodes = parseRequirementsDoc(text, file, opts).nodes;
    if (nodes.some((n) => !ids.has(n.id))) changed.push(file);
    for (const n of nodes) if (ids.has(n.id)) fresh.set(`${file}\u0000${n.id}`, n);
  }
  const out = rows.map((r) => {
    const f = fileOf(r), n = f !== undefined ? fresh.get(`${f}\u0000${String(r.id)}`) : undefined;
    if (!n) return r;
    const o: Record<string, unknown> = { ...r, text: n.text };
    if (n.acceptance !== undefined) o.acceptance = n.acceptance; else delete o.acceptance;
    return o;
  });
  return { rows: out, changed };
}
