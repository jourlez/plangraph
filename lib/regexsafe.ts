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
// - a repeated group whose body can match nothing (`(?:)*`);
// - two choice points next to each other that can trade characters. A choice point is an atom or group with a quantifier whose maximum
//   exceeds its minimum (`? * + {n,m}`), an alternation whose branches can start with the same character or be empty, or a group holding
//   one. After each choice point the items that follow are scanned, skipping anchors, lookaheads, items that can match nothing (`x?`,
//   `(?:x)*`) and plain items the choice point can end with (`1` after `\d+`); another choice point reached that can start with a character
//   the first can end with (or, for two groups, start with) is refused (`\d+\d+`, `\d+(?:x)?\d+`, `.*x.*`, `(?:.)*(?:.)*`, `a?a?`,
//   `\d{1,9}\d{1,9}`, `(?:a+)?a+`). The scan stops at a plain item or choice point that cannot overlap. Character sets are computed
//   exactly (with the flags), so `.` and negated classes overlap nearly everything;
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

// ---- first and last character sets of items, for the choice-point scan ----
type Bytes = Uint8Array;
const EMPTY: Bytes = new Uint8Array(0x10000);
function union(a: Bytes, b: Bytes): Bytes {
  if (a === EMPTY) return b;
  if (b === EMPTY) return a;
  const o = new Uint8Array(0x10000);
  for (let c = 0; c < 0x10000; c++) o[c] = (a[c] as number) | (b[c] as number);
  return o;
}
function meets(a: Bytes, b: Bytes): boolean {
  if (a === EMPTY || b === EMPTY) return false;
  for (let c = 0; c < 0x10000; c++) if (a[c] && b[c]) return true;
  return false;
}
/** first/last: the characters a match of the item can start/end with; nullable: it can match nothing; choice: matching it involves a
 * choice (a quantifier whose maximum exceeds its minimum, an alternation whose branches can start alike or be empty, or such an item inside
 * a group); skip: an anchor or a lookahead, which consumes nothing. */
type Info = { first: Bytes; last: Bytes; nullable: boolean; choice: boolean; skip: boolean };
const SKIP: Info = { first: EMPTY, last: EMPTY, nullable: true, choice: false, skip: true };
function info(it: Item, flags: string, memo: Map<Item, Info>): Info {
  const hit = memo.get(it);
  if (hit) return hit;
  let r: Info;
  if (it.t === 'anchor' || (it.t === 'group' && it.look)) r = SKIP;
  else if (it.t === 'atom') {
    const s = setOf(it.src, flags);
    r = { first: s, last: s, nullable: it.q?.min === 0, choice: !!it.q && it.q.max > it.q.min, skip: false };
  } else {
    let first: Bytes = EMPTY, last: Bytes = EMPTY, bodyNull = false, inner = false;
    const firsts: Bytes[] = [];
    for (const alt of it.alts) {
      const infos = alt.map((x) => info(x, flags, memo)).filter((x) => !x.skip);
      let f: Bytes = EMPTY, l: Bytes = EMPTY;
      for (const x of infos) { f = union(f, x.first); if (!x.nullable) break; }
      for (let k = infos.length - 1; k >= 0; k--) { const x = infos[k] as Info; l = union(l, x.last); if (!x.nullable) break; }
      if (infos.every((x) => x.nullable)) bodyNull = true;
      if (infos.some((x) => x.choice)) inner = true;
      firsts.push(f); first = union(first, f); last = union(last, l);
    }
    let alike = false;
    for (let a = 0; a < firsts.length && !alike; a++) for (let b = a + 1; b < firsts.length && !alike; b++) alike = meets(firsts[a] as Bytes, firsts[b] as Bytes);
    const q = it.q;
    r = { first, last, nullable: bodyNull || q?.min === 0, choice: (!!q && q.max > q.min) || inner || (it.alts.length > 1 && (alike || bodyNull)), skip: false };
  }
  memo.set(it, r);
  return r;
}

function checkSeq(items: Item[], flags: string, memo: Map<Item, Info>): void {
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as Item;
    if (it.t === 'group') {
      if (repeats(it.q)) {
        if (it.look || it.alts.length > 1) refuse();
        const body = it.alts[0] as Item[], quantified: Atom[] = [];
        if (body.every((x) => info(x, flags, memo).nullable)) refuse(); // a repeated group that can match nothing: `(?:)*`, `(?:^)+`
        bodyAtoms(body, quantified);
        if (quantified.length) {
          const first = body[0];
          if (!first || first.t !== 'atom' || first.q || quantified.some((a) => overlap(first, a, flags))) refuse();
        }
      }
      for (const alt of it.alts) checkSeq(alt, flags, memo);
    }
    const a = info(it, flags, memo);
    if (!a.choice) continue;
    // a choice point: scan what follows it, across items that can match nothing and items it could take over itself; another choice point
    // that can start with a character this one can end with (or, for two groups, start with) is refused (`\d+\d+`, `\d+(?:x)?\d+`,
    // `.*x.*`, `(?:.)*(?:.)*`, `a?a?`, `\d{1,9}\d{1,9}`)
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j] as Item, bi = info(b, flags, memo);
      if (bi.skip) continue;
      const hit = meets(a.last, bi.first) || (it.t === 'group' && b.t === 'group' && meets(a.first, bi.first));
      if (bi.choice && hit) refuse();
      if (bi.nullable) continue;
      if (!bi.choice && meets(a.last, bi.first)) continue; // `\d+1\d+`: the first `\d+` can take the `1`
      break;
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
    const memo = new Map<Item, Info>();
    for (const alt of alts) checkSeq(alt, flags, memo);
    ok = true;
  } catch { ok = false; }
  if (verdicts.size < 256) verdicts.set(k, ok);
  return ok;
}
/** The longest line a user pattern is run on when the pattern is not anchored: an anchored pattern costs O(n) per attempt, an unanchored one can be quadratic on one long word. Longer input is ignored by the caller. */
export const LINE_CAP = 2000;
