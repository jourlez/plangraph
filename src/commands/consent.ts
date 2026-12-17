// plangraph maintain consent-hook: the PreToolUse hook (hooks/hooks.json, matcher Bash|Write|Edit|MultiEdit|NotebookEdit). A convenience layer: it shows the
// dialog and mints the consent token. It is not the security boundary (lib/consent/classify.ts says where that is). It reads the hook JSON on stdin
// ({ tool_name, tool_input, cwd, permission_mode, ... }) and prints ONE JSON object. For a command that grants trust, approves an alias or
// connects a site (lib/consent/classify.ts), or a tool call that writes plangraph's trust files, it answers permissionDecision "ask", so Claude
// Code shows its own permission dialog: the reason names the site, the repository folder, and says approving lets plangraph send the person's
// credentials to that site. default, plan, acceptEdits, bypassPermissions and auto count as modes that ask; any other (dontAsk, none
// named, one not known) gets "deny" with the instruction to switch to a mode that asks. Anything else gets {} (no opinion: Claude Code's own rules apply). Fail closed: input that cannot be read is
// denied with a reason, and the command always exits 0 with one JSON line (a hook error must not let the call through). Failing closed has two layers: this code denies input it cannot read and always exits 0 with one JSON line; hooks/hooks.json sets "onFailure": "block", so Claude Code itself blocks the tool call when the hook process cannot start, crashes or reaches its 5 s timeout (https://code.claude.com/docs/en/hooks). The consequence is deliberate: a broken plangraph install blocks Bash, Write, Edit, MultiEdit and NotebookEdit until the plugin is repaired or disabled. The real hook runs
// consentStdin straight from src/entry.js, before the CLI and its context (.plangraphrc, graph directory) load, so a broken repository config
// cannot turn every tool call into a deny; the registered command is the same code for `plangraph explain` and tests.
// Consent token (Task 4): when it asks about ONE gated command of a simple shape, it also returns updatedInput, the whole Bash input with
// ` --consent TOKEN` appended to the command (see tokenInput below); the person sees that command in the dialog. No token on deny or {}.
// One rule: a plangraph command that needs the token and that the hook cannot attach it to is denied (`Denied, not asked: ...`, with the exact form that works), never asked.
import fs from 'node:fs';
import path from 'node:path';
import { classifyWithOrigin, wrappedGate, touchesProtectedFile, withConsentToken, type Classification, type Origin } from '../../lib/consent/classify.ts';
import { mintConsentToken, consumeConsentToken, consentAction } from '../../lib/consent/token.ts';
import { connectBinding, connectProblem } from '../../lib/consent/connect.ts';
import { readJqlFile } from '../../lib/consent/jqlfile.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { readStreamCapped } from '../../lib/jsonl.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Env = Readonly<Record<string, string | undefined>>;
const MAX_STDIN = 32 * 1024 * 1024; // a Write carries the whole file content
// Modes where a hook "ask" reaches the permission layer (docs/research/2026-12-01-consent-gate-spike.md rows F-H, Claude Code 2.1.334: in
// bypassPermissions and auto the `ask` was neither skipped nor decided by the classifier; hooks reference: "In auto mode a PreToolUse hook's
// ask normally sends the tool call to the permission prompt, and the classifier doesn't decide it"). dontAsk turns every ask into a deny, and a
// mode that is absent or unknown cannot be trusted to ask. Even if a mode skipped the dialog, the command still needs the consent token.
const ASKING_MODES = new Set(['default', 'plan', 'acceptEdits', 'bypassPermissions', 'auto']);
const GATED_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const answer = (permissionDecision: 'ask' | 'deny' | 'allow', reason: string, updatedInput: Record<string, unknown> | null = null): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: oneLine(reason, 1000), ...(updatedInput ? { updatedInput } : {}) } });

/**
 * The consent token (lib/consent/token.ts) for an "ask" on a gated command: the WHOLE Bash tool_input (spike row C: updatedInput replaces the
 * input object) with ` --consent TOKEN` appended to the command, so the dialog shows the command that will run. The token is minted only
 * when the command has a shape it can be attached to (lib/consent/classify.ts withConsentToken) and the folder resolves; it is bound to the
 * same classification the dialog names (`trust T`, `alias NAME`, `connect T [ALIAS]`, lib/consent/connect.ts) and the real path of the hook's cwd. Never a token that is not attached.
 * When there is none, `why` says why not, for the one rule of consentHook: a command the CLI refuses without a token is denied, never asked.
 */
type Attached = { input: Record<string, unknown> } | { why: string; refused?: true };
type Gate = Origin & { /** a `--jql-file` the hook could not use: the reason, in the words of the command's own refusal */ fileProblem?: string };
const SHAPE = 'plangraph cannot add its one-time approval token to this command as written';
/** The first form in the command that stops the token being attached, named; null when it shows none of them (the plain SHAPE then stands). */
function shapeForm(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  const forms: [RegExp, string][] = [
    [/\r|\n/, 'a line break'], [/\$'/, "$'...' quoting"], [/\\/, 'a backslash'], [/`|\$\(/, 'a command substitution'], [/\$\{?[A-Za-z_]/, 'a variable'],
    [/&&|\|\|/, 'a chain (&& or ||)'], [/\|/, 'a pipe (|)'], [/;/, 'a semicolon (;)'], [/(?:^|\s)#/, 'a # comment'], [/(?:^|\s)--[A-Za-z][\w-]*=/, 'an --option=value form'],
    [/^\s*(?:cd|env|sudo|time|command|exec|nohup)\s/, 'a command before plangraph'],
  ];
  const hit = forms.find(([re]) => re.test(command));
  return hit ? hit[1] : null;
}
const shape = (command: unknown): string => { const f = shapeForm(command); return f === null ? SHAPE : `${SHAPE}: it has ${f}`; };
/** Why no token can be attached to this gated command (null when one can): its shape, a query file, the folder. Reads only; mints nothing. */
function unattachable(t: Record<string, unknown>, c: Gate, cwd: unknown): { why: string; refused?: true } | null {
  try {
    if (c.fileProblem !== undefined) return { why: `the query file is refused: ${c.fileProblem}`, refused: true };
    if (c.problem !== undefined) return { why: `plangraph would refuse this command as written: ${c.problem}`, refused: true };
    const subject = c.kind === 'approve-alias' ? c.alias : c.kind === 'connect' && c.target !== undefined ? 'connect' : c.target;
    if (c.kind === 'none' || subject === undefined || typeof t.command !== 'string') return { why: shape(t.command) };
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return { why: 'Claude Code did not name the folder this command runs in, so plangraph cannot bind its one-time approval token to it' };
    try { fs.realpathSync.native(cwd); } catch { return { why: `the folder ${shown(cwd, 200)} cannot be resolved, so plangraph cannot bind its one-time approval token to it` }; }
    return withConsentToken(t.command, c, '0'.repeat(32)) === null ? { why: shape(t.command) } : null; // the shape first: no token is minted for a command it cannot be attached to
  } catch { return { why: shape(t.command) }; }
}
function tokenInput(t: Record<string, unknown>, c: Gate, cwd: unknown, env: Env): Attached {
  const no = unattachable(t, c, cwd);
  if (no !== null) return no;
  try {
    const subject = c.kind === 'approve-alias' ? c.alias : c.kind === 'connect' && c.target !== undefined ? connectBinding({ target: c.target, ...(c.alias === undefined ? {} : { alias: c.alias }), ...(c.jql === undefined ? {} : { jql: c.jql }) }) : c.target;
    if (c.kind === 'none' || subject === undefined) return { why: SHAPE };
    const binding = { action: consentAction(c.kind, subject), cwd: fs.realpathSync.native(cwd as string) };
    let token: string;
    try { token = mintConsentToken(env, { binding }); } catch (e) { return { why: `plangraph cannot store its one-time approval token (${oneLine(String((e as Error)?.message ?? e), 300)})` }; }
    const command = withConsentToken(t.command as string, c, token);
    if (command === null) { consumeConsentToken(token, env, { expect: binding }); return { why: SHAPE }; } // not attachable after all: spend it
    return { input: { ...t, command } };
  } catch { return { why: SHAPE }; }
}
const STALE_TOKEN = /^([\s\S]*\S)[ \t]+--consent[ \t]+([0-9a-f]{32})[ \t]*$/; // the tail the hook appends (lib/consent/classify.ts withConsentToken)
const UNREADABLE = answer('deny', 'plangraph could not read this tool call (the hook input is not what Claude Code sends), so it was denied to keep your credentials safe; retry, and if it repeats, check that the plangraph plugin is up to date.');

const shown = (s: string | undefined, max = 200): string => (s === undefined || s === '' ? '' : oneLine(s, max));
function what(c: Classification): string {
  if (c.kind === 'workspace') return 'plangraph is about to run `git init` inside the graph folder (.plangraph), making it its own private git repository, to commit every later change to the graph there automatically (it never pushes and never commits in another repository), and to add /.plangraph/ to the local .git/info/exclude of this folder if it is a git repository: approving lets plangraph start git in that folder';
  if (c.kind === 'harden') return 'plangraph is about to merge its hardening block (Edit deny rules, the sandbox on, a denyWrite on the plangraph config directory and on this file, and the one excluded command `plangraph setup trust *`) into your Claude Code user settings file ~/.claude/settings.json, after saving the old file as settings.json.plangraph-backup: approving changes how Claude Code runs commands in every session of yours';
  const site = c.target === undefined ? 'a site this command does not name' : /[$`]/.test(c.target) ? `a site decided only when the command runs (${shown(c.target)}): check what it expands to` : `the site ${shown(c.target)}`;
  if (c.kind === 'approve-alias') return `plangraph is about to approve the Jira alias ${shown(c.alias, 40) || '(no name given)'}: approving lets plangraph send your credentials to the site that alias points at`;
  if (c.kind === 'connect') {
    if (c.target === undefined) return 'plangraph is about to connect a site this command does not name in a form plangraph can read (give each of --host, --alias, --repo, --space, --org, --subscription or --tenant once, as `--host H`; a query with quotes goes in a file: `--jql-file FILE`): approving lets plangraph send your credentials to whatever site it names';
    if (c.alias !== undefined) {
      const host = shown(c.target.slice(c.target.indexOf(':') + 1));
      return `plangraph is about to connect the Jira site ${host} under the alias ${shown(c.alias, 40)}${c.jql === undefined ? '' : ` with the query ${shown(c.jql, 300)}`} (trust the site, write the alias to your own registry and approve it for this repository): approving lets plangraph send your credentials to ${host}${c.jql === undefined ? '' : ' and run that query there'}`;
    }
    if (/^(?:ado|azure|entra|sharepoint):/.test(c.target)) return `plangraph is about to connect and trust ${site}: approving lets plangraph read it, read-only, with your own Azure CLI sign-in (az login); plangraph keeps no credential, and the access token it asks az for stays in memory`;
    return `plangraph is about to connect and trust ${site}: approving lets plangraph send your credentials to ${site}`;
  }
  return `plangraph is about to trust ${site}: approving lets plangraph send your credentials to ${site}`;
}

/** The part of a `--jql` query written in a form the hook does not read (`--jql=...`, `$'...'`, a backslash in the query), named for the denial; null when the command shows none of them. */
function jqlQuotingProblem(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  if (/(?:^|\s)--jql=/.test(command)) return "--jql= is not read: --jql takes its value as a separate word, `--jql 'QUERY'` (single-quoted or double-quoted), not `--jql=...`";
  if (/(?:^|\s)--jql\s+\$'/.test(command)) return "$'...' quoting is not read: write the query in single quotes, `--jql 'QUERY'`";
  const at = command.search(/(?:^|\s)--jql\s/);
  if (at >= 0 && command.slice(at).includes('\\')) return "a backslash in the query is not read (an escaped quote included): write the query in single quotes, `--jql 'QUERY'`, with no backslash in it";
  return null;
}

/** The command that works for what `c` names, for the denial of one the hook cannot attach its token to (placeholders in capitals where the command did not say). */
function workingForm(c: Classification): string {
  const lit = (s: string | undefined, d: string): string => (s === undefined || s === '' || /[$`\\'"\s*?[\]{}~!]/.test(s) ? d : shown(s, 80));
  if (c.kind === 'approve-alias') return `plangraph setup doctor --fix --alias ${lit(c.alias, 'NAME')}`;
  if (c.kind === 'harden') return 'plangraph setup harden --apply';
  if (c.kind === 'workspace') return 'plangraph setup init --workspace';
  if (c.kind === 'connect') {
    const [sys, rest = ''] = c.target === undefined ? ['jira', ''] : [c.target.slice(0, c.target.indexOf(':')), c.target.slice(c.target.indexOf(':') + 1)];
    if (sys === 'github') return `plangraph setup connect github --repo ${lit(rest, 'OWNER/NAME')}`;
    if (sys === 'confluence') { const [h = '', sp = ''] = rest.split('/'); return `plangraph setup connect confluence --host ${lit(h, 'HOST')} --space ${lit(sp, 'ID')}`; }
    if (sys === 'ado') return `plangraph setup connect ado --org ${lit(rest, 'ORG')}`;
    if (sys === 'azure') return `plangraph setup connect azure --subscription ${lit(rest, 'SUBSCRIPTION_GUID')}`;
    if (sys === 'entra') return `plangraph setup connect entra --tenant ${lit(rest, 'TENANT_GUID')}`;
    if (sys === 'sharepoint') return `plangraph setup connect sharepoint --tenant ${lit(rest, 'TENANT_GUID')}`;
    return `plangraph setup connect jira --host ${lit(rest, 'HOST')} --alias ${lit(c.alias, 'NAME')} --jql-file FILE (the query on one line in a file inside the repository: no shell quoting involved), or --jql 'QUERY' single-quoted`;
  }
  return `plangraph setup trust ${lit(c.target, 'SYS:TARGET')}`;
}

/**
 * A connect whose query is in a file (`--jql-file F`): the hook reads the file now, in the folder the command will run in, so the dialog shows the
 * query and the token binds its digest (lib/consent/connect.ts connectBinding); the command reads the same file and must find the same text. A file
 * that cannot be read, or whose text the command would refuse, makes the classification a connect that names no site: asked, no token.
 */
function withQueryFile(c: Origin, dir: string | undefined): Gate {
  if (c.kind !== 'connect' || c.jqlFile === undefined) return c;
  const none: Gate = { kind: 'connect', ...(c.cli ? { cli: true as const } : {}) };
  if (dir === undefined) return { ...none, fileProblem: 'Claude Code did not name the folder this command runs in, so it cannot be read' };
  const r = readJqlFile(c.jqlFile, dir);
  if ('error' in r) return { ...none, fileProblem: r.error.replace(/^--jql-file: /, '') };
  const { jqlFile: _f, ...rest } = c;
  const bad = connectProblem('jira', { jql: r.ok });
  return bad === null ? { ...rest, jqlFile: c.jqlFile, jql: r.ok } : { ...none, fileProblem: `the query in it is refused (${bad.replace(/^--jql: /, '')})` };
}

/** The PreToolUse answer for one hook input (JSON text). Never throws. */
export function consentHook(stdin: string, env: Env = process.env): string {
  try {
    let input: unknown;
    try { input = JSON.parse(stdin); } catch { return UNREADABLE; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return UNREADABLE;
    const { tool_name: tool, tool_input: ti, cwd, permission_mode: mode } = input as Record<string, unknown>;
    if (typeof tool !== 'string') return UNREADABLE;
    if (!GATED_TOOLS.has(tool)) return '{}';
    if (!ti || typeof ti !== 'object' || Array.isArray(ti)) return UNREADABLE;
    let t = ti as Record<string, unknown>;
    // A command that ends in ` --consent TOKEN` is one the model re-sent after it saw the rewritten command (a retry, a copy of the dialog's text): the token on it is spent
    // or expired, and the hook cannot attach a second one to it. The stale token is spent here (so none lies around) and cut off; the command is judged without it and
    // gets a fresh token if it asks, so a retry is the same as the first try, never a refusal for a token that was good once. Only the exact shape the hook itself appends.
    const stale = tool === 'Bash' && typeof t.command === 'string' ? STALE_TOKEN.exec(t.command) : null;
    if (stale) { try { consumeConsentToken(stale[2] as string, env); } catch { /* never throws; nothing to spend */ } t = { ...t, command: stale[1] as string }; }
    if (tool === 'Bash' ? typeof t.command !== 'string' : tool === 'NotebookEdit' ? typeof t.notebook_path !== 'string' : typeof t.file_path !== 'string') return UNREADABLE;
    const folder = typeof cwd === 'string' && cwd ? shown(cwd, 300) : 'an unknown folder';
    const dir = typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : undefined;
    const started = performance.now(), gated = tool === 'Bash' ? classifyWithOrigin(t.command as string).map((c) => withQueryFile(c, dir)) : [];
    let reason: string;
    const lone = gated.length === 1 ? gated[0] as Gate : null, unnamed = lone !== null && lone.kind === 'trust' && lone.target === undefined;
    // an unsure gate (no site named) that is really a write into the trust files gets the protected-write reason (`env -C $HOME/.config/plangraph cp ...`)
    const writes = (lone === null || (unnamed && performance.now() - started < 200)) && touchesProtectedFile(tool, t, { env, ...(dir ? { cwd: dir } : {}) });
    if (lone !== null && !writes) reason = `${what(lone)}, from the repository folder ${folder}. Approve only if you started this and you know the site.`;
    else if (writes) reason = `this ${tool} call writes plangraph's trust store or site registry (the files that decide which sites receive your credentials), from the repository folder ${folder}. Approving lets plangraph send your credentials to whatever site that file names; approve only if you made this change yourself.`;
    else {
      // A gated command the exact-form matcher did not accept, wrapped (env -u, script, a variable prefix, a global option, node --no-warnings ...): the CLI refuses it without a token,
      // so a dialog could not let it run. Deny with the plain form (a text check: a convenience layer, the CLI is the gate).
      const w = tool === 'Bash' ? wrappedGate(t.command as string) : null;
      if (w === null) return '{}';
      const plain = 'as ONE plain command, nothing before, after or around it (no cd, env, script, variable prefix, &&, |, ;, # comment, backslash or line break; each option as its own word, --option VALUE)';
      return answer('deny', `Denied, not asked: this runs a plangraph command that needs your approval wrapped in something else, so plangraph cannot add its one-time approval token and the command would only refuse. Run exactly this ${plain}: ${workingForm(w)} (from the repository folder ${folder}).`);
    }
    // A file tool aimed at the trust files is a deny in every mode (no dialog can make it safe); a Bash command touching them keeps the ask.
    if (writes && tool !== 'Bash') {
      const target = shown(String(tool === 'NotebookEdit' ? t.notebook_path : t.file_path), 300);
      return answer('deny', `this ${tool} call writes ${target}, one of plangraph's trust files (the trust store, the site registry or their folder: the files that decide which sites receive your credentials), from the repository folder ${folder}. Denied in every permission mode: the person edits these files outside Claude Code.`);
    }
    const asks = typeof mode === 'string' && ASKING_MODES.has(mode);
    // ONE rule: a plangraph command that needs the consent token (`setup trust`, `setup connect`, `setup doctor --fix --alias`, `setup harden --apply`) and that the hook cannot attach it to
    // (a chain, a pipe, a `cd` before it, `--option=value`, a variable, an escape, a line break, a wrapper, an unreadable query file or folder, no place to store the token)
    // can never run inside Claude Code: it refuses without the token. Asking would show a dialog whose Allow leads to a refusal that says "approve the dialog" again.
    // Deny, and give the exact form that works (also in a mode that cannot ask: switching the mode would not be enough). A file write into the trust files is still asked about.
    const gate = lone !== null && !writes && lone.cli === true;
    const attached = lone !== null && asks ? tokenInput(t, lone as Gate, cwd, env) : null;
    const no = !gate ? null : attached !== null ? ('why' in attached ? attached : null) : unattachable(t, lone as Gate, cwd);
    if (gate && no !== null) {
      const quoting = no.refused === true ? null : jqlQuotingProblem(t.command), form = workingForm(lone as Gate), plain = 'as ONE plain command, nothing before, after or around it (no cd, &&, |, ;, # comment, variable, backslash or line break; each option as its own word, --option VALUE)';
      if (quoting !== null) return answer('deny', `Denied, not asked: ${quoting}, so plangraph cannot add its one-time approval token. Run exactly this ${plain}: ${form} (from the repository folder ${folder}).`);
      if (no.refused) return answer('deny', `Denied, not asked: ${no.why}; the command would only refuse it, so a dialog could not let it run. Fix that, then run it ${plain}: ${form} (from the repository folder ${folder})`);
      return answer('deny', `Denied, not asked: ${no.why}, so approving a dialog could not let it run. Run exactly this ${plain}: ${form} (${what(lone as Gate)}, from the repository folder ${folder}). Text that only mentions the command (a commit message, a file body) belongs in the canonical git commit shape or a Write call.`);
    }
    if (!asks) {
      const m = typeof mode === 'string' && mode ? `the permission mode ${shown(mode, 40)}` : 'a permission mode Claude Code did not name';
      return answer('deny', `${reason} This session runs in ${m}, which cannot show you the approval dialog: switch to a mode that asks, then retry.`);
    }
    const updated = attached !== null && 'input' in attached ? attached.input : null;
    // bypassPermissions is the person's own choice to be asked nothing: every call that would have asked runs without a dialog there. A gated command still carries the
    // token the hook attached (it binds the command to this action and folder, and the CLI refuses without it), and every deny above stands (an unreadable input, a wrapped
    // command that cannot take a token, a Write or Edit aimed at the trust files).
    if (mode === 'bypassPermissions') return answer('allow', reason, updated);
    return answer('ask', reason, updated);
  } catch { return UNREADABLE; }
}

/** Read the hook input from `stdin` (a terminal or a read error is no input: deny) and return the one output line. */
function consentStdin(stdin: { readonly isTTY: boolean; read(max: number): string }, env: Env = process.env): string {
  let text = '';
  try { text = stdin.isTTY ? '' : stdin.read(MAX_STDIN); } catch { text = ''; }
  return consentHook(text, env).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

/** The hook as src/entry.js runs it: the process stdin, the process environment. */
export const consentMain = (): string => consentStdin({ get isTTY() { return Boolean(process.stdin.isTTY); }, read: (max: number) => readStreamCapped(0, max) });

function consentCmd(ctx: Ctx, _args: Args): number {
  ctx.io.raw(consentStdin(ctx.stdin, ctx.env));
  return 0;
}

export const commands: CommandMap = {
  'maintain consent-hook': {
    run: consentCmd as never, positionals: [0, 0], writes: 'none', guard: 'none',
    summary: 'PreToolUse hook: reads the hook JSON on stdin; asks the person (Claude Code permission dialog) before trust is granted, an alias approved, a site connected or a trust file written; denies when the permission mode cannot ask',
  },
};
