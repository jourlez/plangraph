// lib/integrations/superpowers/labels.ts: the coverage-line labels, bold, plain and colon-less.
import { DEFAULT_CRITERIA } from '../../ingest/requirements.ts';
import { RX, isAlnum, skipWs } from './scan.ts';
import { COVERAGE_LINE, buildIdRe, idPatternUsable, isDigit } from './coverage.ts';

/** Extra coverage labels (config `requirements.coverage_labels`): 1 to 40 letters, digits, spaces or `-`, starting and ending with a letter or
 * digit; at most COVERAGE_LABELS_MAX distinct (case-insensitive) labels. Pure: labels are the valid ones in order, bad the 1-based positions of
 * the rejected entries (`#3`; a non-list gives `(not a list)`), so the config text itself is never printed. */
export const COVERAGE_LABELS_MAX = 8;
/** The labels `ingest trace` reads when config `requirements.coverage_labels` is absent, in their bold form only (`**Covers:** CA1`, inside a
 *  task body); the plain forms (`Covers: CA1`, `Covers CA1, CA2. <prose>`) are read only for labels the owner configured. An explicit list,
 *  even `[]`, replaces them. */
export const DEFAULT_COVERAGE_LABELS: readonly string[] = Object.freeze(['Covers', 'Serves', 'Spec']);
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,38}[A-Za-z0-9])?$/;
export function coverageLabels(raw: unknown): { labels: string[]; bad: string[] } {
  if (raw === undefined || raw === null) return { labels: [], bad: [] };
  if (!Array.isArray(raw)) return { labels: [], bad: ['(not a list)'] };
  const labels: string[] = [], bad: string[] = [], seen = new Set<string>();
  for (const [i, x] of (raw as unknown[]).entries()) {
    if (typeof x !== 'string' || !LABEL_RE.test(x)) { bad.push(`#${i + 1}`); continue; }
    const k = x.toLowerCase();
    if (seen.has(k)) continue;
    if (labels.length >= COVERAGE_LABELS_MAX) { bad.push(`#${i + 1}`); continue; }
    seen.add(k); labels.push(x);
  }
  return { labels, bad };
}
// The coverage-line regex: `**Spec coverage:**` and every valid configured label (case-insensitive, optional `(...)` suffix of at most 40 characters).
// A configured label also matches its plain form, `Covers: CA1`, at the start of the line (after an optional list marker), with the colon right
// after the label or its suffix; `Spec coverage` itself keeps only the bold form.
export function coverageLineRe(extra: readonly string[] | undefined, boldOnly: readonly string[] = []): RegExp {
  const { labels } = coverageLabels(extra), bold = coverageLabels(boldOnly).labels;
  if (!labels.length && !bold.length) return RX.coverage;
  const alt = ['Spec coverage', ...labels, ...bold].join('|'); // labels are letters, digits, spaces and '-' only: literal outside a character class
  const sfx = '(?:[ \\t]*\\([^)]{0,40}\\))?';
  const plain = labels.length ? `|(?:${labels.join('|')})${sfx}:` : ''; // the plain form only for configured labels
  return new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*(?:${alt})${sfx}:\\*\\*${plain})\\s*(.*)$`, 'i');
}
// A configured label without a colon (2.1.1): `Spec H26, CA44, CA45. <prose>` at the start of a task-body line (after an optional list marker),
// the label (never `Spec coverage`, no `(...)` suffix), whitespace, then a ref-shaped first token: a criteria id, a story token such as `H26` or a
// section number such as `6.12` (`[A-Z]{1,2}` and digits with optional `.digits` parts, or digits with at least one `.digits` part; never a bare integer). The coverage text runs to the first `:`, or to a `.` followed by
// whitespace and an uppercase letter or by the end of the line, so the prose after it is not read. Linear: one forward scan.
export function bareLabelRe(extra: readonly string[] | undefined): RegExp | null {
  const labels = coverageLabels(extra).labels.filter((x) => x.toLowerCase() !== 'spec coverage').sort((a, b) => b.length - a.length); // the longest label first
  return labels.length ? new RegExp(`^\\s*(?:[-*]\\s+)?(?:${labels.join('|')})(?=[ \\t])`, 'i') : null;
}
const UPPER = /^\p{Lu}$/u;
/** A plain label line (2.4.0, for `setup takeover`): the label word at the start of a task-body line (after optional indent and a `-` or `*`
 *  list marker), case-insensitive, then a `:` or whitespace, then a ref-shaped token (refShapedHead). The bold form is not plain. Linear. */
/** Indented code: four or more columns of leading spaces (a tab counts four) not followed by a list marker. */
function indentedCode(l: string): boolean {
  let w = 0, i = 0;
  for (; i < l.length && (l[i] === ' ' || l[i] === '\t'); i++) w += l[i] === '\t' ? 4 : 1;
  return w >= 4 && !(l[i] === '-' || l[i] === '*' || isDigit(l[i]));
}
/** For the takeover's count (2.4.0), stricter than the reader: the line is not indented code, its first token is a criteria id (not a story token
 *  or a section number) that `known` holds (a stored criterion's ref), and without a colon the ref list ends by structure. `Serves 2.5 million
 *  requests`, `Serves H1 and H2 headings` and `Serves IE11 users` are not counted. */
export function plainLabelLine(l: string, re: RegExp, known: ReadonlySet<string>, idPattern?: string): boolean {
  if (indentedCode(l)) return false;
  const m = re.exec(l);
  if (!m) return false;
  let j = m[0].length;
  const colon = l[j] === ':';
  if (colon) j++;
  j = skipWs(l, j);
  const s = l.slice(j, j + COVERAGE_LINE), first = firstCriterion(s, idPattern);
  return first !== undefined && known.has(first) && (colon || refListEnds(s, idPattern)); // the colon-less form counts only where the reader would read it
}
/** The first criteria id of a leading ref list (story tokens such as `H26` and section numbers such as `6.12` may come before it: `H26, CA44`),
 *  or undefined when the list holds none. The tokens are those of refListEnds; one forward scan over at most 20 tokens. */
function firstCriterion(s: string, idPattern?: string): string | undefined {
  const [id] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  let k = 0;
  for (let n = 0; n < 20; n++) {
    if (!refShapedHead(s.slice(k, k + 200), idPattern)) return undefined;
    id.lastIndex = k;
    const m = id.exec(s)?.[0];
    if (m !== undefined) return m;
    while (k < s.length && (isAlnum(s[k]) || s[k] === '_' || ((s[k] === '.' || s[k] === '-' || s[k] === '\u2013' || s[k] === '/') && isAlnum(s[k - 1]) && isAlnum(s[k + 1])))) k++;
    k = skipWs(s, k);
    if (s[k] !== ',') return undefined;
    k = skipWs(s, k + 1);
  }
  return undefined;
}
/** Whether a text starts with a ref-shaped token: a criteria id of the pattern, a story token (`H26`) or a section number with a dot (`6.12`);
 *  a bare integer (`3 edge cases`) is prose. The one predicate of the colon-less label line and of the takeover's plain-label count. Linear. */
function refShapedHead(s: string, idPattern?: string): boolean {
  const [id] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  id.lastIndex = 0;
  if (id.exec(s)?.[0]) return true;
  let k = 0; while (k < 2 && s[k] !== undefined && (s[k] as string) >= 'A' && (s[k] as string) <= 'Z') k++;
  const d = k; while (isDigit(s[k])) k++;
  if (k === d) return false;
  const dots = k; while (s[k] === '.' && isDigit(s[k + 1])) { k++; while (isDigit(s[k])) k++; }
  return !(isAlnum(s[k]) || (d === 0 && k === dots)); // a bare integer (`Covers 3 edge cases`) is prose: a section number has a dot
}
/** 2.4.0: whether the leading ref list of a colon-less label line ends by structure. The list is ref-shaped tokens (refShapedHead) joined by
 *  `,` (a token is letters, digits and `_`, with `.`, `-`, `–` or `/` inside it only between two letters or digits: `6.12`, `CA5-7`, `FR-1.2`);
 *  after its last token, past spaces, must come `.`, `:`, `;`, an en or em dash, ` - ` (a hyphen between spaces), `(`, a comma that ends the
 *  line, or the end of the line. A plain word there (`Spec CA1 wording
 *  is ambiguous`, `Spec CA1, CA2 are covered by task 3`) makes the line prose, so a configured label never turns it into coverage. One forward scan. */
const LIST_END = new Set(['.', ':', ';', '\u2013', '\u2014', '(']);
function refListEnds(s: string, idPattern?: string): boolean {
  let k = 0;
  for (;;) {
    if (!refShapedHead(s.slice(k, k + 200), idPattern)) return false;
    while (k < s.length && (isAlnum(s[k]) || s[k] === '_' || ((s[k] === '.' || s[k] === '-' || s[k] === '\u2013' || s[k] === '/') && isAlnum(s[k - 1]) && isAlnum(s[k + 1])))) k++;
    const end = k;
    k = skipWs(s, k);
    if (s[k] === '-' && k > end && (s[k + 1] === ' ' || s[k + 1] === '\t' || k + 1 === s.length)) return true; // ` - ` (or ` -` at the line end): an ASCII hyphen after a space ends the list like a dash
    if (s[k] !== ',') return k === s.length || LIST_END.has(s[k] as string);
    k = skipWs(s, k + 1);
    if (k === s.length) return true; // a trailing comma at the end of the line
  }
}
export function bareCoverageText(l: string, re: RegExp | null, idPattern?: string): string | null {
  const m = re?.exec(l);
  if (!m) return null;
  const j = skipWs(l, m[0].length), s = l.slice(j, j + COVERAGE_LINE);
  if (!refShapedHead(s, idPattern) || !refListEnds(s, idPattern)) return null;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === ':') return s.slice(0, k);
    if (s[k] === '.') { const n = skipWs(s, k + 1); if (n === s.length || (n > k + 1 && UPPER.test(s[n] as string))) return s.slice(0, k); } // n < s.length
  }
  return s;
}
