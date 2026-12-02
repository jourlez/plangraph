// plangraph maintain consent-hook: the PreToolUse hook (hooks/hooks.json, matcher Bash|Write|Edit|NotebookEdit). It reads the hook JSON on stdin
// ({ tool_name, tool_input, cwd, permission_mode, ... }) and prints ONE JSON object. For a command that grants trust, approves an alias or
// connects a site (lib/consent/classify.ts), or a tool call that writes plangraph's trust files, it answers permissionDecision "ask", so Claude
// Code shows its own permission dialog: the reason names the site, the repository folder, and says approving lets plangraph send the person's
// credentials to that site. Only default, plan and acceptEdits count as modes that ask; any other (auto, dontAsk, bypassPermissions, none
// named, one not known) gets "deny" with the instruction to switch to a mode that asks. Anything else gets {} (no opinion: Claude Code's own rules apply). Fail closed: input that cannot be read is
// denied with a reason, and the command always exits 0 with one JSON line (a hook error must not let the call through). The real hook runs
// consentStdin straight from src/entry.js, before the CLI and its context (.plangraphrc, plan directory) load, so a broken repository config
// cannot turn every tool call into a deny; the registered command is the same code for `plangraph explain` and tests.
import { classifyAll, touchesProtectedFile, type Classification } from '../../lib/consent/classify.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { readStreamCapped } from '../../lib/jsonl.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Env = Readonly<Record<string, string | undefined>>;
const MAX_STDIN = 32 * 1024 * 1024; // a Write carries the whole file content
// Only modes where a person sees the dialog. In auto mode a classifier, not a person, may approve; dontAsk never asks; bypassPermissions skips asking.
const ASKING_MODES = new Set(['default', 'plan', 'acceptEdits']);
const GATED_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const answer = (permissionDecision: 'ask' | 'deny', reason: string): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: oneLine(reason, 1000) } });
const UNREADABLE = answer('deny', 'plangraph could not read this tool call (the hook input is not what Claude Code sends), so it was denied to keep your credentials safe; retry, and if it repeats, check that the plangraph plugin is up to date.');

const shown = (s: string | undefined, max = 200): string => (s === undefined || s === '' ? '' : oneLine(s, max));
function what(c: Classification): string {
  const site = c.target === undefined ? 'a site this command does not name' : /[$`]/.test(c.target) ? `a site decided only when the command runs (${shown(c.target)}): check what it expands to` : `the site ${shown(c.target)}`;
  if (c.kind === 'approve-alias') return `plangraph is about to approve the Jira alias ${shown(c.alias, 40) || '(no name given)'}: approving lets plangraph send your credentials to the site that alias points at`;
  if (c.kind === 'connect') return `plangraph is about to connect ${site}: approving lets plangraph send your credentials to ${site}`;
  return `plangraph is about to trust ${site}: approving lets plangraph send your credentials to ${site}`;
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
    const gated = tool === 'Bash' ? classifyAll(t.command as string) : [];
    let reason: string;
    if (gated.length > 1) return answer('deny', `plangraph found ${gated.length} trust, alias or connect commands in one call in the repository folder ${folder}; run them one at a time, so you approve each site on its own.`);
    if (gated.length === 1) reason = `${what(gated[0] as Classification)}, from the repository folder ${folder}. Approve only if you started this and you know the site.`;
    else if (touchesProtectedFile(tool, t, { env, ...(dir ? { cwd: dir } : {}) })) reason = `this ${tool} call writes plangraph's trust store or site registry (the files that decide which sites receive your credentials), from the repository folder ${folder}. Approving lets plangraph send your credentials to whatever site that file names; approve only if you made this change yourself.`;
    else return '{}';
    if (typeof mode !== 'string' || !ASKING_MODES.has(mode)) {
      const m = typeof mode === 'string' && mode ? `the permission mode ${shown(mode, 40)}` : 'a permission mode Claude Code did not name';
      return answer('deny', `${reason} This session runs in ${m}, which cannot show you the approval dialog: switch to a mode that asks, then retry.`);
    }
    return answer('ask', reason);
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
