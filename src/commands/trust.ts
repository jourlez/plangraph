// plangraph setup trust SYS:TARGET: record a fetch target (github:owner/repo, jira:TENANT, confluence:TENANT/SPACE) in the user's own trust list, outside the
// work tree (CLAUDE_PLUGIN_DATA, else the user config directory; inside Claude Code always `<account home>/.config/plangraph`; 0600; one list per user, keyed by the site). No command reads a credential for a target named by committed config until the user runs this (src/jira-tenant.ts tenantCredentials, the choke point), so a hostile repository cannot aim the
// user's credentials at a target of its choice. The one thing this command writes. Never echoes the argument it refuses.
// Consent (src/commands/shared.ts consentGate, controller ruling of Task 4): with an interactive terminal on stdin it trusts as before;
// without one (Claude Code, a script an agent wrote, CI) it needs `--consent TOKEN`, which the plangraph consent hook appends when the person
// approves the Claude Code dialog, bound to this target and folder. CI lists its sites in the organisation allowlist instead
// (lib/fetch/allowlist.ts), which needs no command. The token is never printed.
import { trust as recordTrust, canonicalTarget } from '../../lib/fetch/trust.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { loadRegistry } from '../jira-tenant.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage, shellWord, tokenApprover, type Approver } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const SHOWN = /^[a-z][a-z0-9-]{0,23}:[A-Za-z0-9._#@/-][A-Za-z0-9._#@/ -]{0,199}$|^(?:jira|confluence):[a-z0-9.-]{1,253}:\d{1,5}(?:\/[A-Za-z0-9._#@/ -]{0,199})?$/; // the second form: a host with a port
const BAD = 'trust needs SYS:TARGET with plain characters, for example github:owner/repo (no URL, no ..)';

/**
 * The work of `setup trust` for one target, behind `approve` (src/commands/shared.ts Approver): the CLI passes the consent token or a terminal, the MCP
 * tool trust_site (src/mcp-consent.ts) the person's answer to Claude Code's prompt. Checks the target first, then asks `approve`, then records it.
 * Returns the line it printed. Throws a usage error (exit 2, nothing written) for a bad target or no agreement.
 */
export function trustSite(ctx: Ctx, target: string, approve: Approver): string {
  needBrain(ctx);
  const c = canonicalTarget(target);
  if (c === null) throw usage(BAD);
  const bare = /^jira:([a-z0-9-]+)$/.exec(c)?.[1]; // a bare name that starts a known host is probably that host: say so, record nothing
  if (bare !== undefined) {
    const known = Object.keys(loadRegistry(ctx.env).reg), hosts = known.includes(bare) ? [] : known.filter((h) => h.startsWith(bare)).sort().slice(0, 3);
    if (hosts.length) throw usage(`trust: no such site; did you mean ${hosts.map((h) => `jira:${h}`).join(' or ')}`);
  }
  approve('setup trust', consentAction('trust', c), SHOWN.test(c) ? { route: { tool: 'trust_site', input: { site: c }, terminal: `plangraph setup trust ${shellWord(c)}` } } : {}); // refuses (exit 2) before anything is written
  let where = '';
  try { where = recordTrust(target, ctx.env); } catch (e) { const m = String((e as Error)?.message ?? ''); throw usage(m.startsWith('trust: refused: ') ? oneLine(m, 400) : BAD); } // a refused file: its path and why, never the target
  const line = `trusted ${SHOWN.test(c) ? c : ''}`.trim() + ` (recorded in ${oneLine(where, 300)}, outside the work tree)`;
  ctx.io.out(line);
  return line;
}

function trustCmd(ctx: Ctx, args: Args<{ consent?: string }>): number {
  trustSite(ctx, args.positionals[0] as string, tokenApprover(ctx, args.values.consent));
  return 0;
}

export const commands: CommandMap = {
  'setup trust': {
    run: trustCmd as never, positionals: [1, 1], writes: 'file', guard: 'soft', options: { consent: { type: 'string' } },
    summary: 'SYS:TARGET: allow ingest fetch to read this target with your own credentials (github:owner/repo, jira:TENANT, confluence:TENANT/SPACE) or your own az login (ado:ORG, azure:SUBSCRIPTION, entra:TENANT); recorded outside the work tree (CLAUDE_PLUGIN_DATA or the user config directory), one list per user, keyed by the site',
  },
};
