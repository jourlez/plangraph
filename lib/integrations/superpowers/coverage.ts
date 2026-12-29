// lib/integrations/superpowers/coverage.ts: criteria refs of one `**Spec coverage:**` line.
import { DEFAULT_CRITERIA, ID_END } from '../../ingest/requirements.ts';
import { regexSafe } from '../../regexsafe.ts';
import { hasDigit, lt } from './common.ts';
import { isAlnum, isWs, scanId, skipWs } from './scan.ts';

// Criteria refs of one `**Spec coverage:**` line. A token scan: at each token start (after a non-alphanumeric) the criteria id pattern is tried
// sticky; a ref may be followed by `-` or an en dash and a second ref (or bare digits) to make a range with the same prefix. Human story ids
// (H1) match no criteria pattern and are ignored. At most COVERAGE_MAX refs; a range that would go past it sets capped. Pure and linear.
// A spec qualifier: `<stem>:<ref>` (stem = letters, digits, `.`, `_`, `-` and `/`, starting with a letter or digit, right before the colon) is
// kept on the ref as `<qualifier>:<ref>` (and on every ref of a range it starts), as written: a spec path (`docs/specs/a.md:CA3`) or a file name
// with `.md` stays whole, and a URL keeps its scheme (`http://x:CA3`). ingest trace reduces it to a file stem and resolves it only in that spec.
// A ref whose token starts inside a balanced `( ... )` is a note (`CA27 removed`), returned in notes unless the line also names it outside a
// note. An unmatched `(` opens nothing, so the rest of the line is read as before; a stray `)` is ignored.
export const COVERAGE_MAX = 200, COVERAGE_LINE = 4000;
// A qualifier word may hold any letter (`menú`, `facturación`), not only ASCII ones.
const isWordChar = (c: string | undefined): boolean => isAlnum(c) || (c !== undefined && c > '\u007f' && /[\p{L}\p{M}\p{N}]/u.test(c));
const isQual = (c: string | undefined): boolean => isWordChar(c) || c === '.' || c === '_' || c === '-';
const isQualPath = (c: string | undefined): boolean => isQual(c) || c === '/';
// inside[i] = 1 when position i is inside a balanced pair of parentheses (difference array over the matched pairs; linear), or null without '('.
export function parenMask(s: string): Uint8Array | null {
  if (!s.includes('(')) return null;
  const open: number[] = [], diff = new Int32Array(s.length + 1);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') open.push(i);
    else if (s[i] === ')' && open.length) { const o = open.pop() as number; diff[o] = (diff[o] as number) + 1; diff[i + 1] = (diff[i + 1] as number) - 1; } // length tested; both indexes < s.length + 1
  }
  const inside = new Uint8Array(s.length);
  for (let i = 0, d = 0; i < s.length; i++) { d += diff[i] as number; inside[i] = d > 0 ? 1 : 0; } // i < s.length + 1
  return inside;
}
// qual[b] = the index of the colon that ends a qualifier starting at b, else -1. Each walk back stops at the previous colon; a run that starts
// with `//` right after a colon is a URL and takes the scheme before that colon too (`http://x`), a walk that stops at the colon before it.
// Every character is visited at most twice: linear.
function qualifierStarts(s: string): Int32Array | null {
  if (!s.includes(':')) return null;
  const qual = new Int32Array(s.length).fill(-1);
  for (let c = s.indexOf(':'); c >= 0; c = s.indexOf(':', c + 1)) {
    let b = c; while (b > 0 && isQualPath(s[b - 1])) b--;
    if (b > 0 && s[b - 1] === ':' && s[b] === '/' && s[b + 1] === '/') { let a = b - 1; while (a > 0 && isQual(s[a - 1])) a--; if (a < b - 1) b = a; }
    while (b < c && !isWordChar(s[b])) b++;
    if (b < c) qual[b] = c;
  }
  return qual;
}
export const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
// A Consumes text that names a task by its bare id (`Consumes: GAD-14`, no `Task`): every id-shaped token (scanId: alphanumeric runs joined by
// single `.` or `-`, longest match, not part of a path or a longer name) that is exactly the id of a task of the plan and has a letter and a digit. A bare number (`2 helpers`) or a
// word is never a task reference, so ordinary text adds no edge and no warning. Linear: one left-to-right scan.
export function bareTaskIds(text: string, ids: ReadonlyMap<string, unknown>): Array<{ id: string; at: number }> {
  const out: Array<{ id: string; at: number }> = [];
  for (let i = 0; i < text.length;) {
    if (!isAlnum(text[i])) { i++; continue; }
    const e = scanId(text, i), tok = text.slice(i, e), b = text[i - 1], a = text[e]; // a sentence may end right after the id (`GAD-3.`)
    if (ids.has(tok) && hasDigit(tok) && /[A-Za-z]/.test(tok) && b !== '_' && b !== '/' && b !== '.' && b !== '-' && a !== '_' && a !== '/') out.push({ id: tok, at: i }); // not part of a path or a longer name
    i = e;
  }
  return out;
}
// width: the digit count of a zero-padded number (`CA01` gives 2), else 0, so a range from `CA01` keeps the padding (`CA02`, `CA03`).
function splitRef(r: string): { pre: string; n: number; width: number } | null {
  let e = r.length; while (e > 0 && isDigit(r[e - 1])) e--;
  const digits = r.length - e;
  return digits === 0 || digits > 9 ? null : { pre: r.slice(0, e), n: Number(r.slice(e)), width: digits > 1 && r[e] === '0' ? digits : 0 };
}
const idRes = new Map<string, [RegExp, RegExp]>(); // compiled once per pattern (a coverage line may be read segment by segment); the sticky one's lastIndex is set before each exec
export const buildIdRe = (body: string): [RegExp, RegExp] => {
  let r = idRes.get(body);
  if (!r) { r = [new RegExp(`(?:${body})${ID_END}`, 'y'), new RegExp(`^(?:${body})$`)]; if (idRes.size < 16) idRes.set(body, r); }
  return r;
};
/** Whether coverage lines use a configured criteria id pattern (config `requirements.id_pattern`): 1 to 200 characters that compile. Otherwise
 * expandCoverage falls back to the default pattern, and ingest trace says so once (BAD_PATTERN). */
export function idPatternUsable(p: string): boolean {
  if (!p || p.length > 200 || !regexSafe(p)) return false; // a pattern that can backtrack for a long time on an untrusted line (lib/regexsafe.ts)
  try { buildIdRe(p); return true; } catch { return false; }
}
// The word right before a ref, after whitespace, when it may be a spec file stem (`widget-ledger CA36`): letters, digits and `-`, at least 8
// characters with a hyphen, starting and ending with a letter or digit, not part of a path or qualifier; lowercased, else ''. Each walk covers the
// whitespace and the word before one ref token only: linear.
const AFTER_STOP = new Set(['this', 'that', 'these', 'those', 'each', 'every', 'esta', 'este', 'estos', 'estas', 'cada', 'plan', 'spec', 'task', 'tarea', 'with', 'with', 'para', 'from']);
const AFTER_WORD = /^\s+(?:de|del|of|from|en|in)\s+([\p{L}][\p{L}\p{N}-]{2,60})/iu;
function stemWordBefore(s: string, i: number): string {
  let e = i; while (e > 0 && isWs(s[e - 1])) e--;
  if (e === i) return '';
  let b = e; while (b > 0 && (isWordChar(s[b - 1]) || s[b - 1] === '-')) b--;
  const w = s.slice(b, e), p = s[b - 1];
  if (p === '.' || p === '_' || p === '/' || p === ':') return '';
  return w.length >= 8 && w.includes('-') && isWordChar(w[0]) && isWordChar(w[w.length - 1]) ? w.toLowerCase() : '';
}
export function expandCoverage(line: string, idPattern?: string): { refs: string[]; enabling: boolean; capped: boolean; notes?: string[]; words?: Record<string, string[]> } {
  const s = String(line ?? '').slice(0, COVERAGE_LINE);
  if (/^\s*none\s+directly\b/i.test(s)) return { refs: [], enabling: true, capped: false };
  const [re, full] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  // A ref starts at a token boundary only: never right after a letter, a digit, `-`, `_` or `.` (so `GAD-413-AC-3` is not read as `AC-3`), except
  // right after the one character that follows a ref already read (`CA3-CA1`, `CA3.CA4`: both refs, as before 2.1.1; `last` is that ref's end)
  // or a separator with no letter or digit before it (`(CA5).CA3`);
  // the second end of a range follows its dash (dash set).
  let last = -1;
  const joined = (p: string | undefined, i: number): boolean => i > 0 && (isAlnum(p) || ((p === '-' || p === '_' || p === '.') && i - 1 !== last && isAlnum(s[i - 2])));
  const at = (i: number, dash = false): string | null => { const p = s[i - 1]; if (i > 0 && (isAlnum(p) || (!dash && joined(p, i)))) return null; re.lastIndex = i; const m = re.exec(s); return m && m[0] ? m[0] : null; };
  // An id-shaped token (letters, digits, `-`, `_` and `.`, ending in a letter or digit) that holds a ref after one of its inner `-`, `_` or `.` but
  // is not one itself: its end, else -1. The token is then one ref as written (it resolves to nothing: UNRESOLVED), never a ref cut out of it.
  // Each inner position is one sticky match of the bounded id pattern: linear in the token.
  const tokenEnd = (i: number): number => {
    let e = i; while (isAlnum(s[e]) || s[e] === '-' || s[e] === '_' || s[e] === '.') e++;
    while (e > i && !isAlnum(s[e - 1])) e--;
    for (let k = i + 1; k < e; k++) if ((s[k - 1] === '-' || s[k - 1] === '_' || s[k - 1] === '.') && isAlnum(s[k])) { re.lastIndex = k; const m = re.exec(s); if (m && m[0] && k + m[0].length <= e) return e; }
    return -1;
  };
  const out = new Set<string>(), notes = new Set<string>(), words = new Map<string, Set<string>>(); let capped = false, worded = false;
  const inside = parenMask(s), qual = qualifierStarts(s);
  // A qualifier's ref may follow its colon after spaces (`facturacion: CA2`). A qualifier glued to the colon of another one joins it
  // (`a:b:CA1` is qualified by `a:b`, which names no spec): a chain is never cut down to its last word. ends[c] = the colon of the chain
  // starting at colon c whose ref reads, else -1; each colon is resolved once (right to left): linear.
  const ends = qual ? new Int32Array(s.length).fill(-1) : null;
  if (qual && ends) for (let c = s.lastIndexOf(':'); c >= 0; c = c > 0 ? s.lastIndexOf(':', c - 1) : -1) {
    const nx = c + 1 < s.length ? qual[c + 1] as number : -1; // c + 1 < s.length
    ends[c] = at(skipWs(s, c + 1)) ? c : nx >= 0 ? ends[nx] as number : -1; // nx < s.length
  }
  for (let i = 0; i < s.length;) {
    const into = inside && inside[i] ? notes : out, c = qual && ends && (qual[i] as number) >= 0 ? ends[qual[i] as number] as number : -1; // i < s.length
    const r = c >= 0 ? skipWs(s, c + 1) : -1;
    let q = '', a = c >= 0 ? at(r) : null;
    if (a) { q = s.slice(i, c + 1); i = r; } else a = at(i);
    if (!a) {
      const e = isAlnum(s[i]) && !joined(s[i - 1], i) ? tokenEnd(i) : -1; // a token start only
      if (e > 0) { if (into.size >= COVERAGE_MAX) capped = true; else into.add(s.slice(i, e)); i = e; last = e; continue; }
      i++; continue;
    }
    const w0 = q === '' && into === out ? stemWordBefore(s, i) : ''; // a qualified ref names its spec already; a note is not coverage
    // `CA109 de <stem>` (also del, of, from, en, in): the word after the ref names its spec like a word before it; trace keeps it only when it is a spec stem
    const wordAfter = (p: number): string => { if (q !== '' || into !== out) return ''; const m = AFTER_WORD.exec(s.slice(p, p + 90)), x = m?.[1]; return x && x.length >= 4 && !AFTER_STOP.has(x.toLowerCase()) && isWordChar(x[x.length - 1]) ? x.toLowerCase() : ''; };
    let w = w0;
    const add = (r: string): void => {
      if (into.size >= COVERAGE_MAX) { capped = true; return; }
      into.add(q + r);
      if (w) worded = true;
      if (into === out && q === '') { const ws = words.get(r); if (ws) ws.add(w); else words.set(r, new Set([w])); }
    };
    const k = a.indexOf('-', 1); // `CA7-CA9` also fits the optional-prefix form of an id pattern: when both sides are ids on their own, it is a range
    if (k > 0 && full.test(a.slice(0, k)) && full.test(a.slice(k + 1))) a = a.slice(0, k);
    i += a.length;
    let j = skipWs(s, i); const d = s[j];
    // a range runs over `-` or `–`; the words `to`, `a`, `through`, `hasta` only drop the project prefix of the second end (`WID-CA17 to CA20`)
    const rw = /^(?:to|a|through|hasta)(?=\s)/i.exec(s.slice(j, j + 8));
    if (d === '-' || d === '–' || rw) {
      const spaced = rw ? true : d === '–'; // the prefix may drop only after an en dash or one of the words: a plain hyphen keeps the second end as its own ref
      j = skipWs(s, j + (rw ? rw[0].length : 1));
      const b = at(j, true), sa = splitRef(a);
      let nb: number | null = null, end = j;
      if (b) {
        const sb = splitRef(b);
        const dropped = spaced && sa && sb && sb.n > sa.n && sa.pre.length > sb.pre.length && sa.pre.endsWith(sb.pre) && sa.pre[sa.pre.length - sb.pre.length - 1] === '-'; // `WID-CA17–CA20`
        if (sa && sb && ((!rw && sa.pre === sb.pre) || dropped)) { nb = sb.n; end = j + b.length; }
      } else if (sa && !rw) { let k = j; while (isDigit(s[k])) k++; if (k > j && k - j <= 9 && !isAlnum(s[k])) { nb = Number(s.slice(j, k)); end = k; } }
      if (sa && nb !== null && nb >= sa.n) {
        if (!w0) w = wordAfter(end);
        for (let n = sa.n; n <= nb; n++) { if (into.size >= COVERAGE_MAX) { capped = true; break; } add(`${sa.pre}${String(n).padStart(sa.width, '0')}`); }
        i = end; last = end; continue;
      }
    }
    if (!w0) w = wordAfter(i);
    add(a); last = i;
    // a shorthand glued to the ref (`FR-2.2/2.3`, `CA1/2/3`, `CA10,11,12`): the whole attached text, up to the first space or other character, is
    // one ref as written (UNRESOLVED), and the first ref still counts
    if ((s[i] === '/' || s[i] === ',') && isDigit(s[i + 1])) {
      let k = i + 1; while (isAlnum(s[k]) || ((s[k] === '.' || s[k] === '/' || s[k] === ',') && isDigit(s[k + 1]))) k++;
      if (into.size >= COVERAGE_MAX) capped = true; else into.add(q + a + s.slice(i, k));
      i = k; last = k;
    }
  }
  const noted = [...notes].filter((r) => !out.has(r)).sort(lt);
  const said: Record<string, string[]> = {};
  if (worded) for (const [r, ws] of [...words].sort((x, y) => lt(x[0], y[0]))) if ([...ws].some(Boolean)) said[r] = [...ws].sort(lt);
  return { refs: [...out].sort(lt), enabling: false, capped, ...(noted.length ? { notes: noted } : {}), ...(Object.keys(said).length ? { words: said } : {}) };
}
