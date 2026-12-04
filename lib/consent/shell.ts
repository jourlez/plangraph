// lib/consent/shell.ts: the small shell reader behind lib/consent/classify.ts. lex() splits a command the way a shell does (quotes, escapes,
// `;` `&&` `||` `|` `&` newlines, subshells, redirections, `$(...)` and backtick bodies) without expanding anything. All work for one command
// (lexing, the strings run by eval/bash -c/env -S, every path check in classify.ts) spends from ONE Budget: a step count (deterministic) and a
// wall-clock deadline. When either runs out, spend() throws and the caller gates (ask): a hostile command can never time the hook out.
/** One simple command. `subs`: the `$(...)` and backtick bodies written in it (a shell runs them before the command itself), each with the index `at` of the word it is in (for a redirection target: of the next word). */
/** `expand[i]` is true when word `i` holds a `$` the shell would expand as a variable (bare, or inside double quotes): a `$` in single quotes, after a backslash or in `$'..'` is literal text. Command substitution `$(..)` is not counted here. */
export interface Seg { words: string[]; expand: boolean[]; redirs: Array<{ op: string; target: string }>; piped: boolean; subs: Array<{ at: number; code: string }> }

export const SHELLS = /^(?:sh|bash|zsh|dash|ksh|mksh|ash|fish|su)$/;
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
  let seg: Seg = { words: [], expand: [], redirs: [], piped: false, subs: [] }, cur = '', has = false, exp = false, op: string | null = null, i = 0;
  const endWord = () => { if (has) { if (op) seg.redirs.push({ op, target: cur }); else { seg.words.push(cur); seg.expand.push(exp); } op = null; } cur = ''; has = false; exp = false; };
  const endSeg = (toPipe = false) => { endWord(); op = null; if (seg.words.length || seg.redirs.length) segs.push(seg); seg = { words: [], expand: [], redirs: [], piped: toPipe, subs: [] }; };
  const sub = (from: number, close: (s: string, at: number) => number, skip: number) => { const e = close(src, from + skip); budget.spend(e - from); /* the scan for the closing bracket */ nested.push(src.slice(from + skip, e)); seg.subs.push({ at: seg.words.length, code: src.slice(from + skip, e) }); cur += src.slice(from, e + 1); has = true; return e + 1; };
  while (i < n) {
    const c = src[i] as string, d = src[i + 1];
    if (c === "'") { const j = src.indexOf("'", i + 1), e = j < 0 ? n : j; cur += src.slice(i + 1, e); has = true; i = e + 1; continue; }
    if (c === '$' && d === "'") { let j = i + 2; while (j < n && src[j] !== "'") { if (src[j] === '\\') j++; cur += src[j] ?? ''; j++; } has = true; i = j + 1; continue; }
    if (c === '"') {
      i++; has = true;
      while (i < n && src[i] !== '"') {
        const e = src[i] as string;
        if (e === '\\' && i + 1 < n && '"\\$`\n'.includes(src[i + 1] as string)) { if (src[i + 1] !== '\n') cur += src[i + 1]; i += 2; }
        else if (e === '$' && src[i + 1] === '(') i = sub(i, closeParen, 2);
        else if (e === '`') i = sub(i, closeTick, 1);
        else { if (e === '$') exp = true; cur += e; i++; }
      }
      i++; continue;
    }
    if (c === '\\') { if (d !== '\n' && d !== undefined) { cur += d; has = true; } i += 2; continue; }
    if (c === '$' && d === '(') { i = sub(i, closeParen, 2); continue; }
    if (c === '`') { i = sub(i, closeTick, 1); continue; }
    if (c === '#' && !has) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '\n' || c === ';' || c === '(' || c === ')') { endSeg(); i++; continue; }
    if (c === '|') { endSeg(d !== '|'); i += d === '|' || d === '&' ? 2 : 1; continue; }
    if (c === '&' && d === '>') { endWord(); const app = src[i + 2] === '>'; op = app ? '&>>' : '&>'; i += app ? 3 : 2; continue; }
    if (c === '&') { endSeg(); i += d === '&' ? 2 : 1; continue; }
    if (c === '>' || c === '<') {
      if (has && /^\d+$/.test(cur)) { cur = ''; has = false; } else endWord(); // `2>`: the digits are the descriptor, not a word
      const m = /^(?:>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.exec(src.slice(i, i + 3)) as RegExpExecArray;
      op = m[0]; i += m[0].length; continue;
    }
    if (c === '$') exp = true;
    cur += c; has = true; i++;
  }
  endSeg();
  return { segs, nested };
}
function closeParen(s: string, from: number): number {
  let depth = 1;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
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
