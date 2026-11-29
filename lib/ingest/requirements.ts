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

export interface RequirementsProblem { code: IngestProblem['code'] | 'NO_CRITERIA' | 'BAD_PATTERN'; message: string }
export interface RequirementsResult { nodes: Node[]; problems: RequirementsProblem[] }
/** Where numbered criteria live and how their ids look. Both are regex sources, compiled once; a bad one falls back to the default. */
export interface CriteriaOpts { headingPattern?: string; idPattern?: string }
export const DEFAULT_CRITERIA: Required<CriteriaOpts> = {
  headingPattern: 'acceptance criteria|criterios de aceptaci[oó]n',
  idPattern: '(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\\d+',
};

const TEXT_MAX = 2000, ACC_MAX = 200, ACC_LINES = 50, SEED_CHARS = 40;
const EARS = /^(?:(?:the|a|an)\s+.+?\s+shall\b|(?:while|when|where)\s+.+\bshall\b|if\s+.+\bthen\b.+\bshall\b)/i;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const STEP = /^(?:Given|When|Then|And|But|\*)\s/;
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const tidy = (s: string): string => s.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const PATTERN_MAX = 200, LINE_TEST_MAX = 400;
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;

/** Compile a user pattern; over 200 characters, invalid, falls back to the default and reports BAD_PATTERN. */
function compilePattern(what: string, user: string | undefined, def: string, build: (src: string) => RegExp, problems: RequirementsProblem[]): RegExp {
  if (user !== undefined && user !== def) {
    if (user.length > PATTERN_MAX) problems.push({ code: 'BAD_PATTERN', message: `${what} over ${PATTERN_MAX} characters: default used` });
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
  const headRe = compilePattern('criteria heading pattern', opts.headingPattern, DEFAULT_CRITERIA.headingPattern, (p) => new RegExp(`^(?:${p})$`, 'i'), problems);
  const idRe = compilePattern('criteria id pattern', opts.idPattern, DEFAULT_CRITERIA.idPattern, (p) => new RegExp(`^(?:${p})(?![A-Za-z0-9])`), problems);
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
  // and rewording a criterion or moving the file keeps the node. The first row with a given ref wins.
  let h1 = '', h1Raw: string | undefined, critLevel = 0, critRows = 0;
  const closeCrit = (): void => {
    if (critLevel && critRows === 0) problems.push({ code: 'NO_CRITERIA', message: 'criteria heading found but no numbered criteria under it' });
    critLevel = 0; critRows = 0;
  };
  const addCriterion = (ref: string, body: string): void => {
    const txt = cap(tidy(body.replace(CTRL, ' ')), TEXT_MAX);
    if (!txt) return;
    // Both slugs empty (a fully non-ASCII H1 and file name): a short hash of the raw H1 (else the raw path) keeps documents apart.
    const base = h1 || slug(path.replace(/^.*\//, '').replace(/\.[^.]*$/, '')) || createHash('sha256').update(h1Raw || path).digest('hex').slice(0, 10);
    const id = newId('requirement', `${base}/${ref}`);
    critRows++;
    if (seen.has(id)) return;
    seen.add(id);
    const n: Node = { id, text: txt, kind: 'free', ref, status: 'proposed' };
    if (clean !== undefined) n.source = `${clean}#${anchor}`.replace(/#$/, '');
    nodes.push(n);
  };
  const criterionRow = (l: string): boolean => {
    if (l.startsWith('|')) {
      const cells = tableCells(l);
      const first = tidy((cells[0] ?? '').replace(/`/g, '')).slice(0, LINE_TEST_MAX), m = idRe.exec(first);
      if (!m || cells.length < 2) return false;
      addCriterion(m[0], cells[1] as string);
      return true;
    }
    const b = /^[-*+]\s+(.*)$/.exec(l);
    if (!b) return false;
    const body = (b[1] as string).replace(/^(?:\*\*|__)/, ''), m = idRe.exec(body.slice(0, LINE_TEST_MAX));
    if (!m) return false;
    const rest = body.slice(m[0].length).replace(/^\s*\([^)]*\)/, '').replace(/^[\s*_]*[.:\-–—]?[\s*_]*/, '');
    addCriterion(m[0], rest);
    return true;
  };

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() === '---') { const e = lines.findIndex((l, i) => i > 0 && l.trim() === '---'); if (e > 0) lines.splice(0, e + 1); }
  let anchor = '', reqLevel = 0, fence = false, feature = '', rule = '', scen: { name: string; steps: string[] } | null = null, para: string[] = [], bulletIn = false;
  const flushScen = (): void => {
    if (scen) add('gherkin', [feature, rule, slug(scen.name)].filter(Boolean).join('/'), scen.name, scen.steps.slice(0, ACC_LINES));
    scen = null;
  };
  const flushPara = (): void => {
    const block = para.join(' '); para = [];
    if (!block.trim()) { bulletIn = false; return; }
    const inReq = reqLevel > 0;
    const parts = block.split(/(?<=[.!?])\s+(?=[A-Z])/).map(tidy);
    let hit = false;
    for (const s of parts) if (EARS.test(s)) { add('ears', anchor, s); hit = true; }
    if (!hit && bulletIn && inReq) add('free', anchor, block);
    bulletIn = false;
  };

  for (const raw of lines) {
    const l = raw.trim();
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
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(l);
    if (h) {
      flushPara();
      const level = (h[1] as string).length, title = h[2] as string;
      if (critLevel && level <= critLevel) closeCrit();
      anchor = slug(title);
      if (level === 1 && !h1) { h1 = anchor; if (!anchor && h1Raw === undefined) h1Raw = title; }
      if (headRe.test(title.slice(0, LINE_TEST_MAX))) { closeCrit(); critLevel = level; }
      if (/(?:^|\s)requirements?$/i.test(title)) reqLevel = level; else if (reqLevel && level <= reqLevel) reqLevel = 0;
      continue;
    }
    if (l === '') { flushPara(); continue; }
    if (critLevel && (l.startsWith('|') || /^[-*+]\s/.test(l))) { flushPara(); if (criterionRow(l)) continue; if (l.startsWith('|')) continue; }
    const b = BULLET.exec(raw);
    if (b) { flushPara(); bulletIn = true; para.push(b[1] as string); } else para.push(l);
  }
  flushPara(); flushScen(); closeCrit();
  return { nodes, problems };
}

/** The requirement nodes in one document (empty when it is too large; see parseRequirementsDoc for the problem). */
export const parseRequirements = (text: string, path: string, opts?: CriteriaOpts): Node[] => parseRequirementsDoc(text, path, opts).nodes;
