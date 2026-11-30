// A conservative static check of a user-supplied regex source (config `requirements.id_pattern` and `criteria_heading`) before it is compiled:
// the pattern is matched against untrusted spec and plan lines with the backtracking JavaScript engine, so a pattern that can backtrack
// exponentially or polynomially would stall the CLI (and CI, since config.json is committed). Pure; no I/O.
//
// Allowed: literals, escaped punctuation, character classes (`[A-Z0-9]`, `[^,]`), `\d \D \w \W \s \S`, `.`, `\n \r \t \f \v \0`, `\xHH`,
// `\uHHHH`, anchors (`^ $ \b \B`), groups `( )` and `(?: )`, lookahead `(?= )` and `(?! )`, alternation outside a repeated group, and the
// quantifiers `? * + {n} {n,} {n,m}` (n, m at most 1000, lazy or not) on one atom or group. Refused:
// - a repeated group (`+ * {n,}`, or `{n}`/`{n,m}` with a maximum above 1) that holds an alternation, a lookahead, another quantified group, or
//   a quantified atom, unless the group starts with a plain one-character atom that none of its quantified atoms can match (`(?:\.\d+)*` is
//   allowed: each repetition starts with a `.` that `\d` never takes);
// - an unbounded quantified atom followed, across optional atoms and atoms it can match itself, by another quantified atom that can match a
//   character the first one matches (`\d+\d+`, `.*x.*`, `\d+\s*\d+`);
// - backreferences (`\1`, `\k<x>`), lookbehind (`(?<= )`, `(?<! )`), named groups, `\p{...}`, `\c`, octal escapes, a `{` that is not a
//   quantifier, a stray `]` or `}`, an empty class, and anything else the parser does not know: it fails closed.
type Quant = { min: number; max: number };
type Atom = { t: 'atom'; src: string; q?: Quant };
type Group = { t: 'group'; alts: Item[][]; look: boolean; q?: Quant };
type Anchor = { t: 'anchor' };
type Item = Atom | Group | Anchor;

const QMAX = 1000;
class Refused extends Error {}
const refuse = (): never => { throw new Refused(); };
const isHex = (s: string): boolean => /^[0-9A-Fa-f]+$/.test(s);
const CLASS_ESC = new Set(['d', 'D', 'w', 'W', 's', 'S', 'n', 'r', 't', 'f', 'v']);
const isAsciiAlnum = (c: string): boolean => /^[A-Za-z0-9]$/.test(c);

/** The length of an escape at s[i] (s[i] is `\`) that is allowed; refuses any other. inClass: inside `[ ]`. */
function escapeLen(s: string, i: number, inClass: boolean): number {
  const c = s[i + 1];
  if (c === undefined) return refuse();
  if (CLASS_ESC.has(c)) return 2;
  if (!inClass && (c === 'b' || c === 'B')) return 2;
  if (c === '0') return /[0-9]/.test(s[i + 2] ?? '') ? refuse() : 2;
  if (c === 'x') return isHex(s.slice(i + 2, i + 4)) && s.slice(i + 2, i + 4).length === 2 ? 4 : refuse();
  if (c === 'u') return isHex(s.slice(i + 2, i + 6)) && s.slice(i + 2, i + 6).length === 4 ? 6 : refuse();
  if (isAsciiAlnum(c) || c.charCodeAt(0) > 0x7e) return refuse(); // backreferences, \k, \c, \p, octal, unknown letters
  return 2; // escaped punctuation: a literal
}

function parseClass(s: string, i: number): number {
  let j = i + 1;
  if (s[j] === '^') j++;
  if (s[j] === ']') return refuse(); // `[]` and `[^]`
  while (j < s.length && s[j] !== ']') j += s[j] === '\\' ? escapeLen(s, j, true) : 1;
  return j < s.length ? j + 1 : refuse();
}

function parseQuant(s: string, i: number): { q: Quant; end: number } | null {
  const c = s[i];
  let q: Quant, end = i + 1;
  if (c === '*') q = { min: 0, max: Infinity };
  else if (c === '+') q = { min: 1, max: Infinity };
  else if (c === '?') q = { min: 0, max: 1 };
  else if (c === '{') {
    const m = /^\{(\d{1,4})(?:(,)(\d{0,4}))?\}/.exec(s.slice(i));
    if (!m) return refuse(); // a `{` that is not a quantifier is a literal in the engine: refused, fail closed
    const min = Number(m[1]), max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
    if (min > QMAX || (max !== Infinity && (max > QMAX || max < min))) return refuse();
    q = { min, max }; end = i + m[0].length;
  } else return null;
  if (s[end] === '?') end++; // lazy
  return { q, end };
}

function parseSeq(s: string, i: number, depth: number): { alts: Item[][]; end: number } {
  if (depth > 20) return refuse();
  const alts: Item[][] = [[]];
  while (i < s.length) {
    const c = s[i] as string, seq = alts[alts.length - 1] as Item[];
    if (c === ')') { if (depth === 0) return refuse(); return { alts, end: i }; }
    if (c === '|') { alts.push([]); i++; continue; }
    let item: Item, next: number;
    if (c === '(') {
      let look = false, j = i + 1;
      if (s[j] === '?') {
        const k = s.slice(j, j + 2);
        if (k === '?:') j += 2; else if (k === '?=' || k === '?!') { j += 2; look = true; } else return refuse(); // lookbehind, named groups, flags
      }
      const inner = parseSeq(s, j, depth + 1);
      if (s[inner.end] !== ')') return refuse();
      item = { t: 'group', alts: inner.alts, look }; next = inner.end + 1;
    } else if (c === '[') { next = parseClass(s, i); item = { t: 'atom', src: s.slice(i, next) }; }
    else if (c === '\\') { next = i + escapeLen(s, i, false); const e = s[i + 1]; item = e === 'b' || e === 'B' ? { t: 'anchor' } : { t: 'atom', src: s.slice(i, next) }; }
    else if (c === '^' || c === '$') { item = { t: 'anchor' }; next = i + 1; }
    else if (c === ']' || c === '}' || c === '{' || c === '*' || c === '+' || c === '?') return refuse(); // a quantifier with nothing to repeat, a stray bracket
    else { item = { t: 'atom', src: c }; next = i + 1; }
    const qn = next < s.length ? parseQuant(s, next) : null;
    if (qn) {
      if (item.t === 'anchor' || (item.t === 'group' && item.look)) return refuse();
      item.q = qn.q; next = qn.end;
      if (next < s.length && parseQuantSafe(s, next)) return refuse(); // `a**`, `a{2}{3}`
    }
    seq.push(item); i = next;
  }
  if (depth > 0) return refuse(); // an unclosed group
  return { alts, end: i };
}
const parseQuantSafe = (s: string, i: number): boolean => { const c = s[i]; return c === '*' || c === '+' || c === '?' || c === '{'; };

// ---- character sets of atoms (BMP code units), for the overlap tests ----
const sets = new Map<string, Uint8Array>();
function setOf(src: string, flags: string): Uint8Array {
  const k = `${flags}\u0000${src}`;
  let b = sets.get(k);
  if (b) return b;
  const re = new RegExp(`^(?:${src})$`, flags);
  b = new Uint8Array(0x10000);
  for (let c = 0; c < 0x10000; c++) if (re.test(String.fromCharCode(c))) b[c] = 1;
  if (sets.size < 256) sets.set(k, b);
  return b;
}
function overlap(a: Atom, b: Atom, flags: string): boolean {
  const x = setOf(a.src, flags), y = setOf(b.src, flags);
  for (let c = 0; c < 0x10000; c++) if (x[c] && y[c]) return true;
  return false;
}

const repeats = (q: Quant | undefined): boolean => q !== undefined && q.max > 1;
const unbounded = (q: Quant | undefined): boolean => q !== undefined && q.max === Infinity;

/** Every quantified atom inside a repeated group's body; refuses an alternation, a lookahead or a quantified group anywhere in it. */
function bodyAtoms(items: Item[], out: Atom[]): void {
  for (const it of items) {
    if (it.t === 'atom') { if (it.q) out.push(it); continue; }
    if (it.t === 'group') {
      if (it.q || it.look || it.alts.length > 1) refuse();
      bodyAtoms(it.alts[0] as Item[], out);
    }
  }
}

function checkSeq(items: Item[], flags: string): void {
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as Item;
    if (it.t === 'group') {
      if (repeats(it.q)) {
        if (it.look || it.alts.length > 1) refuse();
        const body = it.alts[0] as Item[], quantified: Atom[] = [];
        bodyAtoms(body, quantified);
        if (quantified.length) {
          const first = body[0];
          if (!first || first.t !== 'atom' || first.q || quantified.some((a) => overlap(first, a, flags))) refuse();
        }
      }
      for (const alt of it.alts) checkSeq(alt, flags);
      continue;
    }
    if (it.t !== 'atom' || !unbounded(it.q)) continue;
    // an unbounded atom: what follows it, until something it cannot match, must not be a quantified atom it overlaps
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j] as Item;
      if (b.t === 'anchor') continue;
      if (b.t === 'group') break;
      if (!overlap(it, b, flags)) { if (b.q && b.q.min === 0) continue; break; }
      if (b.q) refuse();
    }
  }
}

const verdicts = new Map<string, boolean>();
/** True when `src` (compiled without the `u` flag, with `flags`) uses only the constructs above. Never throws; memoized. */
export function regexSafe(src: string, flags = ''): boolean {
  const k = `${flags}\u0000${src}`, hit = verdicts.get(k);
  if (hit !== undefined) return hit;
  let ok: boolean;
  try {
    new RegExp(src, flags); // the engine's own syntax check first
    const { alts } = parseSeq(src, 0, 0);
    for (const alt of alts) checkSeq(alt, flags);
    ok = true;
  } catch { ok = false; }
  if (verdicts.size < 256) verdicts.set(k, ok);
  return ok;
}
