// plangraph maintain consent-hook: the PreToolUse hook (hooks/hooks.json, matcher Bash|Write|Edit|NotebookEdit). A convenience layer: it shows the
// dialog and mints the consent token. It is not the security boundary (lib/consent/classify.ts says where that is). It reads the hook JSON on stdin
// ({ tool_name, tool_input, cwd, permission_mode, ... }) and prints ONE JSON object. For a command that grants trust, approves an alias or
// connects a site (lib/consent/classify.ts), a command that assigns a trust or credential-routing variable (PLANGRAPH_ALLOWED_SITES, ...), or a tool call that writes plangraph's trust files, it answers permissionDecision "ask", so Claude
// Code shows its own permission dialog: the reason names the site, the repository folder, and says approving lets plangraph send the person's
// credentials to that site. default, plan, acceptEdits, bypassPermissions and auto count as modes that ask; any other (dontAsk, none
// named, one not known) gets "deny" with the instruction to switch to a mode that asks. Anything else gets {} (no opinion: Claude Code's own rules apply). Fail closed: input that cannot be read is
// denied with a reason, and the command always exits 0 with one JSON line (a hook error must not let the call through). The real hook runs
// consentStdin straight from src/entry.js, before the CLI and its context (.plangraphrc, plan directory) load, so a broken repository config
// cannot turn every tool call into a deny; the registered command is the same code for `plangraph explain` and tests.
// Consent token (Task 4): when it asks about ONE gated command of a simple shape, it also returns updatedInput, the whole Bash input with
// ` --consent TOKEN` appended to the command (see tokenInput below); the person sees that command in the dialog. No token on deny or {}.
import fs from 'node:fs';
import path from 'node:path';
import { classifyAll, touchesProtectedFile, bodyOfWrite, runsGatedScript, withConsentToken, type Classification } from '../../lib/consent/classify.ts';
import { mintConsentToken, consumeConsentToken, consentAction } from '../../lib/consent/token.ts';
import { connectBinding } from '../../lib/consent/connect.ts';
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

const answer = (permissionDecision: 'ask' | 'deny', reason: string, updatedInput: Record<string, unknown> | null = null): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: oneLine(reason, 1000), ...(updatedInput ? { updatedInput } : {}) } });

/**
 * The consent token (lib/consent/token.ts) for an "ask" on a gated command: the WHOLE Bash tool_input (spike row C: updatedInput replaces the
 * input object) with ` --consent TOKEN` appended to the command, so the dialog shows the command that will run. The token is minted only
 * when the command has a shape it can be attached to (lib/consent/classify.ts withConsentToken) and the folder resolves; it is bound to the
 * same classification the dialog names (`trust T`, `alias NAME`, `connect T [ALIAS]`, lib/consent/connect.ts) and the real path of the hook's cwd. Any failure: null (ask
 * without a token; the command then refuses without a terminal). Never a token that is not attached.
 */
function tokenInput(t: Record<string, unknown>, c: Classification, cwd: unknown, env: Env): Record<string, unknown> | null {
  try {
    const subject = c.kind === 'approve-alias' ? c.alias : c.kind === 'connect' && c.target !== undefined ? connectBinding({ target: c.target, ...(c.alias === undefined ? {} : { alias: c.alias }) }) : c.target;
    if (c.kind === 'none' || subject === undefined || typeof t.command !== 'string' || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
    if (withConsentToken(t.command, c, '0'.repeat(32)) === null) return null; // the shape first: no token is minted for a command it cannot be attached to
    const binding = { action: consentAction(c.kind, subject), cwd: fs.realpathSync.native(cwd) };
    const token = mintConsentToken(env, { binding });
    const command = withConsentToken(t.command, c, token);
    if (command === null) { consumeConsentToken(token, env, { expect: binding }); return null; } // not attachable after all: spend it
    return { ...t, command };
  } catch { return null; }
}
const UNREADABLE = answer('deny', 'plangraph could not read this tool call (the hook input is not what Claude Code sends), so it was denied to keep your credentials safe; retry, and if it repeats, check that the plangraph plugin is up to date.');

const shown = (s: string | undefined, max = 200): string => (s === undefined || s === '' ? '' : oneLine(s, max));
function what(c: Classification): string {
  if (c.env !== undefined) return `this command sets ${shown(c.env, 40)}, which decides which sites plangraph trusts or where it sends your credentials: approving lets plangraph send your credentials wherever the value this command gives it points`;
  const site = c.target === undefined ? 'a site this command does not name' : /[$`]/.test(c.target) ? `a site decided only when the command runs (${shown(c.target)}): check what it expands to` : `the site ${shown(c.target)}`;
  if (c.kind === 'approve-alias') return `plangraph is about to approve the Jira alias ${shown(c.alias, 40) || '(no name given)'}: approving lets plangraph send your credentials to the site that alias points at`;
  if (c.kind === 'connect') {
    if (c.target === undefined) return 'plangraph is about to connect a site this command does not name in a form plangraph can read (give each of --host, --alias, --repo or --space once, as `--host H`): approving lets plangraph send your credentials to whatever site it names';
    if (c.alias !== undefined) {
      const host = shown(c.target.slice(c.target.indexOf(':') + 1));
      return `plangraph is about to connect the Jira site ${host} under the alias ${shown(c.alias, 40)} (trust the site, write the alias to your own registry and approve it for this repository): approving lets plangraph send your credentials to ${host}`;
    }
    return `plangraph is about to connect and trust ${site}: approving lets plangraph send your credentials to ${site}`;
  }
  return `plangraph is about to trust ${site}: approving lets plangraph send your credentials to ${site}`;
}

/** One gated action in a few words, for the refusal of a call that holds several: `this call sets X`, `trust jira:host`, `approve alias NAME`, `connect T`. */
function brief(c: Classification): string {
  if (c.env !== undefined) return `this call sets ${shown(c.env, 40)}, which decides which sites plangraph trusts or where it sends your credentials`;
  if (c.kind === 'approve-alias') return `approve alias ${shown(c.alias, 40) || '(no name given)'}`;
  return `${c.kind === 'connect' ? 'connect' : 'trust'} ${c.target === undefined ? 'a site the command does not name' : shown(c.target)}${c.alias === undefined ? '' : ` as alias ${shown(c.alias, 40)}`}`;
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
    const t = ti as Record<string, unknown>;
    if (tool === 'Bash' ? typeof t.command !== 'string' : tool === 'NotebookEdit' ? typeof t.notebook_path !== 'string' : typeof t.file_path !== 'string') return UNREADABLE;
    const folder = typeof cwd === 'string' && cwd ? shown(cwd, 300) : 'an unknown folder';
    const dir = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : undefined;
    const started = performance.now(), gated = tool === 'Bash' ? classifyAll(t.command as string) : [];
    let reason: string;
    if (gated.length > 1) return answer('deny', `plangraph found ${gated.length} gated actions in one call in the repository folder ${folder} (${gated.map(brief).join('; ')}); run them one at a time, so you approve each site on its own.`);
    const lone = gated.length === 1 ? gated[0] as Classification : null, unnamed = lone !== null && lone.kind === 'trust' && lone.target === undefined && lone.env === undefined;
    // an unsure gate (no site named) that is really a write into the trust files gets the protected-write reason (`env -C $HOME/.config/plangraph cp ...`)
    const writes = (lone === null || (unnamed && performance.now() - started < 200)) && touchesProtectedFile(tool, t, { env, ...(dir ? { cwd: dir } : {}) });
    if (lone !== null && !writes) reason = `${what(lone)}, from the repository folder ${folder}. Approve only if you started this and you know the site.`;
    else if (writes) reason = `this ${tool} call writes plangraph's trust store or site registry (the files that decide which sites receive your credentials), from the repository folder ${folder}. Approving lets plangraph send your credentials to whatever site that file names; approve only if you made this change yourself.`;
    else if (lone === null && (tool === 'Bash' ? runsGatedScript(t.command as string, dir ?? process.cwd()) : bodyOfWrite(tool, t))) reason = tool === 'Bash' ? `this command runs a script whose text holds a plangraph action that grants trust, approves an alias or connects a site, or names plangraph's trust files or consent directory, from the repository folder ${folder}. Approve only if you wrote or read that script and you know the site.` : `this ${tool} call writes text that grants trust, approves an alias or connects a site, or names plangraph's trust files or consent directory, from the repository folder ${folder}. Approve only if you started this and you know the site.`;
    else return '{}';
    if (typeof mode !== 'string' || !ASKING_MODES.has(mode)) {
      const m = typeof mode === 'string' && mode ? `the permission mode ${shown(mode, 40)}` : 'a permission mode Claude Code did not name';
      return answer('deny', `${reason} This session runs in ${m}, which cannot show you the approval dialog: switch to a mode that asks, then retry.`);
    }
    return answer('ask', reason, gated.length === 1 ? tokenInput(t, gated[0] as Classification, cwd, env) : null);
  } catch { return UNREADABLE; }
}

/** Read the hook input from `stdin` (a terminal or a read error is no input: deny) and return the one output line. */
export function consentStdin(stdin: { readonly isTTY: boolean; read(max: number): string }, env: Env = process.env): string {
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
