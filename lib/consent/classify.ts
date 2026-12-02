// lib/consent/classify.ts: what the consent hook (src/commands/consent.ts) gates. classifyCommand reads a shell command the way a shell splits
// it (quotes, escapes, `;` `&&` `||` `|` `&` newlines, subshells, `$(...)` and backticks, `bash -c` / `sh -c` / `eval` / `env -S` strings) and
// finds `setup trust`, `setup connect` or `setup doctor --fix --alias` wherever they appear as separate words, whatever starts them (`plangraph`,
// an absolute path, `node .../entry.js`, an env prefix, `npx`, a variable). Text inside one quoted word (`echo "setup trust x"`) is an argument,
// not a command. Inline code of another interpreter (`node -e`, `python -c`) is matched by pattern. touchesProtectedFile finds tool calls
// that write plangraph's trust store, its user config directory (jira-sites.json, consent tokens) or any file named jira-sites.json or
// trusted-sites.json. Conservative: when unsure it says yes (an extra dialog is cheap, a missed one is not). Neither function throws.
// Known limit: a command hidden in a file that is written first and run later (a script, a package.json script) is not seen here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalTarget, trustFile } from '../fetch/trust.ts';

type Env = Readonly<Record<string, string | undefined>>;
type ConsentKind = 'trust' | 'approve-alias' | 'connect' | 'none';
export interface Classification { kind: ConsentKind; target?: string; alias?: string }
interface Seg { words: string[]; redirs: Array<{ op: string; target: string }> }

const MAX_DEPTH = 8;
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|mksh|ash|fish|su)$/;
const STRING_RUNNERS = /^(?:watch|script|tmux|screen|parallel|flock)$/; // run a command given as one string
const INTERPRETERS = /^(?:node|nodejs|bun|deno|python[0-9.]*|pypy[0-9.]*|perl|ruby|php|osascript|pwsh|powershell|lua|awk|gawk)$/;
const INLINE_GATED = /\bsetup\s+(?:trust|connect)\b|\bsetup\s+doctor\b[\s\S]*--alias|fetch[/\\]trust/;
const PROTECTED_NAMES = new Set(['jira-sites.json', 'trusted-sites.json']);
const INLINE_PROTECTED = /trusted-sites|jira-sites|plangraph[/\\](?:trust|consent)\b/;
const WRITERS = /^(?:tee|cp|mv|install|ln|rsync|gcp|gmv)$/; // every operand may be the destination
const OPT_WITH_VALUE = new Set(['--dir']); // plangraph's global option that takes a value

/** Split a shell command into simple commands. Unterminated quotes run to the end; nothing throws. `nested` holds `$(...)` and backtick bodies. */
function lex(src: string): { segs: Seg[]; nested: string[] } {
  const segs: Seg[] = [], nested: string[] = [], n = src.length;
  let seg: Seg = { words: [], redirs: [] }, cur = '', has = false, op: string | null = null, i = 0;
  const endWord = () => { if (has) { if (op) seg.redirs.push({ op, target: cur }); else seg.words.push(cur); op = null; } cur = ''; has = false; };
  const endSeg = () => { endWord(); op = null; if (seg.words.length || seg.redirs.length) segs.push(seg); seg = { words: [], redirs: [] }; };
  const sub = (from: number, close: (s: string, at: number) => number, skip: number) => { const e = close(src, from + skip); nested.push(src.slice(from + skip, e)); cur += src.slice(from, e + 1); has = true; return e + 1; };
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
        else { cur += e; i++; }
      }
      i++; continue;
    }
    if (c === '\\') { if (d !== '\n' && d !== undefined) { cur += d; has = true; } i += 2; continue; }
    if (c === '$' && d === '(') { i = sub(i, closeParen, 2); continue; }
    if (c === '`') { i = sub(i, closeTick, 1); continue; }
    if (c === '#' && !has) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '\n' || c === ';' || c === '(' || c === ')') { endSeg(); i++; continue; }
    if (c === '|') { endSeg(); i += d === '|' || d === '&' ? 2 : 1; continue; }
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

const base = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
/** Index of the next operand at or after `from` (options skipped; `--dir` takes its value), or -1. */
function operand(words: readonly string[], from: number): number {
  for (let j = from; j < words.length; j++) {
    const w = words[j] as string;
    if (w === '--') return j + 1 < words.length ? j + 1 : -1;
    if (w.length > 1 && w.startsWith('-')) { if (OPT_WITH_VALUE.has(w)) j++; continue; }
    return j;
  }
  return -1;
}
/** The code string a `-c` style option of a shell carries in this segment, if any. */
function dashC(words: readonly string[], from: number): string | undefined {
  for (let j = from; j < words.length; j++) if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[j] as string)) { const k = operand(words, j + 1); return k < 0 ? undefined : words[k]; }
  return undefined;
}
/** Strings in this segment that a shell will run as a command: `bash -c X`, `eval X ...`, `env -S X`, `watch X`. */
function innerCommands(words: readonly string[]): string[] {
  const out: string[] = [];
  words.forEach((w, i) => {
    const b = base(w);
    if (SHELLS.test(b)) { const code = dashC(words, i + 1); if (code !== undefined) out.push(code); }
    else if (b === 'eval') out.push(words.slice(i + 1).join(' '));
    else if (b === 'env') { const j = words.findIndex((x, k) => k > i && (x === '-S' || x.startsWith('--split-string'))); if (j > 0) out.push(words.slice(words[j] === '-S' || words[j] === '--split-string' ? j + 1 : j).join(' ').replace(/^--split-string=/, '')); }
    else if (STRING_RUNNERS.test(b)) out.push(...words.slice(i + 1).filter((x) => /\s/.test(x)));
  });
  return out;
}
/** Inline code of a non-shell interpreter (`node -e CODE`, `python3 -c CODE`): every later word (only a pattern is matched against them). */
const inlineCode = (words: readonly string[]): string[] => { const i = words.findIndex((w) => INTERPRETERS.test(base(w))); return i < 0 ? [] : words.slice(i + 1); };

function gatedIn(words: readonly string[]): Classification[] {
  const out: Classification[] = [];
  words.forEach((w, i) => {
    if (w !== 'setup') return;
    const j = operand(words, i + 1), sub = j < 0 ? undefined : words[j];
    if (sub === 'trust' || sub === 'connect') { const k = operand(words, j + 1); out.push(k < 0 ? { kind: sub } : { kind: sub, target: words[k] as string }); return; }
    if (sub !== 'doctor') return;
    const rest = words.slice(j + 1), at = rest.findIndex((x) => x === '--alias' || x.startsWith('--alias='));
    if (!rest.includes('--fix') || at < 0) return;
    const a = (rest[at] as string).startsWith('--alias=') ? (rest[at] as string).slice(8) : rest[at + 1];
    out.push(a === undefined ? { kind: 'approve-alias' } : { kind: 'approve-alias', alias: a });
  });
  return out;
}
function gatedInline(code: string): Classification[] {
  if (!INLINE_GATED.test(code)) return [];
  const t = /\bsetup\s+(trust|connect)\s+([^\s'"`);]+)/.exec(code);
  if (t) return [{ kind: t[1] as 'trust' | 'connect', target: t[2] as string }];
  const a = /\bsetup\s+doctor\b[\s\S]*--alias[=\s]+([A-Za-z0-9_-]+)/.exec(code);
  if (a) return [{ kind: 'approve-alias', alias: a[1] as string }];
  return [{ kind: /\bsetup\s+connect\b/.test(code) ? 'connect' : /--alias/.test(code) && !/\bsetup\s+trust\b/.test(code) ? 'approve-alias' : 'trust' }];
}

function walk(src: string, depth: number): Classification[] {
  if (depth > MAX_DEPTH) return gatedInline(src);
  const { segs, nested } = lex(src), out: Classification[] = [];
  for (const s of segs) {
    out.push(...gatedIn(s.words));
    for (const c of innerCommands(s.words)) out.push(...walk(c, depth + 1));
    for (const c of inlineCode(s.words)) out.push(...gatedInline(c));
  }
  for (const c of nested) out.push(...walk(c, depth + 1));
  return out;
}

/** Every gated command in `command`, de-duplicated, in order. */
export function classifyAll(command: string): Classification[] {
  if (typeof command !== 'string') return [];
  try {
    const seen = new Set<string>(), out: Classification[] = [];
    for (const c of walk(command, 0)) {
      const t = c.target === undefined ? undefined : canonicalTarget(c.target) ?? c.target;
      const one: Classification = { kind: c.kind, ...(t === undefined ? {} : { target: t }), ...(c.alias === undefined ? {} : { alias: c.alias }) };
      const k = JSON.stringify(one);
      if (!seen.has(k)) { seen.add(k); out.push(one); }
    }
    return out;
  } catch { return [{ kind: 'trust' }]; } // not expected; a classifier failure is treated as a gated command
}

/** The first gated command in `command` (see classifyAll), or `{ kind: 'none' }`. */
export function classifyCommand(command: string): Classification {
  return classifyAll(command)[0] ?? { kind: 'none' };
}

// ---- protected files ----

/** The directories whose contents decide where credentials go: the trust directory and every place the user config directory can be. */
function protectedRoots(env: Env): string[] {
  const home = env.HOME || os.homedir(), roots = [path.dirname(trustFile(env)), path.join(home, '.config', 'plangraph'), path.join(os.homedir(), '.config', 'plangraph')];
  if (env.PLANGRAPH_CONFIG_DIR) roots.push(path.resolve(env.PLANGRAPH_CONFIG_DIR));
  if (env.XDG_CONFIG_HOME) roots.push(path.join(path.resolve(env.XDG_CONFIG_HOME), 'plangraph'));
  if (env.CLAUDE_PLUGIN_DATA && path.isAbsolute(env.CLAUDE_PLUGIN_DATA)) roots.push(path.join(env.CLAUDE_PLUGIN_DATA, 'trust'));
  return [...new Set(roots.flatMap((r) => [r, real(r)]))].map((r) => r.toLowerCase());
}
/** `p` with its deepest existing ancestor resolved through symlinks (the rest appended), so a link in the work tree cannot hide the target. */
function real(p: string): string {
  let head = path.resolve(p), tail = '';
  for (;;) {
    try { return path.join(fs.realpathSync(head), tail); } catch { /* not there yet: try the parent */ }
    const up = path.dirname(head);
    if (up === head) return path.resolve(p);
    tail = path.join(path.basename(head), tail); head = up;
  }
}
function isProtectedPath(p: string, env: Env, cwd: string): boolean {
  const home = env.HOME || os.homedir();
  const abs = path.resolve(cwd, p === '~' || p.startsWith('~/') ? path.join(home, p.slice(1)) : p);
  if (PROTECTED_NAMES.has(path.basename(abs).toLowerCase())) return true;
  const roots = protectedRoots(env);
  return [abs, real(abs)].some((x) => { const l = x.toLowerCase(); return /[/\\]plangraph[/\\](?:trust|consent)(?:[/\\]|$)/.test(l) || roots.some((r) => l === r || l.startsWith(r + path.sep)); });
}
/** A shell word as a path: `~`, `$HOME`, `$PLANGRAPH_CONFIG_DIR`, `$XDG_CONFIG_HOME`, `$CLAUDE_PLUGIN_DATA` and `$PWD` expanded; null when another variable remains. */
function expand(w: string, env: Env, cwd: string): string | null {
  const vals: Record<string, string | undefined> = { HOME: env.HOME || os.homedir(), PLANGRAPH_CONFIG_DIR: env.PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA, PWD: cwd };
  const out = w.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k: string) => vals[k] ?? m);
  return out.includes('$') ? null : out;
}
function wordHits(w: string, env: Env, cwd: string): boolean {
  const e = expand(w, env, cwd);
  if (e === null) return /plangraph|trusted-sites|jira-sites/i.test(w); // an unknown variable: judged by the visible text
  return e !== '' && isProtectedPath(e, env, cwd);
}
const WRAPPERS = /^(?:sudo|env|command|exec|nohup|time|nice|ionice|doas|xargs|timeout|stdbuf|\{|!|then|do|else|if|while|until)$/;
/** The command word of a segment, after assignments and wrappers (best effort; their own options are skipped as `-x` words). */
function commandAt(words: readonly string[]): number {
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w.startsWith('-') || /^\d+$/.test(w) || WRAPPERS.test(base(w))) continue;
    return i;
  }
  return -1;
}
function shellWrites(src: string, env: Env, start: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return INLINE_PROTECTED.test(src);
  const { segs, nested } = lex(src);
  let cwd = start;
  for (const s of segs) {
    if (s.redirs.some((r) => /^(?:>|>>|>\||&>|&>>|<>|>&)$/.test(r.op) && !/^(?:\d+|-)$/.test(r.target) && wordHits(r.target, env, cwd))) return true;
    const at = commandAt(s.words), name = at < 0 ? '' : base(s.words[at] as string), args = at < 0 ? [] : s.words.slice(at + 1);
    if (name === 'cd') { const k = operand(args, 0), e = k < 0 ? env.HOME || os.homedir() : expand(args[k] as string, env, cwd); if (e !== null) cwd = path.resolve(cwd, e); continue; }
    const operands = args.filter((a) => !a.startsWith('-'));
    if (WRITERS.test(name) && operands.some((a) => wordHits(a, env, cwd))) return true;
    if (/^(?:g?sed|perl)$/.test(name) && args.some((a) => /^(?:-[A-Za-z]*i|--in-place)/.test(a)) && operands.some((a) => wordHits(a, env, cwd))) return true;
    if (name === 'dd' && args.some((a) => a.startsWith('of=') && wordHits(a.slice(3), env, cwd))) return true;
    if (innerCommands(s.words).some((c) => shellWrites(c, env, cwd, depth + 1))) return true;
    if (inlineCode(s.words).some((c) => INLINE_PROTECTED.test(c))) return true;
  }
  return nested.some((c) => shellWrites(c, env, cwd, depth + 1));
}

/**
 * True when this tool call writes into plangraph's trust directory or user config directory, or at a file named jira-sites.json or
 * trusted-sites.json: `Write`/`Edit` (file_path), `NotebookEdit` (notebook_path), or a `Bash` command with a redirection, `tee`, `cp`, `mv`,
 * `install`, `ln`, `rsync`, `sed -i`, `perl -i` or `dd of=` aimed there. Relative paths resolve against `cwd` (the hook input's cwd).
 */
export function touchesProtectedFile(toolName: string, input: Record<string, unknown>, { env = process.env, cwd = process.cwd() }: { env?: Env; cwd?: string } = {}): boolean {
  try {
    if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') return typeof input?.file_path === 'string' && isProtectedPath(input.file_path, env, cwd);
    if (toolName === 'NotebookEdit') return typeof input?.notebook_path === 'string' && isProtectedPath(input.notebook_path, env, cwd);
    if (toolName === 'Bash') return typeof input?.command === 'string' && shellWrites(input.command, env, cwd, 0);
    return false;
  } catch { return true; } // not expected; fail closed
}
