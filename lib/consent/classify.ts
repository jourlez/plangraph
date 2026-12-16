// lib/consent/classify.ts: what the consent hook (src/commands/consent.ts) asks about. A UX layer and a second layer, NOT the security boundary.
// What keeps a repository or an agent from choosing where credentials go is enforced inside plangraph and reads no shell text: a credential only
// for a trusted site (src/jira-tenant.ts tenantCredentials), trust variables ignored inside Claude Code (lib/trustenv.ts), a fixed config
// directory there (lib/fetch/trust.ts configRoot), and the consent token of the gated commands (lib/consent/token.ts).
// classifyWithOrigin is an exact-form matcher: it names a gated action only when the command is exactly ONE plain `plangraph setup trust`,
// `plangraph setup connect`, `plangraph setup harden --apply`, `plangraph setup init --workspace` or `plangraph setup doctor --fix --alias` invocation (the launcher also as a path ending in `/plangraph` or
// `node PATH/entry.js`), read the way a shell splits it (lib/consent/shell.ts): no pipe, `;`, `&&`, `cd`, variable, substitution, here-document,
// env prefix, wrapper or redirection but `2>&1`. Every other text, a script, quoted text that only mentions the command, inline code, an
// assignment of a trust variable, gets [] and the hook has no opinion: the CLI still refuses a gated command without its consent token.
// touchesProtectedFile finds tool calls that write plangraph's trust store, its user config directory (jira-sites.json, consent tokens) or any
// file named jira-sites.json or trusted-sites.json. Neither function throws. Known limits of that reader (best effort, the token makes a hidden
// run fail closed): a trust file written by a command built from pieces, a package.json script, a file changed between the check and the run,
// globs read as literal text, a symlink made by the same command; a word over 4 KiB is checked by its text only; a path or command over its
// caps (4 KiB, 64 components, 16 KiB, the step budget or the deadline) is gated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountHome, canonicalTarget, trustFile } from '../fetch/trust.ts';
import { Budget, INTERPRETERS, SHELLS, base, dashC, innerCommands, inlineCode, lex, operand } from './shell.ts';
import type { Seg } from './shell.ts';
import { connectProblem, connectSubject } from './connect.ts';

type Env = Readonly<Record<string, string | undefined>>;
type ConsentKind = 'trust' | 'approve-alias' | 'connect' | 'harden' | 'workspace' | 'none';
export interface Classification { kind: ConsentKind; target?: string; alias?: string; /** a connect: the query as the command line gives it (`--jql`), bound by the token */ jql?: string; /** a connect: the `--jql-file` path the hook reads (src/commands/consent.ts) to learn the query it binds */ jqlFile?: string }

/** A gated command with where it came from: `cli` when the words of the command name the plangraph program itself (`plangraph`, a path ending in `/plangraph`, `entry.js`), so the CLI refuses it without its consent token; absent for text that only looks like one (an unquoted `echo setup trust x`, inline code). The hook (src/commands/consent.ts) reads this one, to deny what it cannot attach a token to and only ask about the rest. */
export type Origin = Classification & { cli?: true; /** a gated command the CLI would refuse before it spends a token (connectProblem, a second operand, a repeated --alias): its one-line reason, which never echoes a value */ problem?: string };

const MAX_DEPTH = 8;
const MAX_INPUT = 16 * 1024; // characters of one command; longer is gated unread
const MAX_STEPS = 1024 * 1024; // characters read plus path checks for one command, recursion included (deterministic)
const MAX_MS = 800; // wall-clock deadline for one classification, far below the hook's 5 s timeout
const newBudget = (): Budget => new Budget(MAX_STEPS, MAX_MS);
const GATED_WORDS = new Set(['setup', 'trust', 'connect', 'doctor', 'harden']);
const PLANGRAPHISH = /plangraph|entry\.js/i;
/** A word that names the plangraph program itself (`plangraph`, `/x/bin/plangraph`, `plangraph@latest`, `.../entry.js`), not one that merely contains the text (`.plangraph/cache`, a folder `plangraph-site-trust`). */
const RUNS_PLANGRAPH = /(?:^|[/\\])plangraph(?:@[\w.-]+)?$|(?:^|[/\\])entry\.js$/i;
const runsPlangraph = (w: string): boolean => RUNS_PLANGRAPH.test(w);
/** `plangraph explain ...`, `--help` and `-h` print text and run nothing, whatever words follow (2.6 reroutes `COMMAND --help` to explain; earlier versions refuse the option). */
/** True when this simple command runs plangraph with a literal first subcommand other than `setup` (`plangraph record link person "$1" ...`, `plangraph ticket $K`): a variable among its arguments cannot make it
 * `setup trust|connect|doctor`, the only gated commands, because the command word is fixed. A variable as the command itself, or after `setup`, is not covered. */
const literalSubcommand = (words: readonly string[], expand: readonly boolean[]): boolean => {
  const p = words.findIndex(runsPlangraph);
  if (p < 0) return false;
  const j = operand(words, p + 1), w = j < 0 ? undefined : words[j];
  return w !== undefined && expand[j] !== true && !/[$`]/.test(w) && w !== 'setup' && !GATED_WORDS.has(w) && /^[a-z][a-z-]*$/.test(w);
};
const STDIN_OPS = new Set(['<', '<<', '<<-', '<<<', '<&']);
const PROTECTED_NAMES = new Set(['jira-sites.json', 'trusted-sites.json']);
const INLINE_PROTECTED = /trusted-sites|jira-sites|plangraph[/\\](?:trust|consent)\b/;
const READERS = /^(?:test|\[|\[\[|dirname|basename|pwd|cat|ls|head|tail|grep|egrep|fgrep|rg|stat|wc|file|diff|less|more|echo|printf|realpath|readlink|jq)$/; // never write their operands
// Variables that decide which sites are trusted or where credentials go (lib/fetch/allowlist.ts, lib/fetch/trust.ts, src/jira-tenant.ts,
// lib/jira.ts). A command that assigns one grants trust or redirects credentials without `setup trust`, so it is gated like one. HOME only
// when it is given to plangraph itself (HOME_ENV): `HOME=/tmp/x make` stays ungated.
const TRUST_ENV = new Set(['PLANGRAPH_ALLOWED_SITES', 'PLANGRAPH_MANAGED_DIR', 'PLANGRAPH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'CLAUDE_PLUGIN_DATA', 'JIRA_BASE_URL', 'PLANGRAPH_JIRA_DC_HOSTS', 'PLANGRAPH_JIRA_SITES']);
const TRUST_ENV_IN_TEXT = new RegExp(`(?:^|[\\s;&|(])(${[...TRUST_ENV].join('|')})\\+?=`); // an assignment of one anywhere in a shell text (a git or gh alias body)
const TRUST_ENV_READ = new RegExp(`\\$\\{?(?:${[...TRUST_ENV].join('|')})\\b\\}?`, 'g'); // a read of one of them
// Inline code that sets one: `process.env.X = `, `{ X: ... }`, `os.environ['X'] = `, `putenv('X', ...)`, `setdefault('X', ...)`, `setenv('X', ...)`.
// Known limit: a name built from pieces or read from elsewhere is not seen.

/** A word with an unexpanded variable (a `$` outside `$(...)` and backticks, whose bodies are read on their own). */
const assignment = (w: string): [string, string] | null => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w); return m ? [m[1] as string, m[2] as string] : null; };

// `setup connect KIND --host H --alias NAME ...` (src/commands/connect.ts). Options that take a value; each may appear once, as a separate word.
const CONNECT_VALUE = new Set(['--host', '--alias', '--jql', '--jql-file', '--email-env', '--token-env', '--repo', '--space', '--org', '--subscription', '--tenant']);
const CONNECT_FLAG = new Set(['--json', '--verbose']);
/**
 * The subject of `setup connect` read from the words after `connect`: the same connectSubject the command computes from its parsed options,
 * so the token binds what the command will do. Any shape the CLI might read differently gives `{ kind: 'connect' }` (asked, no site named,
 * no token): an `--opt=value` form, an option given twice, a value that starts with `-`, `--`, an unknown option (`--dir`, `--consent`), a
 * second operand, a kind other than jira, github, confluence, ado, azure or entra, a missing or malformed host, alias, repository, space, organization, subscription or tenant, or anything
 * connectProblem refuses (an option the kind does not take, a bad query or credential name), which the command would refuse anyway.
 */
function connectIn(words: readonly string[], from: number): Origin {
  const none: Origin = { kind: 'connect' }, opts = new Map<string, string>();
  let kind: string | undefined;
  for (let i = from; i < words.length; i++) {
    const w = words[i] as string;
    if (CONNECT_FLAG.has(w)) continue;
    if (CONNECT_VALUE.has(w)) { const v = words[i + 1]; if (v === undefined || v.startsWith('-') || opts.has(w)) return none; opts.set(w, v); i++; continue; }
    if (w.startsWith('-') || kind !== undefined) return none;
    kind = w;
  }
  const given = Object.fromEntries([...opts].map(([k, v]) => [k.slice(2), v])) as Record<string, string>;
  const file = given['jql-file'];
  if (file !== undefined && given.jql !== undefined) return none; // both: the command refuses it
  // a query in a file is read by the hook (it knows the folder), which then checks the text; here every other option is checked with a stand-in query
  const { 'jql-file': _file, ...rest } = given;
  const problem = kind === undefined ? null : connectProblem(kind, file !== undefined ? { ...rest, jql: 'x' } : rest, file !== undefined ? { jqlFile: true } : {});
  if (kind === undefined || problem !== null) return problem === null ? none : { ...none, problem }; // the command would refuse it before spending a token
  const s = connectSubject(kind, { host: given.host, alias: given.alias, repo: given.repo, space: given.space, jql: given.jql, org: given.org, subscription: given.subscription, tenant: given.tenant });
  return s === null ? none : { kind: 'connect', ...s, ...(file !== undefined ? { jqlFile: file } : {}) };
}

function gatedIn(words: readonly string[], budget: Budget): Origin[] {
  const out: Origin[] = [], cli = words.some(runsPlangraph);
  words.forEach((w, i) => {
    if (w !== 'setup') return;
    budget.spend(words.length - i); // each `setup` may scan the rest of the segment
    const j = operand(words, i + 1), sub = j < 0 ? undefined : words[j];
    if (sub === 'connect') { out.push({ ...connectIn(words, j + 1), ...(cli ? { cli } : {}) }); return; }
    if (sub === 'trust') { // a second operand: the command refuses it (one SYS:TARGET) before it spends a token, so no token is attached (the hook says why)
      const k = operand(words, j + 1), extra = k >= 0 && operand(words, k + 1) >= 0 && !words.some((x) => x.startsWith('--consent'));
      out.push({ kind: sub, ...(k < 0 ? {} : { target: words[k] as string }), ...(extra ? { problem: 'trust takes one SYS:TARGET, not several' } : {}), ...(cli ? { cli } : {}) }); return;
    }
    if (sub === 'harden') { // exactly `setup harden --apply` is the gated form (the target 'settings' is what the token binds); the print form writes nothing, and any other words give no target, so no token is attached
      const rest = words.slice(j + 1);
      if (!rest.includes('--apply')) return;
      out.push({ kind: 'harden', ...(rest.length === 1 ? { target: 'settings' } : {}), ...(cli ? { cli } : {}) }); return;
    }
    if (sub === 'init') { // `setup init --workspace` runs git init: gated; only `--workspace` and `--agents` (no value) can carry a token, any other word is gated without a target
      const rest = words.slice(j + 1);
      if (!rest.includes('--workspace')) return;
      out.push({ kind: 'workspace', ...(rest.every((x) => x === '--workspace' || x === '--agents') && new Set(rest).size === rest.length ? { target: 'init' } : {}), ...(cli ? { cli } : {}) }); return;
    }
    if (sub !== 'doctor') return;
    const rest = words.slice(j + 1), at = rest.findIndex((x) => x === '--alias' || x.startsWith('--alias='));
    if (!rest.includes('--fix') || at < 0) return;
    const a = (rest[at] as string).startsWith('--alias=') ? (rest[at] as string).slice(8) : rest[at + 1];
    const twice = rest.filter((x) => x === '--alias' || x.startsWith('--alias=')).length > 1; // the command reads the LAST one, this reads the first: the token would bind another alias
    out.push({ kind: 'approve-alias', ...(a === undefined ? {} : { alias: a }), ...(twice ? { problem: '--alias is given more than once; give it once' } : {}), ...(cli ? { cli } : {}) });
  });
  return out;
}
/** True when this simple command may run plangraph in a way the words do not show (see the header). */
function unsure(s: Seg): boolean {
  const fedStdin = s.piped || s.redirs.some((r) => STDIN_OPS.has(r.op));
  const first = s.words.find((w) => !assignment(w));
  if ((first === 'source' || first === '.') && (fedStdin || s.words.some((w) => /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(w)))) return true;
  const ws = s.words, named = ws.some((w, i) => { const t = w.replace(TRUST_ENV_READ, ''); return runsPlangraph(t) || GATED_WORDS.has(w) || (PLANGRAPHISH.test(t) && (s.expand[i] === true || /\$\(|`/.test(w))); }); // a word that holds the text and is built by an expansion (`plangraph${IFS}setup`, `$(..)/plangraph`) may run it // `echo $PLANGRAPH_ALLOWED_SITES` reads a variable, it runs nothing
  if (named && !literalSubcommand(ws, s.expand) && ws.some((w, i) => s.expand[i] === true || (/\$\(|`/.test(w) && w.includes('<<')))) return true; // a here-document in a `$(...)` next to plangraph: its output may be the gated word
  if (ws.some((w, i) => { const a = assignment(w); return a !== null && (runsPlangraph(a[1]) || GATED_WORDS.has(a[1].trim()) || (PLANGRAPHISH.test(a[1]) && (s.expand[i] === true || /\$\(|`/.test(w)))); })) return true;
  if (ws.some((w) => base(w) === 'xargs') && named) return true;
  if (shellAlias(ws)) return true;
  if (!fedStdin) return false;
  const i = ws.findIndex((w) => SHELLS.test(base(w)));
  return i >= 0 && dashC(ws, i + 1) === undefined;
}

/** The variable name a word assigns (`X=v`, `X+=v`, `X[i]=v`), else null. */
const assigned = (w: string): string | null => /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/.exec(w)?.[1] ?? null;
/** A here-document fed to an interpreter (`python3 - <<EOF`, `node <<EOF`): its body is code in another language. */
const heredocCode = (s: Seg): boolean => s.redirs.some((r) => r.op === '<<' || r.op === '<<-') && INTERPRETERS.test(base(s.words[commandAt(s.words)] ?? ''));
/** The shell text of a `git` or `gh` alias this command defines (`git -c alias.x="!..."`, `git config alias.x "!..."`, `gh alias set f "!..."`, `gh alias set --shell f "..."`), without the `!`; null when it defines none that runs a shell. */
function aliasShellText(words: readonly string[]): string | null {
  const at = commandAt(words), name = at < 0 ? '' : base(words[at] as string), out: string[] = [];
  if (name === 'git') {
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i] as string, m = /^alias\.[^=\s]+=([\s\S]*)$/.exec(w), v = m ? m[1] as string : /^alias\.\S+$/.test(w) ? words[i + 1] ?? '' : '';
      if (/^\s*!/.test(v)) out.push(v.replace(/^\s*!/, ''));
    }
  } else if (name === 'gh' && words[at + 1] === 'alias' && words[at + 2] === 'set') {
    const rest = words.slice(at + 3), shell = rest.some((w) => w === '--shell' || w === '-s'), ops = rest.filter((w) => !w.startsWith('-')), v = ops[1] ?? '';
    if (shell || /^\s*!/.test(v)) out.push(v.replace(/^\s*!/, ''));
  }
  return out.length ? out.join('\n') : null;
}
/** A `git` or `gh` alias whose shell text names a shell, an interpreter, plangraph, a trust variable or the trust store: it may run anything, so it gates. */
function shellAlias(words: readonly string[]): boolean {
  const t = aliasShellText(words);
  return t !== null && (t.split(/[\s;&|()'"]+/).some((x) => SHELLS.test(base(x)) || INTERPRETERS.test(base(x))) || PLANGRAPHISH.test(t) || TRUST_ENV_IN_TEXT.test(t) || INLINE_PROTECTED.test(t) || /\.config/.test(t));
}

// ---- the canonical message shapes ----
// A here-document body is otherwise read as command lines (fail closed): the shell reader does not decide where a body ends. Only these whole
// commands, the shapes Claude Code itself writes for commit messages and pull request bodies, have their body set aside as plain text:
//   [git add ARGS && ]git commit [FLAGS] -m|--message "$(cat <<'D'⏎BODY⏎D⏎)"[ && git status]
//   gh pr create|comment|review|edit / gh issue create|comment / gh release create [WORDS] --body "$(cat <<'D'⏎BODY⏎D⏎)"
//   git commit|tag [WORDS] -F - <<'D'⏎BODY⏎D        gh pr create [WORDS] --body-file - <<'D'⏎BODY⏎D
// D is single-quoted [A-Za-z0-9_]+ (the body is literal: no expansion runs); BODY has no line equal to D or starting with `D)`, no
// backslash-newline, balanced parentheses (bash 3.2 matches the `)` of `$(` without reading the body); no carriage return anywhere; the words
// before are plain (no `$`, backtick, `(`, `;`, `&`, `|`, `<`, `>`, backslash), and nothing follows but the optional ` && git status`.
const PLAIN = String.raw`(?:[A-Za-z0-9._/@:=+,%^~-]+|"[^"$\x60\\()]*"|'[^'()]*')`;
const WORDS = `(?: ${PLAIN})*`;
const CANONICAL: RegExp[] = [
  new RegExp(String.raw`^((?:git add${WORDS} && )?git commit${WORDS} (?:-m|--message) )"\$\(cat <<'([A-Za-z0-9_]+)'\n([\s\S]*)\n\2\n\)"((?: && git status)?)\n?$`),
  new RegExp(String.raw`^(gh (?:pr (?:create|comment|review|edit)|issue (?:create|comment)|release create)${WORDS} --body )"\$\(cat <<'([A-Za-z0-9_]+)'\n([\s\S]*)\n\2\n\)"()\n?$`),
  new RegExp(String.raw`^((?:git (?:commit|tag)${WORDS} -F -|gh pr create${WORDS} --body-file -)) <<'([A-Za-z0-9_]+)'\n([\s\S]*)\n\2()\n?$`),
];
/** True when a body is plain text for the shapes above: no line ends it early, no line continuation, parentheses balanced. */
function plainBody(body: string, d: string): boolean {
  if (body.includes('\\\n')) return false;
  let depth = 0;
  for (const c of body) { if (c === '(') depth++; else if (c === ')' && --depth < 0) return false; }
  return depth === 0 && body.split('\n').every((l) => l !== d && !l.startsWith(`${d})`));
}
/** `command` with the message of a canonical shape replaced by a plain word (`git commit -m "message"`), or `command` itself when it is not exactly one of them. */
export function withoutMessage(command: string): string {
  if (typeof command !== 'string' || command.includes('\r') || command.includes('\\\n') || !command.includes("<<'")) return command; // no CR, no line continuation anywhere
  for (const re of CANONICAL) {
    const m = re.exec(command);
    if (!m) continue;
    const [, head, d, body, tail] = m as unknown as [string, string, string, string, string];
    if (!plainBody(body, d)) return command;
    return head.endsWith(' -') ? `${head}${tail}` : `${head}"message"${tail}`;
  }
  return command;
}

/**
 * The gated command `command` is, only when it is exactly one plain invocation: `plangraph setup trust|connect|doctor --fix --alias ...` (or the
 * launcher as a path ending in `/plangraph` or `node PATH/entry.js`), as one simple command with nothing before, after or around it (no pipe, `;`,
 * `&&`, `cd`, variable, glob, escape, here-document, redirection but `2>&1`, wrapper or substitution). Every other text gives `[]`: the hook then has
 * no opinion, and the CLI still refuses a gated command without its consent token. Never throws.
 */
export function classifyWithOrigin(command: string): Origin[] {
  try {
    if (typeof command !== 'string' || command.length > MAX_INPUT) return [];
    const budget = newBudget(), { segs, nested } = lex(command, budget), seg = segs[0];
    if (segs.length !== 1 || !seg || nested.length || seg.subs.length || seg.piped || seg.expand.some(Boolean)) return [];
    if (!seg.redirs.every((r) => r.op === '>&' && /^\d$/.test(r.target))) return [];
    const w = seg.words, s = LAUNCHER(w);
    if (s < 0 || w[s] !== 'setup' || w.some((x) => x === '--help' || x === '-h')) return []; // help prints text and runs nothing
    const found = gatedIn(w, budget);
    if (found.length !== 1) return [];
    const c = found[0] as Origin, t = c.target === undefined ? undefined : canonicalTarget(c.target) ?? c.target;
    return [{ kind: c.kind, ...(t === undefined ? {} : { target: t }), ...(c.alias === undefined ? {} : { alias: c.alias }), ...(c.jql === undefined ? {} : { jql: c.jql }), ...(c.jqlFile === undefined ? {} : { jqlFile: c.jqlFile }), ...(c.problem === undefined ? {} : { problem: c.problem }), ...(c.cli ? { cli: true as const } : {}) }];
  } catch { return []; }
}

/**
 * A gated command the exact-form matcher did not accept, spelled with something around it: a segment of `command` whose lexed words (never text inside one quoted word)
 * hold the plangraph launcher, then `setup`, then (after options) `trust`, `connect`, or `doctor` with --fix and --alias, and no --help. Convenience layer only: the hook denies it
 * with the plain form (the real refusal is the CLI's). Commands that only print or search text (echo, grep, git ...) are not it. Null when none; never throws.
 */
export function wrappedGate(command: string): Classification | null {
  try {
    if (typeof command !== 'string' || command.length > MAX_INPUT || !PLANGRAPHISH.test(command)) return null;
    const hd = /<<-?[ \t]*['"\\]?\w[^\n]*/.exec(command); // a here-document body is text, not commands: read up to the end of the line that opens it
    const { segs } = lex(hd ? command.slice(0, hd.index + hd[0].length) : command, newBudget());
    for (const seg of segs) {
      const w = seg.words, at = commandAt(w);
      if (at >= 0 && (READERS.test(base(w[at] as string)) || /^(?:git|gh)$/.test(base(w[at] as string)))) continue;
      const p = w.findIndex(runsPlangraph);
      if (p < 0 || w.some((x) => x === '--help' || x === '-h')) continue;
      const sw = w.findIndex((x, i) => i > p && x === 'setup' && w.slice(p + 1, i).every((y, k, a) => y.startsWith('-') || a[k - 1] === '--dir'));
      if (sw < 0) continue;
      const j = w.findIndex((x, i) => i > sw && !x.startsWith('-'));
      const verb = j < 0 ? undefined : w[j];
      if (verb === 'trust') { const t = w.slice(j + 1).find((x) => !x.startsWith('-')); return { kind: 'trust', ...(t && !/[$`\\]/.test(t) ? { target: canonicalTarget(t) ?? t } : {}) }; }
      if (verb === 'connect') return { kind: 'connect' };
      if (verb === 'harden' && w.includes('--apply')) return { kind: 'harden', target: 'settings' };
      if (verb === 'init' && w.includes('--workspace')) return { kind: 'workspace', target: 'init' };
      if (verb === 'doctor' && w.includes('--fix') && w.some((x) => x === '--alias' || x.startsWith('--alias='))) {
        const a = w.indexOf('--alias'), eq = w.find((x) => x.startsWith('--alias='));
        const alias = a >= 0 ? w[a + 1] : eq?.slice(8);
        return { kind: 'approve-alias', ...(alias ? { alias } : {}) };
      }
    }
    return null;
  } catch { return null; }
}

// ---- the consent token slot ----
const PLAIN_SHAPE_BAD = /[$`\\*?[\]{}~!\n\r]/; // expansions, globs, escapes, history, line breaks: the words the CLI gets might differ from the text
const DQ_LITERAL = /[[\]*?{}~]/g; // literal inside double quotes; `$`, backtick, `\` and `!` still act there
/**
 * `command` with the characters that are literal where they stand removed, for the PLAIN_SHAPE_BAD check: everything inside single quotes, and
 * `[ ] * ? { } ~` inside double quotes (beta's JQL `cf[10099]`). Unquoted text, and a quote left open, stay as written, so the check still
 * sees them. The re-read of the rewritten command (withConsentToken) is the second guard.
 */
function withoutLiterals(command: string): string {
  let out = '', i = 0;
  while (i < command.length) {
    const q = command[i] as string;
    if (q !== "'" && q !== '"') { out += q; i++; continue; }
    const end = command.indexOf(q, i + 1);
    if (end < 0) { out += command.slice(i); break; } // unterminated: judged as written (the lexer refuses it as well)
    out += q + (q === "'" ? '' : command.slice(i + 1, end).replace(DQ_LITERAL, '')) + q;
    i = end + 1;
  }
  return out;
}
const LAUNCHER = (w: readonly string[]): number => (base(w[0] ?? '') === 'plangraph' ? 1 : /^(?:node|nodejs)$/.test(base(w[0] ?? '')) && base(w[1] ?? '') === 'entry.js' ? 2 : -1);
const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
/**
 * `command` with ` --consent TOKEN` appended, or null when the command is not a simple invocation of exactly the gated command `c` whose
 * arguments the CLI will get as written. Recognised shapes (one simple command, nothing else): `plangraph setup trust T`, `plangraph setup
 * connect KIND --host H --alias NAME ...` (each option once, as separate words, see connectIn), `plangraph setup doctor --fix --alias NAME` (any order of the doctor options), the launcher also as a path ending in
 * `/plangraph` or `node PATH/entry.js`; quoted words and a trailing `2>&1` are fine. Not recognised (null; the hook then DENIES a command that names the
 * plangraph program, with the form that works, because no dialog could make it run: src/commands/consent.ts): a chain, pipe or list (`;` `&&` `||` `|` `&`), a subshell, `$(...)`,
 * backticks, variables, globs, `~`, braces, backslashes, line breaks, comments, an environment prefix, wrappers (`env`, `sudo`, `npx`,
 * `bash -c`, `eval`), any other redirection, a global option before `setup`, and a command that already carries `--consent`. The result is
 * re-read: it must split into the same words plus `--consent TOKEN`, or null.
 */
export function withConsentToken(command: string, c: Classification, token: string): string | null {
  try {
    if (typeof command !== 'string' || command.length > MAX_INPUT || PLAIN_SHAPE_BAD.test(withoutLiterals(command)) || !/^[0-9a-f]{32}$/.test(token)) return null;
    const budget = newBudget(), { segs, nested } = lex(command, budget), seg = segs[0];
    if (segs.length !== 1 || !seg || nested.length || seg.subs.length || seg.piped || unsure(seg)) return null;
    if (!seg.redirs.every((r) => r.op === '>&' && /^\d$/.test(r.target))) return null;
    const w = seg.words, s = LAUNCHER(w);
    if (s < 0 || w[s] !== 'setup' || w.some((x) => x.startsWith('--consent'))) return null;
    if (innerCommands(w, budget).length) return null;
    const found = gatedIn(w, budget);
    if (found.length !== 1) return null;
    const f = found[0] as Classification, t = f.target === undefined ? undefined : canonicalTarget(f.target) ?? f.target;
    if (f.kind !== c.kind || t !== c.target || f.alias !== c.alias || (c.jqlFile === undefined ? f.jql !== c.jql : f.jqlFile !== c.jqlFile)) return null;
    const out = `${command.trimEnd()} --consent ${token}`, again = lex(out, budget);
    const seg2 = again.segs[0];
    if (again.segs.length !== 1 || !seg2 || again.nested.length || !sameWords(seg2.words, [...w, '--consent', token])) return null;
    if (seg2.redirs.length !== seg.redirs.length || seg2.redirs.some((r, i) => r.op !== seg.redirs[i]?.op || r.target !== seg.redirs[i]?.target)) return null;
    return out;
  } catch { return null; }
}

// ---- protected files ----

/** The directories whose contents decide where credentials go: the trust directory and every place the user config directory can be. */
function protectedRoots(env: Env): string[] {
  // the account home is the one lib/fetch/trust.ts configRoot anchors the fixed directory to (the operating system's, not $HOME)
  const home = env.HOME || os.homedir(), roots = [path.dirname(trustFile(env)), path.join(home, '.config', 'plangraph'), path.join(accountHome(env) ?? home, '.config', 'plangraph')];
  if (env.PLANGRAPH_CONFIG_DIR) roots.push(path.resolve(env.PLANGRAPH_CONFIG_DIR));
  if (env.XDG_CONFIG_HOME) roots.push(path.join(path.resolve(env.XDG_CONFIG_HOME), 'plangraph'));
  if (env.CLAUDE_PLUGIN_DATA && path.isAbsolute(env.CLAUDE_PLUGIN_DATA)) roots.push(path.join(env.CLAUDE_PLUGIN_DATA, 'trust'));
  return [...new Set(roots.flatMap((r) => [r, real(r)]))].map((r) => r.toLowerCase());
}
const MAX_PATH = 4096; // a longer path is never resolved through symlinks (no file a tool can open is that long)
const MAX_COMPONENTS = 64; // a deeper Write/Edit path or redirection target is gated unread
const MAX_VAR = 32 * 1024; // a variable that grows past this is read as unknown (twice the longest command)
const tooLong = (): never => { throw new Error('consent: path too long to check'); };
const parts = (abs: string): string[] => abs.slice(path.parse(abs).root.length).split(path.sep).filter(Boolean);
const overCaps = (abs: string): boolean => abs.length > MAX_PATH || parts(abs).length > MAX_COMPONENTS;
/**
 * `p` (at most MAX_PATH long) with its deepest existing ancestor resolved through symlinks (the rest appended), so a link cannot hide the target,
 * however deep the path. The deepest existing prefix is found by bisection (a prefix exists only when every shorter one does): at most 13 native
 * realpath calls (one system call each) for any path, each charged by its depth.
 */
function real(p: string, budget?: Budget): string {
  const abs = path.resolve(p), root = path.parse(abs).root, ps = parts(abs);
  if (abs.length > MAX_PATH) tooLong();
  const at = (k: number): string | null => { budget?.spend(16 + k); try { return fs.realpathSync.native(root + ps.slice(0, k).join(path.sep)); } catch { return null; } };
  const whole = at(ps.length);
  if (whole !== null) return whole;
  let lo = 0, hi = ps.length - 1, best: string | null = null; // the deepest prefix that resolves is in [lo, hi]; `best` resolves prefix lo
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2), r = at(mid); if (r === null) hi = mid - 1; else { lo = mid; best = r; } }
  best ??= at(lo);
  return best === null ? abs : path.join(best, ...ps.slice(lo));
}
const tilde = (p: string, env: Env): string => (p === '~' || p.startsWith('~/') ? path.join(env.HOME || os.homedir(), p.slice(1)) : p);
/**
 * True when `p` is a protected file name, or is inside a protected directory as written or once symlinks are resolved. `strict` (a Write/Edit
 * path, a redirection target): a path over 4 KiB or 64 components gates by throwing. Otherwise (an operand, which may be any long argument: a
 * commit message, inline code, a URL): a path of any depth up to 4 KiB is resolved, a longer one is checked by its text only.
 */
function isProtectedPath(p: string, env: Env, cwd: string, roots: readonly string[], budget: Budget, strict: boolean): boolean {
  if (strict && p.length > MAX_PATH) tooLong();
  const abs = path.resolve(cwd, tilde(p, env));
  if (PROTECTED_NAMES.has(path.basename(abs).toLowerCase())) return true;
  if (strict && overCaps(abs)) tooLong();
  return (abs.length > MAX_PATH ? [abs] : [abs, real(abs, budget)]).some((x) => { const l = x.toLowerCase(); return /[/\\]plangraph[/\\](?:trust|consent)(?:[/\\]|$)/.test(l) || roots.some((r) => l === r || l.startsWith(r + path.sep)); });
}
/** A relative path read under an unknown cwd: does it look like plangraph's files (a protected name, a trust, plangraph or consent component, or .config)? */
const looksProtected = (p: string): boolean => PROTECTED_NAMES.has(path.basename(p).toLowerCase()) || p.split(/[/\\]/).some((c) => /^(?:trust|plangraph|consent)$/i.test(c)) || p.includes('.config');

/** The visible text of a `cd` target (or of a variable's value) that cannot be resolved: does it point at plangraph's files? */
const SUSPECT = /plangraph|\.config|trust|consent/i;
/**
 * The state of the shell being read: env, cwd (null once a `cd` went somewhere unknown), `suspect` (the cwd is unknown and the text of the `cd`
 * that made it so looks protected), `was` (the cwd before the last `cd` was suspect: `$OLDPWD`), variables set so far (null: unknown), `shady` (unknown variables whose text looks protected), the pushd
 * stack, caches.
 */
interface Shell { env: Env; cwd: string | null; suspect: boolean; was: boolean; vars: Map<string, string | null>; shady: Set<string>; dirs: Array<[string | null, boolean]>; roots: string[]; seen: Map<string, boolean>; budget: Budget }
/**
 * A shell word as a path: `~`, the variables set earlier in the command, `$HOME`, `$PLANGRAPH_CONFIG_DIR`, `$XDG_CONFIG_HOME`,
 * `$CLAUDE_PLUGIN_DATA` and `$PWD` expanded; null (unknown) when another variable (or a `$(...)`) remains, or when the result passes MAX_VAR.
 */
function expand(w: string, sh: Shell): string | null {
  const { env } = sh, known: Record<string, string | null | undefined> = { HOME: env.HOME || os.homedir(), PLANGRAPH_CONFIG_DIR: env.PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA, PWD: sh.cwd };
  let unknown = false, size = w.length;
  sh.budget.spend(1 + w.length);
  const out = w.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k: string) => {
    const v = sh.vars.has(k) ? sh.vars.get(k) : known[k];
    if (v === null) unknown = true;
    size += (v ?? m).length;
    if (unknown || size > MAX_VAR) { unknown = true; return ''; } // checked before the string is built: `A=$A$A$A$A` cannot grow past the cap
    sh.budget.spend(1 + (v ?? m).length);
    return v ?? m;
  });
  return unknown || out.includes('$') || out.includes('`') ? null : tilde(out, env);
}
/**
 * True when the word names a protected path. `redirect`: the word is a redirection target (strict), not an operand. The check is cached on the
 * EXPANDED path, the cwd and the strictness (variables can change between two uses of one word). An unknown variable (one never set, one set
 * from a `$(...)`, one grown past MAX_VAR) is a hit as a redirection target and is judged by the visible text as an operand. A relative path
 * under an unknown cwd is a hit when the cwd is suspect, or when the path itself looks like plangraph's files. A path over the caps is a hit as
 * a redirection target; as an operand only its text is checked (see isProtectedPath).
 */
function wordHits(w: string, sh: Shell, redirect = false): boolean {
  if (w === '') return false;
  const e = expand(w, sh);
  if (e === null) return redirect || /plangraph|trusted-sites|jira-sites/i.test(w);
  if (e === '') return false;
  if (sh.cwd === null && !path.isAbsolute(e)) return sh.suspect || looksProtected(e);
  const key = `${redirect ? 1 : 0}${sh.cwd}\0${e}`, hit = sh.seen.get(key);
  if (hit !== undefined) return hit;
  sh.budget.spend(64 + e.length);
  const r = isProtectedPath(e, sh.env, sh.cwd ?? '/', sh.roots, sh.budget, redirect);
  sh.seen.set(key, r);
  return r;
}
const DECLARERS = /^(?:export|declare|local|readonly|typeset)$/;
/**
 * Commands that run the rest of their words as a command (`sudo -u me CMD`, `timeout 30 CMD`, `script -q /dev/null CMD`), with what their own
 * options and operands look like, so the command word after them is found. `short`: short options whose next word is their value (a cluster
 * takes a value when its last letter does: `sudo -Eu me`); `long`: long options that take the next word (`--opt=value` carries its own); `dash`:
 * single-dash long options that take the next word (`arch -arch NAME`, `arch -e X=v`); `operand`: a leading operand before the command (the
 * duration of `timeout`, the file of `script`, the lock of `flock`); `chdir`: the options that set the working directory of the command
 * (`env -C DIR`, `sudo -D DIR`, `--chdir DIR`, `--chdir=DIR`), which the protected-file reader follows like a `cd`.
 */
interface Wrapper { short?: string; long?: RegExp; dash?: RegExp; operand?: RegExp; chdir?: string }
const WRAPPER_TABLE: Record<string, Wrapper> = {
  env: { short: 'uCPS', long: /^--(?:unset|chdir|split-string)$/, chdir: 'C' },
  sudo: { short: 'ugCDhprtUT', long: /^--(?:user|group|chdir|host|prompt|role|type|other-user|close-from|command-timeout)$/, chdir: 'D' },
  doas: { short: 'uC' },
  exec: { short: 'a' },
  builtin: {},
  command: {},
  nohup: {},
  nice: { short: 'n', long: /^--adjustment$/ },
  ionice: { short: 'cnpPt', long: /^--(?:class|classdata|pid|pgid|uid)$/ },
  timeout: { short: 'sk', long: /^--(?:signal|kill-after)$/, operand: /^\d/ },
  gtimeout: { short: 'sk', long: /^--(?:signal|kill-after)$/, operand: /^\d/ },
  stdbuf: { short: 'ioe', long: /^--(?:input|output|error)$/ },
  xargs: { short: 'aEeIiLlnPsd', long: /^--(?:arg-file|eof|replace|max-lines|max-args|max-procs|max-chars|delimiter|process-slot-var)$/ },
  time: { short: 'fo', long: /^--(?:format|output)$/ },
  setsid: {},
  caffeinate: { short: 'tw' },
  arch: { dash: /^-(?:arch|e|d)$/ },
  script: { short: 'cFtTIOEm', long: /^--(?:command|log-io|log-in|log-out|log-timing|echo|logging-format)$/, operand: /^(?!-)/ },
  flock: { short: 'wEc', long: /^--(?:wait|timeout|conflict-exit-code|command)$/, operand: /^(?!-)/ },
  chronic: {},
  unbuffer: {},
  watch: { short: 'n', long: /^--(?:interval)$/ },
};
const CONTROL = /^(?:\{|!|then|do|else|if|while|until)$/;
const isWrapper = (b: string): boolean => Object.hasOwn(WRAPPER_TABLE, b) || CONTROL.test(b);
/**
 * The command word of a segment, after assignments (`X=v`, `X+=v`) and wrappers (WRAPPER_TABLE) with their options, option values and leading
 * operand (best effort), and the working directory a wrapper option gives that command, if any. One rule for the protected-file reader and
 * for the trust-variable check (envSetIn).
 */
function scanCommand(words: readonly string[]): { at: number; chdir?: string } {
  let w0: Wrapper | undefined, owes = false, chdir: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string, b = base(w);
    if (assigned(w) !== null || /^\d+$/.test(w)) continue;
    if (w.startsWith('-') && w0) {
      const c = w0.chdir;
      if (c && (w === '--chdir' || (/^-[A-Za-z]+$/.test(w) && w.endsWith(c)))) chdir = words[i + 1]; // `-C DIR`, and a cluster that ends with it (`env -iC DIR`, `sudo -bD DIR`): the other letters are flags
      else if (c && w.startsWith('--chdir=')) chdir = w.slice(8);
      else if (c && w.startsWith(`-${c}`) && w.length > 2) chdir = w.slice(2);
      const takes = !w.includes('=') && (w0.dash?.test(w) || (w.startsWith('--') ? w0.long?.test(w) : /^-[A-Za-z]+$/.test(w) && (w0.short ?? '').includes(w.slice(-1))));
      if (takes) i++; // skip its value
      continue;
    }
    if (w.startsWith('-')) continue;
    if (owes && w0?.operand?.test(w)) { owes = false; continue; }
    if (isWrapper(b)) { w0 = WRAPPER_TABLE[b] ?? w0; owes = Boolean(WRAPPER_TABLE[b]?.operand); continue; }
    return chdir === undefined ? { at: i } : { at: i, chdir };
  }
  return { at: -1 };
}
const commandAt = (words: readonly string[]): number => scanCommand(words).at;
/** True when the text of an unresolved word points at plangraph's files: its own text, the text an unknown variable in it was set from, or `$PWD` / `$OLDPWD` of a suspect cwd. */
const suspectText = (w: string, sh: Shell): boolean => SUSPECT.test(w) || [...w.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => (m[1] === 'PWD' ? sh.suspect : m[1] === 'OLDPWD' ? sh.was : sh.shady.has(m[1] as string)));
/**
 * Follow `cd`, `pushd`, `popd`. A target that cannot be resolved (a `$(...)`, an unknown variable, a relative path under an unknown cwd) makes
 * the cwd unknown (null). Then: when the target's visible text looks protected (SUSPECT), the cwd is suspect and every later command but a
 * known reader, and every relative redirection, gates until a `cd` to a known place; otherwise (`cd "$(git rev-parse --show-toplevel)"`,
 * `cd $DIR`) only later relative paths that themselves look like plangraph's files gate.
 */
function changeDir(sh: Shell, name: string, args: readonly string[]): void {
  const before = sh.suspect;
  if (name === 'popd') { const d = sh.dirs.pop(); if (d) { [sh.cwd, sh.suspect] = d; sh.was = before; } return; }
  if (name === 'pushd') sh.dirs.push([sh.cwd, sh.suspect]);
  const k = operand(args, 0), e = k < 0 ? sh.env.HOME || os.homedir() : expand(args[k] as string, sh);
  const to = e === null || sh.cwd === null && !path.isAbsolute(e) ? null : path.resolve(sh.cwd ?? '/', e);
  sh.suspect = to === null && (sh.suspect || suspectText(args[k] as string, sh)); // judged before the move: `$PWD` and `$OLDPWD` are the old ones
  sh.cwd = to; sh.was = before;
}
/** Set a variable from the text after `=`; an unknown value whose text looks protected is remembered (`D=$(echo ~/.config/plangraph); cd $D`). */
function setValue(sh: Shell, name: string, text: string): void {
  const v = expand(text, sh);
  if (v === null && suspectText(text, sh)) sh.shady.add(name); else sh.shady.delete(name);
  sh.vars.set(name, v);
}
const setVar = (sh: Shell, w: string): void => { const a = assignment(w); if (a) setValue(sh, a[0], a[1]); };
/** The value an option word carries: after `=` (`--target-directory=D`), or attached to a short option (`-oFILE`, `-C/dir`). */
const optionValue = (a: string): string => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : /^-[A-Za-z]./.test(a) ? a.slice(2) : '');
function shellWrites(src: string, sh: Shell, depth: number): boolean {
  if (depth > MAX_DEPTH) return true; // too deep to read: gate
  const { segs } = lex(src, sh.budget);
  for (const s of segs) {
    sh.budget.spend(s.words.length);
    const scan = scanCommand(s.words), at = scan.at, name = at < 0 ? '' : base(s.words[at] as string), args = at < 0 ? [] : s.words.slice(at + 1);
    // `$(...)` and backtick bodies run before the command they are written in (so before its `cd`), in a subshell: its `cd` and its variables
    // do not last. In a segment of assignments only, a shell assigns left to right, so each body is read after the assignments before its word.
    const subsWrite = (from: number, to: number): boolean => {
      const todo = s.subs.filter((x) => x.at >= from && x.at < to);
      if (!todo.length) return false;
      sh.budget.spend(sh.vars.size + sh.shady.size + sh.dirs.length);
      const here: [Shell['cwd'], boolean, boolean, Shell['dirs'], Shell['vars'], Shell['shady']] = [sh.cwd, sh.suspect, sh.was, [...sh.dirs], new Map(sh.vars), new Set(sh.shady)];
      const hit = todo.some((x) => shellWrites(x.code, sh, depth + 1));
      [sh.cwd, sh.suspect, sh.was, sh.dirs, sh.vars, sh.shady] = here;
      return hit;
    };
    if (at < 0) {
      for (let i = 0; i < s.words.length; i++) { if (subsWrite(i, i + 1)) return true; setVar(sh, s.words[i] as string); }
      if (subsWrite(s.words.length, Infinity)) return true;
    } else if (subsWrite(0, Infinity)) return true;
    if (s.redirs.some((r) => /^(?:>|>>|>\||&>|&>>|<>|>&)$/.test(r.op) && !/^(?:\d+|-)$/.test(r.target) && wordHits(r.target, sh, true))) return true;
    if (at < 0) continue;
    if (DECLARERS.test(name)) { for (const w of args) setVar(sh, w); continue; }
    if (name === 'printf') { const v = args.indexOf('-v'); if (v >= 0 && args[v + 1]) setValue(sh, args[v + 1] as string, args.slice(v + 3).join('')); continue; }
    if (name === 'cd' || name === 'pushd' || name === 'popd') { changeDir(sh, name, args); continue; }
    // `env -C DIR CMD`, `sudo -D DIR CMD`: the command runs in DIR (followed like a cd, for this command only); the redirections above did not
    const here = scan.chdir === undefined ? null : [sh.cwd, sh.suspect, sh.was] as const;
    if (scan.chdir !== undefined) changeDir(sh, 'cd', [scan.chdir]);
    try {
      // any command but a known reader: it may write into a suspect cwd (`tar -xf`, `cp -r /tmp/e/. .`); every operand, and the value of every option, may be a destination
      if (/\bxargs\b/.test(src) && wordHits(s.words[at] as string, sh)) return true; // a line fed to xargs may be an operand of its command (`xargs -I{} cp x {} <<EOF`)
      if (!READERS.test(name) && (sh.suspect || args.some((a) => (a.startsWith('-') ? wordHits(optionValue(a), sh) : wordHits(a, sh) || (a.includes('=') && wordHits(a.slice(a.indexOf('=') + 1), sh)))))) return true; // `of=FILE` too
      if (innerCommands(s.words, sh.budget).some((c) => shellWrites(c, sh, depth + 1))) return true;
      if (inlineCode(s.words).some((c) => INLINE_PROTECTED.test(c))) return true;
      if (heredocCode(s) && INLINE_PROTECTED.test(src)) return true;
    } finally { if (here) [sh.cwd, sh.suspect, sh.was] = here; }
  }
  return false;
}

/**
 * True when this tool call writes into plangraph's trust directory or user config directory, or at a file named jira-sites.json or
 * trusted-sites.json: `Write`/`Edit`/`MultiEdit` (file_path), `NotebookEdit` (notebook_path), or a `Bash` command that redirects there (an
 * unknown variable in a redirection counts), or names such a path as an operand or option value of any command but a known reader (cat, ls,
 * grep, ...). Relative paths resolve against `cwd` (the hook input's cwd), following `cd`, `pushd` and `popd`. After a `cd` to somewhere
 * unknown: when the text of that `cd` mentions plangraph, .config, trust or consent, every later command but a known reader and every relative
 * redirection counts; otherwise a relative redirection or operand counts only when it looks like plangraph's files (a protected name, a trust,
 * plangraph or consent component, .config). Variables set by assignments, export/declare/local/readonly and `printf -v` are followed; one that
 * grows past 32 KiB is unknown. A Write/Edit path or a redirection target over 4 KiB or 64 components: true. An operand over 4 KiB (a commit
 * message, inline code, a URL) is checked by its text only; a shorter one is resolved through symlinks, however deep. A command over 16 KiB, too complex or past the deadline: true.
 */
export function touchesProtectedFile(toolName: string, input: Record<string, unknown>, { env = process.env, cwd = process.cwd() }: { env?: Env; cwd?: string } = {}): boolean {
  try {
    const file = toolName === 'NotebookEdit' ? input?.notebook_path : toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' ? input?.file_path : undefined;
    if (file !== undefined) return typeof file === 'string' && isProtectedPath(file, env, cwd, protectedRoots(env), newBudget(), true); // over 4 KiB or 64 components: gate
    if (toolName !== 'Bash' || typeof input?.command !== 'string') return false;
    if (input.command.length > MAX_INPUT) return true;
    return shellWrites(withoutMessage(input.command), { env, cwd, suspect: false, was: false, vars: new Map(), shady: new Set(), dirs: [], roots: protectedRoots(env), seen: new Map(), budget: newBudget() }, 0);
  } catch { return true; } // over the budget or the deadline, or not expected: gate
}
