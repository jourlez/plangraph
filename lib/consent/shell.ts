// lib/consent/shell.ts: the small shell reader behind lib/consent/classify.ts. lex() splits a command the way a shell does (quotes, escapes,
// `;` `&&` `||` `|` `&` newlines, subshells, redirections, `$(...)` and backtick bodies) without expanding anything. All work for one command
// (lexing, the strings run by eval/bash -c/env -S, every path check in classify.ts) spends from ONE Budget: a step count (deterministic) and a
// wall-clock deadline. When either runs out, spend() throws and the caller gates (ask): a hostile command can never time the hook out.
/**
 * One simple command. `subs`: the `$(...)` and backtick bodies written in it (a shell runs them before the command itself), each with the index
 * `at` of the word it is in (for a redirection target: of the next word). A here-document (`<<EOF`, `<<-EOF`) is a redirection whose `body` is
 * its text: DATA, never read as command lines here; the `$(...)` and backticks of an unquoted body are expansions the shell runs, so they are
 * added to `subs` and `nested`. Whether the body is run as code depends on the command that reads it (lib/consent/classify.ts).
 */
export interface Seg { words: string[]; redirs: Array<{ op: string; target: string; body?: string }>; piped: boolean; subs: Array<{ at: number; code: string }> }

export const SHELLS = /^(?:sh|bash|zsh|dash|ksh|mksh|ash|fish|su)$/;
const isHeredoc = (op: string | null): boolean => op === '<<' || op === '<<-';
/** The lines after `from` up to the line equal to `delim` (leading tabs dropped first for `<<-`): the body, and the index of the end of the delimiter line (or the end of `src`). */
function readBody(src: string, from: number, delim: string, strip: boolean): { body: string; end: number } {
  const lines: string[] = [];
  let i = from;
  while (i < src.length) {
    const j = src.indexOf('\n', i), e = j < 0 ? src.length : j, line = src.slice(i, e);
    if ((strip ? line.replace(/^\t+/, '') : line) === delim) return { body: lines.join('\n'), end: e };
    lines.push(line);
    i = e + 1;
  }
  return { body: lines.join('\n'), end: src.length };
}
/** A here-document operator at `i` (`<<WORD`, `<<-'WORD'`, not `<<<`): its delimiter (quotes and backslashes removed), whether it was quoted, `<<-`, and where the word ends; null otherwise. */
function heredocAt(s: string, i: number): { delim: string; quoted: boolean; strip: boolean; next: number } | null {
  if (s[i] !== '<' || s[i + 1] !== '<' || s[i + 2] === '<') return null;
  let j = i + 2; const strip = s[j] === '-'; if (strip) j++;
  while (s[j] === ' ' || s[j] === '\t') j++;
  const m = /^[^\s;|&()<>]+/.exec(s.slice(j, j + 256));
  if (!m) return null;
  return { delim: m[0].replace(/['"\\]/g, ''), quoted: /['"\\]/.test(m[0]), strip, next: j + m[0].length };
}
/** The `$(...)` and backtick bodies of an unquoted here-document body (the expansions the shell runs). */
function expansions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    if (body[i] === '$' && body[i + 1] === '(') { const e = closeParen(body, i + 2); out.push(body.slice(i + 2, e)); i = e; }
    else if (body[i] === '`') { const e = closeTick(body, i + 1); out.push(body.slice(i + 1, e)); i = e; }
  }
  return out;
}
/** `t` with the bodies (and delimiter lines) of its here-documents removed: the text a word keeps once its data is set aside. */
export function dropHeredocBodies(t: string): string {
  if (!t.includes('<<')) return t;
  const waiting: Array<{ delim: string; strip: boolean }> = [];
  let out = '', i = 0;
  while (i < t.length) {
    const h = t[i] === '<' ? heredocAt(t, i) : null;
    if (h) { waiting.push({ delim: h.delim, strip: h.strip }); out += t.slice(i, h.next); i = h.next; continue; }
    if (t[i] === '\n' && waiting.length) { out += '\n'; let at = i + 1; for (const w of waiting.splice(0)) at = readBody(t, at, w.delim, w.strip).end + 1; i = at - 1; continue; }
    out += t[i]; i++;
  }
  return out;
}
const STRING_RUNNERS = /^(?:watch|script|tmux|screen|parallel|flock)$/; // run a command given as one string
export const INTERPRETERS = /^(?:node|nodejs|bun|deno|python[0-9.]*|pypy[0-9.]*|perl|ruby|php|osascript|pwsh|powershell|lua|awk|gawk)$/;
const OPT_WITH_VALUE = new Set(['--dir']); // plangraph's global option that takes a value

/** Steps (characters read, path checks) plus a wall-clock deadline for one classification; spend() throws when either runs out (the caller gates). */
export class Budget {
  #left: number; #end: number;
  constructor(steps: number, ms: number) { this.#left = steps; this.#end = performance.now() + ms; }
  spend(n: number): void { // the clock is read on every spend: it is cheap next to the work each spend stands for
    this.#left -= n;
    if (this.#left < 0 || performance.now() > this.#end) throw new Error('consent: command too complex to read');
  }
}

/** Split a shell command into simple commands. Unterminated quotes run to the end; nothing throws. `nested` holds `$(...)` and backtick bodies. */
export function lex(src: string, budget: Budget): { segs: Seg[]; nested: string[] } {
  budget.spend(src.length + 1);
  const segs: Seg[] = [], nested: string[] = [], n = src.length;
  let seg: Seg = { words: [], redirs: [], piped: false, subs: [] }, cur = '', has = false, quoted = false, op: string | null = null, i = 0;
  const pending: Array<{ seg: Seg; r: { op: string; target: string; body?: string }; quoted: boolean }> = []; // here-documents whose body starts after this line
  const endWord = () => {
    if (has) {
      if (op) { const r = { op, target: cur }; seg.redirs.push(r); if (isHeredoc(op)) pending.push({ seg, r, quoted }); }
      else seg.words.push(cur);
      op = null;
    }
    cur = ''; has = false; quoted = false;
  };
  const bodies = (from: number): number => { // read every pending body after the newline at from - 1; returns where to go on
    let at = from;
    for (const p of pending.splice(0)) {
      const { body, end } = readBody(src, at, p.r.target, p.r.op === '<<-');
      budget.spend(end - at + 1);
      p.r.body = body;
      if (!p.quoted) for (const code of expansions(body)) { nested.push(code); p.seg.subs.push({ at: p.seg.words.length, code }); }
      at = end + 1;
    }
    return at;
  };
  const endSeg = (toPipe = false) => { endWord(); op = null; if (seg.words.length || seg.redirs.length) segs.push(seg); seg = { words: [], redirs: [], piped: toPipe, subs: [] }; };
  const sub = (from: number, close: (s: string, at: number) => number, skip: number) => { const e = close(src, from + skip); budget.spend(e - from); /* the scan for the closing bracket */ nested.push(src.slice(from + skip, e)); seg.subs.push({ at: seg.words.length, code: src.slice(from + skip, e) }); cur += src.slice(from, e + 1); has = true; return e + 1; };
  while (i < n) {
    const c = src[i] as string, d = src[i + 1];
    if (c === "'") { const j = src.indexOf("'", i + 1), e = j < 0 ? n : j; cur += src.slice(i + 1, e); has = true; quoted = true; i = e + 1; continue; }
    if (c === '$' && d === "'") { let j = i + 2; while (j < n && src[j] !== "'") { if (src[j] === '\\') j++; cur += src[j] ?? ''; j++; } has = true; quoted = true; i = j + 1; continue; }
    if (c === '"') {
      i++; has = true; quoted = true;
      while (i < n && src[i] !== '"') {
        const e = src[i] as string;
        if (e === '\\' && i + 1 < n && '"\\$`\n'.includes(src[i + 1] as string)) { if (src[i + 1] !== '\n') cur += src[i + 1]; i += 2; }
        else if (e === '$' && src[i + 1] === '(') i = sub(i, closeParen, 2);
        else if (e === '`') i = sub(i, closeTick, 1);
        else { cur += e; i++; }
      }
      i++; continue;
    }
    if (c === '\\') { if (d !== '\n' && d !== undefined) { cur += d; has = true; quoted = true; } i += 2; continue; }
    if (c === '$' && d === '(') { i = sub(i, closeParen, 2); continue; }
    if (c === '`') { i = sub(i, closeTick, 1); continue; }
    if (c === '#' && !has) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '\n') { endWord(); if (pending.length) { endSeg(); i = bodies(i + 1); continue; } } // the here-document bodies start on the next line: data, not commands
    if (c === '\n' || c === ';' || c === '(' || c === ')') { endSeg(); i++; continue; }
    if (c === '|') { endSeg(d !== '|'); i += d === '|' || d === '&' ? 2 : 1; continue; }
    if (c === '&' && d === '>') { endWord(); const app = src[i + 2] === '>'; op = app ? '&>>' : '&>'; i += app ? 3 : 2; continue; }
    if (c === '&') { endSeg(); i += d === '&' ? 2 : 1; continue; }
    if (c === '>' || c === '<') {
      if (has && /^\d+$/.test(cur)) { cur = ''; has = false; } else endWord(); // `2>`: the digits are the descriptor, not a word
      const m = /^(?:>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.exec(src.slice(i, i + 3)) as RegExpExecArray;
      op = m[0]; i += m[0].length; continue;
    }
    cur += c; has = true; i++;
  }
  endSeg();
  return { segs, nested };
}
function closeParen(s: string, from: number): number {
  let depth = 1;
  const waiting: Array<{ delim: string; strip: boolean }> = []; // here-documents opened on this line: their bodies are skipped, never scanned for a bracket or a quote
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === '<') { const h = heredocAt(s, i); if (h) { waiting.push({ delim: h.delim, strip: h.strip }); i = h.next - 1; continue; } }
    if (c === '\n' && waiting.length) { let at = i + 1; for (const w of waiting.splice(0)) at = readBody(s, at, w.delim, w.strip).end + 1; i = at - 2; continue; }
    if (c === '\\') i++;
    else if (c === "'" || c === '"') { const j = s.indexOf(c, i + 1); if (j < 0) return s.length; i = j; }
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return s.length;
}
function closeTick(s: string, from: number): number {
  for (let i = from; i < s.length; i++) { if (s[i] === '\\') i++; else if (s[i] === '`') return i; }
  return s.length;
}

export const base = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
/** Index of the next operand at or after `from` (options skipped; `--dir` takes its value), or -1. */
export function operand(words: readonly string[], from: number): number {
  for (let j = from; j < words.length; j++) {
    const w = words[j] as string;
    if (w === '--') return j + 1 < words.length ? j + 1 : -1;
    if (w.length > 1 && w.startsWith('-')) { if (OPT_WITH_VALUE.has(w)) j++; continue; }
    return j;
  }
  return -1;
}
/** The code string a `-c` style option of a shell carries in this segment, if any. */
export function dashC(words: readonly string[], from: number): string | undefined {
  for (let j = from; j < words.length; j++) if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[j] as string)) { const k = operand(words, j + 1); return k < 0 ? undefined : words[k]; }
  return undefined;
}
/**
 * Strings in this segment that a shell will run as a command: `bash -c X`, `eval X ...`, `env -S X`, `watch X`. Only the FIRST of each kind in a
 * segment is followed: every later one is inside that string (or among its arguments), and is read when that string is. Linear in the words.
 */
export function innerCommands(words: readonly string[], budget: Budget): string[] {
  const out: string[] = [], done = new Set<string>();
  budget.spend(words.length);
  for (let i = 0; i < words.length; i++) {
    const b = base(words[i] as string), kind = SHELLS.test(b) ? 'shell' : b === 'eval' || b === 'env' ? b : STRING_RUNNERS.test(b) ? 'runner' : '';
    if (!kind || done.has(kind)) continue;
    let code: string | undefined;
    if (kind === 'shell') code = dashC(words, i + 1);
    else if (kind === 'eval') code = words.slice(i + 1).join(' ');
    else if (kind === 'env') { const j = words.findIndex((x, k) => k > i && (x === '-S' || x.startsWith('--split-string'))); if (j > 0) code = words.slice(words[j] === '-S' || words[j] === '--split-string' ? j + 1 : j).join(' ').replace(/^--split-string=/, ''); }
    else code = words.slice(i + 1).filter((x) => /\s/.test(x)).join('\n');
    done.add(kind); // dashC scans to the end of the segment, so a later shell word finds no other -c
    if (code !== undefined && code !== '') { budget.spend(code.length); out.push(code); }
  }
  return out;
}
/** Inline code of a non-shell interpreter (`node -e CODE`, `python3 -c CODE`): every later word (only a pattern is matched against them). */
export const inlineCode = (words: readonly string[]): string[] => { const i = words.findIndex((w) => INTERPRETERS.test(base(w))); return i < 0 ? [] : words.slice(i + 1); };
