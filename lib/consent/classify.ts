// lib/consent/classify.ts: what the consent hook (src/commands/consent.ts) gates. The hook is a best-effort gate: when unsure, it gates.
// classifyCommand reads a shell command the way a shell splits it (lib/consent/shell.ts) and finds `setup trust`, `setup connect` or
// `setup doctor --fix --alias` wherever they appear as separate words, whatever starts them (`plangraph`, an absolute path, `node .../entry.js`,
// an env prefix, `npx`). It follows `bash -c` / `sh -c` / `eval` / `env -S` strings, `$(...)` and backticks. Text inside one quoted word
// (`echo "setup trust x"`) is an argument, not a command. It gates without a site (unsure) when a plangraph command or the words setup, trust,
// connect or doctor meet an unexpanded variable, when a variable is set to plangraph text or one of those words, when a shell or xargs reads
// its commands from a pipe, a here-string or a here-document, and when a shell string or eval is only a variable. Inline code of another
// interpreter (`node -e`, `python -c`) is matched by pattern. An over-long or over-complex command is gated (ask), never timed out.
// touchesProtectedFile finds tool calls that write plangraph's trust store, its user config directory (jira-sites.json, consent tokens) or any
// file named jira-sites.json or trusted-sites.json. Neither function throws.
// Known limit: a command hidden in a file that is written first and run later (a script, a package.json script) is not seen here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalTarget, trustFile } from '../fetch/trust.ts';
import { Budget, SHELLS, base, dashC, innerCommands, inlineCode, lex, operand } from './shell.ts';

type Env = Readonly<Record<string, string | undefined>>;
type ConsentKind = 'trust' | 'approve-alias' | 'connect' | 'none';
export interface Classification { kind: ConsentKind; target?: string; alias?: string }

const MAX_DEPTH = 8;
const MAX_INPUT = 64 * 1024; // characters of one command; longer is gated unread
const MAX_WORK = 1024 * 1024; // characters lexed for one command, recursion included
const INLINE_GATED = /\bsetup[\W_]{1,8}(?:trust|connect)\b|\bsetup[\W_]{1,8}doctor\b[\s\S]*--alias|fetch[/\\]trust/;
const GATED_WORDS = new Set(['setup', 'trust', 'connect', 'doctor']);
const PLANGRAPHISH = /plangraph|entry\.js/i;
const STDIN_OPS = new Set(['<', '<<', '<<-', '<<<', '<&']);
const PROTECTED_NAMES = new Set(['jira-sites.json', 'trusted-sites.json']);
const INLINE_PROTECTED = /trusted-sites|jira-sites|plangraph[/\\](?:trust|consent)\b/;
const READERS = /^(?:cat|ls|head|tail|grep|egrep|fgrep|rg|stat|wc|file|diff|less|more|echo|printf|realpath|readlink|jq)$/; // never write their operands
const UNSURE: Classification = { kind: 'trust' };

/** A word with an unexpanded variable (a `$` outside `$(...)` and backticks, whose bodies are read on their own). */
const hasVar = (w: string): boolean => w.replace(/\$\([^)]*\)|`[^`]*`/g, '').includes('$');
const assignment = (w: string): [string, string] | null => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w); return m ? [m[1] as string, m[2] as string] : null; };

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
  const t = /\bsetup[\W_]{1,8}(trust|connect)[\W_]{1,8}([A-Za-z0-9][^\s'"`),\]]*)/.exec(code);
  if (t) return [{ kind: t[1] as 'trust' | 'connect', target: t[2] as string }];
  const a = /\bsetup[\W_]{1,8}doctor\b[\s\S]*--alias[=\s'",]+([A-Za-z0-9_-]+)/.exec(code);
  if (a) return [{ kind: 'approve-alias', alias: a[1] as string }];
  return [{ kind: /\bsetup[\W_]{1,8}connect\b/.test(code) ? 'connect' : /--alias/.test(code) && !/\bsetup[\W_]{1,8}trust\b/.test(code) ? 'approve-alias' : 'trust' }];
}
/** True when this simple command may run plangraph in a way the words do not show (see the header). */
function unsure(s: import('./shell.ts').Seg): boolean {
  const ws = s.words, named = ws.some((w) => PLANGRAPHISH.test(w) || GATED_WORDS.has(w));
  if (named && ws.some(hasVar)) return true;
  if (ws.some((w) => { const a = assignment(w); return a !== null && (PLANGRAPHISH.test(a[1]) || GATED_WORDS.has(a[1].trim())); })) return true;
  if (ws.some((w) => base(w) === 'xargs') && named) return true;
  return ws.some((w, i) => SHELLS.test(base(w)) && dashC(ws, i + 1) === undefined && (s.piped || s.redirs.some((r) => STDIN_OPS.has(r.op))));
}

function walk(src: string, depth: number, budget: Budget): Classification[] {
  if (depth > MAX_DEPTH) { const g = gatedInline(src); return g.length ? g : [UNSURE]; }
  const { segs, nested } = lex(src, budget), out: Classification[] = [];
  for (const s of segs) {
    const found = gatedIn(s.words);
    out.push(...found);
    if (!found.length && unsure(s)) out.push(UNSURE);
    for (const c of innerCommands(s.words)) out.push(...(/^\s*["']?\$/.test(c) ? [UNSURE] : walk(c, depth + 1, budget)));
    for (const c of inlineCode(s.words)) out.push(...gatedInline(c));
  }
  for (const c of nested) out.push(...walk(c, depth + 1, budget));
  return out;
}

/** Every gated command in `command`, de-duplicated, in order. An unsure gate (no site) is dropped when a named one is present. */
export function classifyAll(command: string): Classification[] {
  if (typeof command !== 'string') return [];
  if (command.length > MAX_INPUT) return [UNSURE];
  let all: Classification[];
  try { all = walk(command, 0, new Budget(MAX_WORK)); } catch { return [UNSURE]; } // over budget (or not expected): gate
  const seen = new Set<string>(), out: Classification[] = [];
  for (const c of all) {
    const t = c.target === undefined ? undefined : canonicalTarget(c.target) ?? c.target;
    const one: Classification = { kind: c.kind, ...(t === undefined ? {} : { target: t }), ...(c.alias === undefined ? {} : { alias: c.alias }) };
    const k = JSON.stringify(one);
    if (!seen.has(k)) { seen.add(k); out.push(one); }
  }
  const named = out.filter((c) => c.target !== undefined || c.alias !== undefined || c.kind !== 'trust');
  return named.length ? named : out;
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
const tilde = (p: string, env: Env): string => (p === '~' || p.startsWith('~/') ? path.join(env.HOME || os.homedir(), p.slice(1)) : p);
function isProtectedPath(p: string, env: Env, cwd: string): boolean {
  const abs = path.resolve(cwd, tilde(p, env));
  if (PROTECTED_NAMES.has(path.basename(abs).toLowerCase())) return true;
  const roots = protectedRoots(env);
  return [abs, real(abs)].some((x) => { const l = x.toLowerCase(); return /[/\\]plangraph[/\\](?:trust|consent)(?:[/\\]|$)/.test(l) || roots.some((r) => l === r || l.startsWith(r + path.sep)); });
}

interface Shell { env: Env; cwd: string; vars: Map<string, string>; dirs: string[] }
/** A shell word as a path: `~`, the variables set earlier in the command, `$HOME`, `$PLANGRAPH_CONFIG_DIR`, `$XDG_CONFIG_HOME`, `$CLAUDE_PLUGIN_DATA` and `$PWD` expanded; null when another variable remains. */
function expand(w: string, sh: Shell): string | null {
  const { env } = sh, known: Record<string, string | undefined> = { HOME: env.HOME || os.homedir(), PLANGRAPH_CONFIG_DIR: env.PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA, PWD: sh.cwd };
  const out = w.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k: string) => sh.vars.get(k) ?? known[k] ?? m);
  return out.includes('$') ? null : tilde(out, env);
}
/** True when the word names a protected path. An unknown variable is judged by the visible text, or counts as a hit when `unknownHits`. */
function wordHits(w: string, sh: Shell, unknownHits = false): boolean {
  const e = expand(w, sh);
  if (e === null) return unknownHits || /plangraph|trusted-sites|jira-sites/i.test(w);
  return e !== '' && isProtectedPath(e, sh.env, sh.cwd);
}
const WRAPPERS = /^(?:sudo|env|command|exec|nohup|time|nice|ionice|doas|xargs|timeout|stdbuf|\{|!|then|do|else|if|while|until)$/;
/** The command word of a segment, after assignments and wrappers (best effort; their own options are skipped as `-x` words). */
function commandAt(words: readonly string[]): number {
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (assignment(w) || w.startsWith('-') || /^\d+$/.test(w) || WRAPPERS.test(base(w))) continue;
    return i;
  }
  return -1;
}
function changeDir(sh: Shell, name: string, args: readonly string[]): void {
  if (name === 'popd') { sh.cwd = sh.dirs.pop() ?? sh.cwd; return; }
  if (name === 'pushd') sh.dirs.push(sh.cwd);
  const k = operand(args, 0), e = k < 0 ? sh.env.HOME || os.homedir() : expand(args[k] as string, sh);
  if (e !== null) sh.cwd = path.resolve(sh.cwd, e);
}
function shellWrites(src: string, sh: Shell, depth: number, budget: Budget): boolean {
  if (depth > MAX_DEPTH) return true; // too deep to read: gate
  const { segs, nested } = lex(src, budget);
  for (const s of segs) {
    if (s.redirs.some((r) => /^(?:>|>>|>\||&>|&>>|<>|>&)$/.test(r.op) && !/^(?:\d+|-)$/.test(r.target) && wordHits(r.target, sh, true))) return true;
    const at = commandAt(s.words), name = at < 0 ? '' : base(s.words[at] as string), args = at < 0 ? [] : s.words.slice(at + 1);
    if (at < 0) { for (const w of s.words) { const a = assignment(w); if (a) { const v = expand(a[1], sh); if (v !== null) sh.vars.set(a[0], v); else sh.vars.delete(a[0]); } } continue; }
    if (name === 'cd' || name === 'pushd' || name === 'popd') { changeDir(sh, name, args); continue; }
    // any command but a known reader: every operand, and the value of every --option=VALUE, may be a destination
    if (!READERS.test(name) && args.some((a) => wordHits(a.startsWith('-') ? (a.includes('=') ? a.slice(a.indexOf('=') + 1) : '') : a, sh))) return true;
    if (name === 'dd' && args.some((a) => a.startsWith('of=') && wordHits(a.slice(3), sh, true))) return true;
    if (innerCommands(s.words).some((c) => shellWrites(c, sh, depth + 1, budget))) return true;
    if (inlineCode(s.words).some((c) => INLINE_PROTECTED.test(c))) return true;
  }
  return nested.some((c) => shellWrites(c, sh, depth + 1, budget));
}

/**
 * True when this tool call writes into plangraph's trust directory or user config directory, or at a file named jira-sites.json or
 * trusted-sites.json: `Write`/`Edit`/`MultiEdit` (file_path), `NotebookEdit` (notebook_path), or a `Bash` command that redirects there (an
 * unknown variable in a redirection counts), or names such a path as an operand of any command but a known reader (cat, ls, grep, ...).
 * Relative paths resolve against `cwd` (the hook input's cwd), following `cd`, `pushd` and `popd`. Too long or too complex: true.
 */
export function touchesProtectedFile(toolName: string, input: Record<string, unknown>, { env = process.env, cwd = process.cwd() }: { env?: Env; cwd?: string } = {}): boolean {
  try {
    if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') return typeof input?.file_path === 'string' && isProtectedPath(input.file_path, env, cwd);
    if (toolName === 'NotebookEdit') return typeof input?.notebook_path === 'string' && isProtectedPath(input.notebook_path, env, cwd);
    if (toolName !== 'Bash' || typeof input?.command !== 'string') return false;
    if (input.command.length > MAX_INPUT) return true;
    return shellWrites(input.command, { env, cwd, vars: new Map(), dirs: [] }, 0, new Budget(MAX_WORK));
  } catch { return true; } // over budget, or not expected: gate
}
