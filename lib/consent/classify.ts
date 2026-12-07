// lib/consent/classify.ts: what the consent hook (src/commands/consent.ts) asks about. Best-effort UX and a second layer, NOT the security
// boundary: it reads shell text by heuristics, so it can miss a spelling or ask too often. What keeps a repository or an agent from choosing
// where credentials go is enforced inside plangraph and reads no shell text: a credential only for a trusted site (src/jira-tenant.ts
// tenantCredentials), trust variables ignored inside Claude Code (lib/trustenv.ts), a fixed config directory there (lib/fetch/trust.ts
// configRoot), and the consent token of the gated commands (lib/consent/token.ts). A miss here is a missing dialog. When unsure, it asks.
// classifyCommand reads a shell command the way a shell splits it (lib/consent/shell.ts) and finds `setup trust`, `setup connect` or
// `setup doctor --fix --alias` wherever they appear as separate words, whatever starts them (`plangraph`, an absolute path, `node .../entry.js`,
// an env prefix, `npx`). It follows `bash -c` / `sh -c` / `eval` / `env -S` strings, `$(...)` and backticks. Text inside one quoted word
// (`echo "setup trust x"`) is an argument, not a command. It gates without a site (unsure) when a plangraph command or the words setup, trust,
// connect or doctor meet an unexpanded variable, when a variable is set to plangraph text or one of those words, when a shell or xargs reads
// its commands from a pipe, a here-string or a here-document, and when a shell string or eval is only a variable. Inline code of another
// interpreter (`node -e`, `python -c`) is matched by pattern. An over-long or over-complex command is gated (ask), never timed out.
// It also gates (no site named, no token) a command that assigns a trust or credential-routing variable (TRUST_ENV below; HOME only when given
// to plangraph) as a prefix, through env, export/declare/typeset/readonly/local, `printf -v` or `read`, in any nested string: outside Claude Code such a value
// grants trust or moves credentials with no `setup` command (inside Claude Code plangraph ignores it; the dialog is still worth showing). Reading one (`echo $PLANGRAPH_ALLOWED_SITES`) is not gated.
// Wrappers are looked through by one table (WRAPPER_TABLE: options, option values, leading operand, working directory); `launchctl setenv`
// and a trust assignment carried as a word of any other command but git, gh or a reader count too. A wrapper outside the table is a known limit.
// A here-document body is read as command lines (the shell reader never decides where a body ends), except in the canonical commit and pull
// request shapes (withoutMessage below), whose message is replaced by a plain word before anything is read.
// bodyOfWrite and runsGatedScript are the tripwire for the first known limit below: a Write/Edit whose added text, or a script file a command runs
// (`bash x.sh`, `./x.sh`, `node x.js`, `python3 x.py`, `source x.sh`), holds a gated action or names the trust files, the consent directory or the
// user's registry, is asked about. The first 256 KiB of a file are read; documentation files (.md .txt ...) are skipped. A script that builds the
// command from pieces, reads it from elsewhere or is changed between the check and the run is still not seen.
// touchesProtectedFile finds tool calls that write plangraph's trust store, its user config directory (jira-sites.json, consent tokens) or any
// file named jira-sites.json or trusted-sites.json. Neither function throws.
// Known limits (best effort; the consent token makes such a hidden run fail closed, within its limits in lib/consent/token.ts): a command hidden in a file that is written first and
// run later is asked about only when the file's text holds the gated words (bodyOfWrite, runsGatedScript); one built from pieces, a package.json script, or a file changed between the check and the run is not seen; `printf -v` formats other than plain concatenation and `printf -vD`; `read D <<< ...`; `cd -`;
// `builtin source` / `command .`; a trust variable set outside the command (Claude Code's own environment, settings, a profile); after a `cd` somewhere unknown whose text does not mention plangraph, .config, trust or consent, a relative
// write that does not itself look like plangraph's files (`cd "$(pwd)/x" && cp -r /tmp/e/. .`) or is made by inline code (`node -e`,
// `python -`); protected text hidden inside an unresolved `cd "$(...)"` by split quotes, a glob or an encoding (`~/.con""fig/plang""raph`,
// `~/.c?nfig/pl*graph`, `base64 -d`); globs, which are read as literal text; an operand with an unset or unknown variable, judged by its visible
// text only; a symlink made by the same command. A word over 4 KiB is never resolved through symlinks: as an operand it is checked by its text
// only (ordinary long arguments such as a commit message are not gated). A redirection target or a Write/Edit path over 4 KiB or 64 path
// components is gated; an operand of any depth up to 4 KiB is resolved through symlinks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountHome, canonicalTarget, trustFile } from '../fetch/trust.ts';
import { Budget, INTERPRETERS, SHELLS, base, dashC, innerCommands, inlineCode, lex, operand } from './shell.ts';
import type { Seg } from './shell.ts';
import { connectProblem, connectSubject } from './connect.ts';

type Env = Readonly<Record<string, string | undefined>>;
type ConsentKind = 'trust' | 'approve-alias' | 'connect' | 'none';
/** `env`: the command assigns this trust or credential-routing variable (TRUST_ENV); no site is named and no token is minted. */
export interface Classification { kind: ConsentKind; target?: string; alias?: string; env?: string; /** a connect: the query as the command line gives it (`--jql`), bound by the token */ jql?: string; /** a connect: the `--jql-file` path the hook reads (src/commands/consent.ts) to learn the query it binds */ jqlFile?: string }

/** A gated command with where it came from: `cli` when the words of the command name the plangraph program itself (`plangraph`, a path ending in `/plangraph`, `entry.js`), so the CLI refuses it without its consent token; absent for text that only looks like one (an unquoted `echo setup trust x`, inline code). classifyAll gives the plain Classification; the hook (src/commands/consent.ts) reads this one, to deny what it cannot attach a token to and only ask about the rest. */
export type Origin = Classification & { cli?: true; /** a gated command the CLI would refuse before it spends a token (connectProblem, a second operand, a repeated --alias): its one-line reason, which never echoes a value */ problem?: string };

const MAX_DEPTH = 8;
const MAX_INPUT = 16 * 1024; // characters of one command; longer is gated unread
const MAX_STEPS = 1024 * 1024; // characters read plus path checks for one command, recursion included (deterministic)
const MAX_MS = 800; // wall-clock deadline for one classification, far below the hook's 5 s timeout
const newBudget = (): Budget => new Budget(MAX_STEPS, MAX_MS);
const INLINE_GATED = /\bsetup[\W_]{1,8}(?:trust|connect)\b|\bsetup[\W_]{1,8}doctor\b[\s\S]*--alias|fetch[/\\]trust/;
const GATED_WORDS = new Set(['setup', 'trust', 'connect', 'doctor']);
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
const helpOnly = (words: readonly string[]): boolean => { const i = words.findIndex(runsPlangraph); return i >= 0 && (words[operand(words, i + 1)] === 'explain' || words.slice(i + 1).some((w) => w === '--help' || w === '-h')); };
const STDIN_OPS = new Set(['<', '<<', '<<-', '<<<', '<&']);
const PROTECTED_NAMES = new Set(['jira-sites.json', 'trusted-sites.json']);
const INLINE_PROTECTED = /trusted-sites|jira-sites|plangraph[/\\](?:trust|consent)\b/;
const READERS = /^(?:test|\[|\[\[|dirname|basename|pwd|cat|ls|head|tail|grep|egrep|fgrep|rg|stat|wc|file|diff|less|more|echo|printf|realpath|readlink|jq)$/; // never write their operands
const UNSURE: Classification = { kind: 'trust' };
// Variables that decide which sites are trusted or where credentials go (lib/fetch/allowlist.ts, lib/fetch/trust.ts, src/jira-tenant.ts,
// lib/jira.ts). A command that assigns one grants trust or redirects credentials without `setup trust`, so it is gated like one. HOME only
// when it is given to plangraph itself (HOME_ENV): `HOME=/tmp/x make` stays ungated.
const TRUST_ENV = new Set(['PLANGRAPH_ALLOWED_SITES', 'PLANGRAPH_MANAGED_DIR', 'PLANGRAPH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'CLAUDE_PLUGIN_DATA', 'JIRA_BASE_URL', 'PLANGRAPH_JIRA_DC_HOSTS', 'PLANGRAPH_JIRA_SITES']);
const HOME_ENV = 'HOME';
const TRUST_ENV_IN_TEXT = new RegExp(`(?:^|[\\s;&|(])(${[...TRUST_ENV].join('|')})\\+?=`); // an assignment of one anywhere in a shell text (a git or gh alias body)
const TRUST_ENV_READ = new RegExp(`\\$\\{?(?:${[...TRUST_ENV].join('|')})\\b\\}?`, 'g'); // a read of one of them
// Inline code that sets one: `process.env.X = `, `{ X: ... }`, `os.environ['X'] = `, `putenv('X', ...)`, `setdefault('X', ...)`, `setenv('X', ...)`.
// Known limit: a name built from pieces or read from elsewhere is not seen.
const TRUST_ENV_INLINE = new RegExp(`\\b(?:putenv|setdefault|setenv)\\s*\\(\\s*['"](${[...TRUST_ENV].join('|')})['"]|\\b(${[...TRUST_ENV].join('|')})\\b['"]?\\]?\\s*(?::|=(?!=))`);

/** A word with an unexpanded variable (a `$` outside `$(...)` and backticks, whose bodies are read on their own). */
const assignment = (w: string): [string, string] | null => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w); return m ? [m[1] as string, m[2] as string] : null; };

// `setup connect KIND --host H --alias NAME ...` (src/commands/connect.ts). Options that take a value; each may appear once, as a separate word.
const CONNECT_VALUE = new Set(['--host', '--alias', '--jql', '--jql-file', '--email-env', '--token-env', '--repo', '--space']);
const CONNECT_FLAG = new Set(['--json', '--verbose']);
/**
 * The subject of `setup connect` read from the words after `connect`: the same connectSubject the command computes from its parsed options,
 * so the token binds what the command will do. Any shape the CLI might read differently gives `{ kind: 'connect' }` (asked, no site named,
 * no token): an `--opt=value` form, an option given twice, a value that starts with `-`, `--`, an unknown option (`--dir`, `--consent`), a
 * second operand, a kind other than jira, github or confluence, a missing or malformed host, alias, repository or space, or anything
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
  const s = connectSubject(kind, { host: given.host, alias: given.alias, repo: given.repo, space: given.space, jql: given.jql });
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
    if (sub !== 'doctor') return;
    const rest = words.slice(j + 1), at = rest.findIndex((x) => x === '--alias' || x.startsWith('--alias='));
    if (!rest.includes('--fix') || at < 0) return;
    const a = (rest[at] as string).startsWith('--alias=') ? (rest[at] as string).slice(8) : rest[at + 1];
    const twice = rest.filter((x) => x === '--alias' || x.startsWith('--alias=')).length > 1; // the command reads the LAST one, this reads the first: the token would bind another alias
    out.push({ kind: 'approve-alias', ...(a === undefined ? {} : { alias: a }), ...(twice ? { problem: '--alias is given more than once; give it once' } : {}), ...(cli ? { cli } : {}) });
  });
  return out;
}
function gatedInline(code: string): Classification[] {
  if (!INLINE_GATED.test(code)) return [];
  const t = /\bsetup[\W_]{1,8}trust[\W_]{1,8}([A-Za-z0-9][^\s'"`),\]]*)/.exec(code);
  if (t) return [{ kind: 'trust', target: t[1] as string }]; // a connect inside inline code names no site: its host and alias are not read from code
  const a = /\bsetup[\W_]{1,8}doctor\b[\s\S]*--alias[=\s'",]+([A-Za-z0-9_-]+)/.exec(code);
  if (a) return [{ kind: 'approve-alias', alias: a[1] as string }];
  return [{ kind: /\bsetup[\W_]{1,8}connect\b/.test(code) ? 'connect' : /--alias/.test(code) && !/\bsetup[\W_]{1,8}trust\b/.test(code) ? 'approve-alias' : 'trust' }];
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
/**
 * The trust or credential-routing variable (TRUST_ENV, or HOME given to plangraph) this simple command assigns, or null: an assignment before
 * the command word (a prefix, `env VAR=`, a bare assignment), an operand of export/declare/typeset/readonly/local, the name of `printf -v`,
 * and a name `read` (or mapfile/readarray) fills. HOME counts only when the segment runs plangraph (prefix) or the whole command mentions it.
 * Reading a variable (`echo $X`) or naming it in an argument (`grep X= docs`) assigns nothing.
 */
function envSetIn(words: readonly string[], whole: string): string | null {
  const at = commandAt(words); // the same wrapper and option skipping as the protected-file reader: `env -u FOO X=v cmd`
  const name = at < 0 ? '' : base(words[at] as string);
  const runs = words.some((w) => assigned(w) === null && runsPlangraph(w));
  const hit = (v: string | null, prefix: boolean): v is string => v !== null && (TRUST_ENV.has(v) || (v === HOME_ENV && (prefix ? runs : PLANGRAPHISH.test(whole))));
  for (let i = 0; i < (at < 0 ? words.length : at); i++) { const v = assigned(words[i] as string); if (hit(v, at >= 0)) return v; }
  if (at < 0) return null;
  const args = words.slice(at + 1);
  if (DECLARERS.test(name)) { for (const w of args) { const v = assigned(w); if (hit(v, false)) return v; } return null; }
  if (name === 'printf') {
    for (let i = 0; i < args.length; i++) { const w = args[i] as string, v = w === '-v' ? args[i + 1] ?? null : w.startsWith('-v') ? w.slice(2) : null; if (hit(v, false)) return v; }
    return null;
  }
  if (/^(?:read|mapfile|readarray)$/.test(name)) { for (const w of args) if (!w.startsWith('-') && hit(w, false)) return w; return null; }
  // launchd passes it to every process it starts later (`launchctl setenv NAME VALUE`)
  if (name === 'launchctl') { const k = args.findIndex((w) => w === 'setenv' || w === 'export'); return k < 0 ? null : args.slice(k + 1).find((w) => TRUST_ENV.has(w)) ?? null; }
  // Any other command that is not a known reader: a later word that assigns a trust variable may become an assignment where it runs
  // (`mytool env X=v cmd`, `docker run -e X=v`, `ssh host "X=v cmd"`). Conservative: only the eight TRUST_ENV names, never HOME.
  // `git -c alias.x="!X=v cmd"`, `git config alias.x "!X=v cmd"`, `gh alias set f "!X=v cmd"`: a shell alias that sets one
  const al = aliasShellText(words), am = al === null ? null : TRUST_ENV_IN_TEXT.exec(al);
  if (am) return am[1] as string;
  if (READERS.test(name) || BENIGN.test(name)) return null;
  for (const w of args) { const v = assigned(w); if (v !== null && TRUST_ENV.has(v)) return v; }
  return null;
}
/** Commands whose arguments are text, never run as an assignment (a commit message that names a variable). */
const BENIGN = /^(?:git|gh|man|which|type|help|unset)$/;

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
/** A here-document fed to an interpreter (`python3 - <<EOF`, `node <<EOF`, `awk -f /dev/stdin <<EOF`): its body is code in another language. */
const heredocCode = (s: Seg): boolean => s.redirs.some((r) => r.op === '<<' || r.op === '<<-') && INTERPRETERS.test(base(s.words[commandAt(s.words)] ?? ''));
/** Whether the text of an interpreter's here-document holds anything that can start a program or load plangraph in process (a process API of Python, Node, Perl, Ruby, awk, Deno or Bun, a shell word, a backtick or `$(`, an import or require, plangraph's entry file). A body with none of these only holds words: prose that names `setup trust` (a changelog, a commit text) cannot run it and is not a gated action. Anything unclear keeps the old, closed answer. */
const PROGRAM_RUNNER = /subprocess|os\.(?:system|exec|popen|spawn|posix_spawn)|popen|Popen|\bexec|\bspawn|\bsystem\b|child_process|\beval\b|__import__|importlib|runpy|ctypes|\bpty\b|\brequire\s*\(|\bimport\s*\(|\bimport\s[^\n]*\bfrom\b|\bimport\s+['"]|entry\.js|Deno\.|Bun\.|`|\$\(|\b(?:sh|bash|zsh|dash|ksh|fish|env|expect)\b|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|chr\s*\(|fromCharCode|base64|b64|atob|decode\s*\(/;
const canRunProgram = (src: string): boolean => PROGRAM_RUNNER.test(src);
const trustEnvInline = (c: string): Classification[] => { const m = TRUST_ENV_INLINE.exec(c); return m ? [{ kind: 'trust' as const, env: (m[1] ?? m[2]) as string }] : []; };
const inlineFindings = (c: string): Classification[] => [...gatedInline(c), ...trustEnvInline(c)];

/** The variants of a simple command whose expanding words are all `$NAME` or `${NAME}` of a loop over literal words (`for c in a b; do plangraph $c; done`): one per value, the expansion replaced by the word.
 * Null when some expanding word is anything else (an unknown variable, `${X:-y}`, a glued `a$c`), or the combinations pass 64: the command is then judged as it stands. */
function loopVariants(s: Seg, loops: ReadonlyMap<string, readonly string[]>): Seg[] | null {
  if (!loops.size) return null;
  const idx = s.expand.flatMap((e, i) => (e ? [i] : []));
  if (!idx.length) return null;
  const lists: Array<readonly string[]> = [];
  for (const i of idx) {
    const m = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(s.words[i] as string), v = m ? loops.get((m[1] ?? m[2]) as string) : undefined;
    if (!v || !v.length) return null;
    lists.push(v);
  }
  let combos: string[][] = [[]];
  for (const l of lists) { combos = combos.flatMap((c) => l.map((x) => [...c, x])); if (combos.length > 64) return null; }
  return combos.map((c) => { const words = s.words.slice(), expand = s.expand.slice(); idx.forEach((i, k) => { words[i] = c[k] as string; expand[i] = false; }); return { ...s, words, expand }; });
}

function walk(src: string, depth: number, budget: Budget, whole = src): Origin[] {
  if (depth > MAX_DEPTH) { const g = gatedInline(src); return g.length ? g : [UNSURE]; }
  const { segs, nested } = lex(src, budget), out: Origin[] = [], loops = new Map<string, string[]>();
  for (const s of segs) {
    budget.spend(s.words.length);
    const body = s.words[0] === 'do' ? { ...s, words: s.words.slice(1), expand: s.expand.slice(1) } : s; // `do plangraph $c`: the command after the `do`
    if (body.words[0] === 'for' && body.words[2] === 'in' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(body.words[1] ?? '') && !body.expand.slice(3).some(Boolean) && !body.words.slice(3).some((w) => /\$\(|`/.test(w))) loops.set(body.words[1] as string, body.words.slice(3));
    // a variable that a loop over literal words sets is every one of those words in turn: each resulting command is judged as if written out
    let found: Origin[] = [], unsureAny = false;
    for (const v of loopVariants(s, loops) ?? [s]) {
      const f = helpOnly(v.words) ? [] : gatedIn(v.words, budget);
      found.push(...f);
      if (!f.length && unsure(v)) unsureAny = true;
    }
    out.push(...found);
    if (!found.length && unsureAny) out.push(UNSURE);
    const e = envSetIn(s.words, whole);
    if (e !== null) out.push({ kind: 'trust', env: e });
    for (const c of innerCommands(s.words, budget)) out.push(...(/^\s*["']?\$/.test(c) ? [UNSURE] : walk(c, depth + 1, budget, whole)));
    for (const c of inlineCode(s.words)) out.push(...inlineFindings(c));
    if (heredocCode(s)) out.push(...(canRunProgram(src) ? inlineFindings(src) : trustEnvInline(src))); // `python3 - <<EOF`: its body is code, and the lines below are matched by pattern too
  }
  for (const c of nested) out.push(...walk(c, depth + 1, budget, whole));
  return out;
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
 * Every gated command in `command`, de-duplicated, in order. An unsure gate (no site) is dropped when a named one is present. Of the
 * assignments of a trust variable (`env`) only the first is kept, AFTER any named command: a call that both sets such a variable and
 * trusts, approves or connects gives two entries, which the hook refuses (one at a time), so the dialog never names only the site.
 */
export function classifyAll(command: string): Classification[] {
  return classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
}
/** classifyAll, each entry with its origin (see Origin). */
export function classifyWithOrigin(command: string): Origin[] {
  if (typeof command !== 'string') return [];
  if (command.length > MAX_INPUT) return [UNSURE];
  let all: Origin[];
  try { all = walk(withoutMessage(command), 0, newBudget()); } catch { return [UNSURE]; } // over the budget or the deadline (or not expected): gate
  const seen = new Map<string, Origin>(), out: Origin[] = [];
  for (const c of all) {
    const t = c.target === undefined ? undefined : canonicalTarget(c.target) ?? c.target;
    const one: Origin = { kind: c.kind, ...(t === undefined ? {} : { target: t }), ...(c.alias === undefined ? {} : { alias: c.alias }), ...(c.env === undefined ? {} : { env: c.env }), ...(c.jql === undefined ? {} : { jql: c.jql }), ...(c.jqlFile === undefined ? {} : { jqlFile: c.jqlFile }), ...(c.problem === undefined ? {} : { problem: c.problem }) };
    const k = JSON.stringify(one), had = seen.get(k);
    if (had === undefined) { if (c.cli) one.cli = true; seen.set(k, one); out.push(one); } else if (c.cli) had.cli = true; // the same action seen twice: one entry, and it is a command when either sighting was
  }
  const named = out.filter((c) => c.env === undefined && (c.target !== undefined || c.alias !== undefined || c.kind !== 'trust'));
  const env = out.find((c) => c.env !== undefined);
  if (named.length) return env ? [...named, env] : named; // never folded into a named dialog: the hook refuses the pair (one at a time)
  return env ? [env] : out;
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

/** The first gated command in `command` (see classifyAll), or `{ kind: 'none' }`. */
export function classifyCommand(command: string): Classification {
  return classifyAll(command)[0] ?? { kind: 'none' };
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
const SCRIPT_READ = 256 * 1024, DOC_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc|csv|log)$/i;
/** True when the text is a gated action, or names plangraph's trust files, consent directory or registry. */
const bodyGated = (text: string): boolean => gatedInline(text).length > 0 || INLINE_PROTECTED.test(text);
/** True when the text a Write, Edit, MultiEdit or NotebookEdit adds to a file that is not documentation holds a gated action or names a protected file. */
export function bodyOfWrite(toolName: string, input: Record<string, unknown>): boolean {
  try {
    const file = toolName === 'NotebookEdit' ? input?.notebook_path : input?.file_path;
    if (typeof file !== 'string' || DOC_FILE.test(file)) return false;
    const edits = Array.isArray(input?.edits) ? (input.edits as Array<Record<string, unknown>>).map((e) => e?.new_string) : [];
    const text = [input?.content, input?.new_string, input?.new_source, ...edits].filter((x): x is string => typeof x === 'string').join('\n');
    return text.length > 0 && bodyGated(text.slice(0, SCRIPT_READ));
  } catch { return false; }
}
/** True when a simple command of this text runs a file (a shell or interpreter with a script operand, `source`, `.`, or a path) whose first 256 KiB hold a gated action. */
export function runsGatedScript(command: string, cwd: string): boolean {
  try {
    if (command.length > MAX_INPUT) return false; // classifyAll already gates an over-long command
    const { segs } = lex(withoutMessage(command), newBudget());
    for (const s of segs) {
      const w = s.words, first = w[0];
      if (first === undefined) continue;
      const i = SHELLS.test(base(first)) || INTERPRETERS.test(base(first)) ? operand(w, 1) : first === 'source' || first === '.' ? 1 : first.includes('/') ? 0 : -1;
      const cand = i >= 0 ? w[i] : undefined;
      if (cand === undefined || cand === '-' || cand.length > 4096) continue;
      const f = path.resolve(cwd, cand);
      let st: fs.Stats; try { st = fs.statSync(f); } catch { continue; }
      if (!st.isFile()) continue;
      const fd = fs.openSync(f, 'r');
      try { const buf = Buffer.alloc(Math.min(st.size, SCRIPT_READ)); const n = fs.readSync(fd, buf, 0, buf.length, 0); if (bodyGated(buf.subarray(0, n).toString('utf8'))) return true; } finally { fs.closeSync(fd); }
    }
    return false;
  } catch { return false; }
}

export function touchesProtectedFile(toolName: string, input: Record<string, unknown>, { env = process.env, cwd = process.cwd() }: { env?: Env; cwd?: string } = {}): boolean {
  try {
    const file = toolName === 'NotebookEdit' ? input?.notebook_path : toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' ? input?.file_path : undefined;
    if (file !== undefined) return typeof file === 'string' && isProtectedPath(file, env, cwd, protectedRoots(env), newBudget(), true); // over 4 KiB or 64 components: gate
    if (toolName !== 'Bash' || typeof input?.command !== 'string') return false;
    if (input.command.length > MAX_INPUT) return true;
    return shellWrites(withoutMessage(input.command), { env, cwd, suspect: false, was: false, vars: new Map(), shady: new Set(), dirs: [], roots: protectedRoots(env), seen: new Map(), budget: newBudget() }, 0);
  } catch { return true; } // over the budget or the deadline, or not expected: gate
}
