// A T-SQL tokenizer for dependency reading: just enough to see names and keywords. Comments are dropped (block comments nest), strings and quoted names are one token.
// One pass over the text with indexOf for every closing mark, so a file that never closes a comment or a string costs no more than one that does. The text is untrusted data.

/** w: bare word; id: a [quoted] or "quoted" name (its value unquoted); str: a string's content; var: @name; tmp: #name; p: one punctuation character. */
export interface Tok { k: 'w' | 'id' | 'str' | 'var' | 'tmp' | 'p'; v: string }

const WORD = /[\p{L}\p{N}_$#@]/u;
const START = /[\p{L}_]/u;

/** The index of the closing `q` of a quoted run that starts at `from` (a doubled `q` is one character of it), or the length of the text. */
function closing(text: string, from: number, q: string): number {
  for (let i = from; ;) {
    const at = text.indexOf(q, i);
    if (at < 0) return text.length;
    if (text[at + 1] !== q) return at;
    i = at + 2;
  }
}

/** The index after the block comment that opens at `i`. Each mark is searched forward only, so the cost is linear however deep the nesting. */
function afterComment(text: string, i: number): number {
  let depth = 1, j = i + 2, open = text.indexOf('/*', j), shut = text.indexOf('*/', j);
  while (depth > 0) {
    if (open >= 0 && open < j) open = text.indexOf('/*', j);
    if (shut >= 0 && shut < j) shut = text.indexOf('*/', j);
    if (shut < 0) return text.length;
    if (open >= 0 && open < shut) { depth++; j = open + 2; } else { depth--; j = shut + 2; }
  }
  return j;
}

export function tokenize(text: string): Tok[] {
  const out: Tok[] = [], n = text.length;
  const word = (from: number): number => { let i = from; while (i < n && WORD.test(text[i] as string)) i++; return i; };
  for (let i = 0; i < n;) {
    const c = text[i] as string, d = text[i + 1];
    if (c <= ' ') { i++; continue; }
    if (c === '-' && d === '-') { const e = text.indexOf('\n', i); i = e < 0 ? n : e + 1; continue; }
    if (c === '/' && d === '*') { i = afterComment(text, i); continue; }
    if (c === "'" || ((c === 'N' || c === 'n') && d === "'")) { const from = i + (c === "'" ? 1 : 2), e = closing(text, from, "'"); out.push({ k: 'str', v: text.slice(from, e) }); i = e + 1; continue; }
    if (c === '[' || c === '"') { const q = c === '[' ? ']' : '"', e = closing(text, i + 1, q); out.push({ k: 'id', v: text.slice(i + 1, e).replaceAll(q + q, q) }); i = e + 1; continue; }
    if (c === '@' || c === '#') { const e = word(i + 1); out.push({ k: c === '@' ? 'var' : 'tmp', v: text.slice(i, e) }); i = e; continue; }
    if (START.test(c)) { const e = word(i + 1); out.push({ k: 'w', v: text.slice(i, e) }); i = e; continue; }
    if (c >= '0' && c <= '9') { let j = i + 1; while (j < n && /[\w.]/.test(text[j] as string)) j++; i = j; continue; }
    out.push({ k: 'p', v: c }); i++;
  }
  return out;
}
