// The approval tools of the plangraph MCP server: the gated actions (trust a site, connect a site, approve a Jira alias, make the workspace graph
// repository, apply the hardening block) as MCP tools whose definition carries `_meta["anthropic/requiresUserInteraction"]: true`. Claude Code
// documents what that flag does (https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool, read 2026-12-16):
//   "Claude Code shows that tool's permission prompt on every call Claude makes, even in `acceptEdits`, `auto`, and `bypassPermissions` permission
//    modes, and doesn't offer a "don't ask again" option for it. Allow rules that match the tool don't skip the prompt either. In `dontAsk` mode, or a
//    `-p` run with nothing to answer the prompt, Claude Code denies the call instead." "The value must be the JSON Boolean `true`".
// and https://code.claude.com/docs/en/hooks: "a hook can't skip its approval prompt with "allow", with or without updatedInput"; permissions: "a mod's
// `tool.check` approval doesn't skip the prompt" (v2.1.292 or later; plugin.json asks for 2.1.329). So the prompt on the call is the consent: no token
// file, no hook. The input of each tool names exactly what is granted (the canonical site, the repository folder, the alias, the settings file), so
// the prompt shows the grant; whether the prompt displays the input was NOT verified here (docs/INTEGRATIONS.md, Verify the MCP approval tools).
// The server is a local stdio server, and "local MCP servers run outside the sandbox, with the same access you have"
// (https://code.claude.com/docs/en/sandboxing): it performs the action itself, in process, where the Bash sandbox would stop the CLI's token claim.
// What it runs: the same functions as the CLI (src/commands/trust.ts trustSite, connect.ts connectSite, plan.ts approveAliasHere and init, harden.ts
// applyHardening), with promptApprover (src/commands/shared.ts) in place of the consent token: the command recomputes its action from its own parsed
// input and must reach the action this file computed from the tool input, or it refuses. Every input is re-validated here first: unknown or missing
// fields, a non-string, a control character, an over-long value, a site that is not one canonical target (no wildcard, URL or path), a folder that is
// not the repository this server serves (no `..`, no other directory), a settings file other than the one `setup harden --apply` writes. A refusal is
// a tool error (isError) with a fixed message that never repeats the value. The result text is the command's own output; no tool returns a secret
// (credentials are never read here: Jira takes the NAMES of environment variables).
// Served when PLANGRAPH_CONSENT_TOOLS is `on` (the plugin's mcp/servers.json sets it), whatever the read-only option `mcp` says; a server started by
// hand without it lists no approval tool, as before.
import fs from 'node:fs';
import path from 'node:path';
import { makeContext } from './context.ts';
import { formatGuard } from './cli.ts';
import { errorLines, PlangraphError } from './errors.ts';
import { guardOutput, sanitizeText } from '../lib/sanitize.ts';
import { canonicalTarget } from '../lib/fetch/trust.ts';
import { consentAction } from '../lib/consent/token.ts';
import { connectBinding, connectSubject } from '../lib/consent/connect.ts';
import { isAliasName } from '../lib/jira/registry.ts';
import { promptApprover } from './commands/shared.ts';
import { trustSite, commands as trustCommands } from './commands/trust.ts';
import { connectSite, commands as connectCommands, type One } from './commands/connect.ts';
import { approveAliasHere, init } from './commands/plan.ts';
import { applyHardening, hardenSettingsFile, commands as hardenCommands } from './commands/harden.ts';
import type { Ctx } from './context.ts';

type Env = Record<string, string | undefined>;
/** The flag of https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool: the JSON Boolean true, in the tools/list entry. */
export const REQUIRES_USER_INTERACTION = 'anthropic/requiresUserInteraction';
const META = Object.freeze({ [REQUIRES_USER_INTERACTION]: true });
const ANN = Object.freeze({ readOnlyHint: false, destructiveHint: false });
const STR = Object.freeze({ type: 'string' });
const FOLDER = Object.freeze({ type: 'string', description: 'Absolute path of this repository' });
const ASKS = ' Asks the person on every call.';
/** The approval tools, in tools/list order. Descriptions are short: with tool search (the Claude Code default) only the names load up front. */
export const CONSENT_TOOLS = Object.freeze([
  { name: 'trust_site', description: `Trust a site: plangraph may send your credentials to it (Azure sources: read it with your az login). site: jira:HOST, confluence:HOST/SPACE, github:OWNER/REPO, ado:ORG, azure:GUID or entra:GUID.${ASKS}`,
    inputSchema: { type: 'object', properties: { site: STR }, required: ['site'], additionalProperties: false }, annotations: ANN, _meta: META },
  { name: 'connect_site', description: `Trust a site and connect it to the repository in folder. jira: alias and jql (kept in your own registry; email_env and token_env are variable NAMES, never secrets).${ASKS}`,
    inputSchema: { type: 'object', properties: { site: STR, folder: FOLDER, alias: STR, jql: STR, email_env: STR, token_env: STR }, required: ['site', 'folder'], additionalProperties: false }, annotations: ANN, _meta: META },
  { name: 'approve_alias', description: `Approve a Jira alias of your registry for the repository in folder (its fetch may use the alias's credentials).${ASKS}`,
    inputSchema: { type: 'object', properties: { alias: STR, folder: FOLDER }, required: ['alias', 'folder'], additionalProperties: false }, annotations: ANN, _meta: META },
  { name: 'init_workspace', description: `Make folder/.plangraph its own private git repository (git init; commits graph changes, never pushes).${ASKS}`,
    inputSchema: { type: 'object', properties: { folder: FOLDER }, required: ['folder'], additionalProperties: false }, annotations: ANN, _meta: META },
  { name: 'apply_hardening', description: `Merge plangraph's hardening block into settings_file (your ~/.claude/settings.json), keeping a backup.${ASKS}`,
    inputSchema: { type: 'object', properties: { settings_file: STR }, required: ['settings_file'], additionalProperties: false }, annotations: ANN, _meta: META },
].map((t) => Object.freeze(t)));
export const CONSENT_NAMES: ReadonlySet<string> = new Set(CONSENT_TOOLS.map((t) => t.name));
/** Appended to the server instructions when the approval tools are served (search keywords first). */
export const CONSENT_NOTE = 'Consent: trust a site, connect Jira, GitHub, Confluence or Azure, approve an alias, workspace repository, hardening: use trust_site, connect_site, approve_alias, init_workspace, apply_hardening (each asks the person) instead of the plangraph setup commands.';

/** Are the approval tools served? Only the value `on` of PLANGRAPH_CONSENT_TOOLS (mcp/servers.json sets it for the plugin). */
export const consentToolsOn = (env: Env): boolean => String(env.PLANGRAPH_CONSENT_TOOLS ?? '').trim().toLowerCase() === 'on';

const MAX_INPUT = 8 * 1024; // the JSON of one call's arguments
const LIMITS: Readonly<Record<string, number>> = Object.freeze({ site: 300, folder: 4096, alias: 32, jql: 2000, email_env: 64, token_env: 64, settings_file: 4096 });
const CONTROL = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const SYSTEMS = Object.freeze(['jira', 'confluence', 'github', 'ado', 'azure', 'entra']);
// What follows the system: one plain host (a port other than 443 allowed) for jira, a host and one space for confluence, OWNER/REPO for github; the
// Azure forms are canonicalTarget's own (lib/fetch/trust.ts ADO_ORG_RE, GUID_RE). No path, query or second segment anywhere.
const HOST = '[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\\d{1,5})?';
const SHAPES: Readonly<Record<string, RegExp>> = Object.freeze({ jira: new RegExp(`^${HOST}$`), confluence: new RegExp(`^${HOST}/[A-Za-z0-9_-]{1,64}$`), github: /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/, ado: /^[A-Za-z0-9-]{1,50}$/, azure: /^[0-9a-f-]{36}$/, entra: /^[0-9a-f-]{36}$/ });
const SHAPE_NAMES: Readonly<Record<string, string>> = Object.freeze({ jira: 'HOST', confluence: 'HOST/SPACE', github: 'OWNER/REPO', ado: 'ORG', azure: 'GUID', entra: 'GUID' });

/** A refused request: a fixed message that never repeats the value. */
class ConsentInputError extends Error {}
const refuse = (m: string): never => { throw new ConsentInputError(m); };

/** The string fields of a call, each checked: only the tool's properties, the required ones present, strings of bounded length with no control character. */
function fields(name: string, args: Record<string, unknown>): Record<string, string> {
  const tool = CONSENT_TOOLS.find((t) => t.name === name) ?? refuse('unknown tool');
  let size = 0;
  try { size = JSON.stringify(args).length; } catch { refuse('the arguments are not plain JSON'); }
  if (size > MAX_INPUT) refuse(`the arguments are larger than ${MAX_INPUT} characters`);
  const props = Object.keys(tool.inputSchema.properties);
  const out: Record<string, string> = {};
  for (const k of Object.keys(args)) {
    if (!props.includes(k)) refuse(`unknown argument (allowed: ${props.join(', ')})`);
    const v = args[k], max = LIMITS[k] ?? 0;
    if (typeof v !== 'string') refuse(`${k} must be a string`);
    const s = v as string;
    if (s === '' || s.length > max) refuse(`${k} must be 1 to ${max} characters`);
    if (CONTROL.test(s)) refuse(`${k} must not hold a control character or a line break`);
    out[k] = s;
  }
  for (const k of tool.inputSchema.required) if (!Object.hasOwn(out, k)) refuse(`${k} is required`);
  return out;
}

/** One canonical trust target of a known system: no wildcard, URL, space, `..`, path beyond the system's own shape; exactly the canonical spelling, so the prompt shows what is recorded. */
function siteOf(site: string): { sys: string; rest: string } {
  const i = site.indexOf(':'), sys = i > 0 ? site.slice(0, i) : '', rest = i > 0 ? site.slice(i + 1) : '';
  if (!SYSTEMS.includes(sys)) refuse(`site must start with one of ${SYSTEMS.map((s) => `${s}:`).join(', ')}`);
  if (/[*?[\]{}\s\\]|:\/\//.test(site) || rest === '') refuse('site must name one target: no wildcard, URL, space or backslash');
  if (canonicalTarget(site) !== site) refuse('site must be one target in its canonical form (a plain host in lower case, no trailing dot, no :443; github:OWNER/REPO; a GUID in lower case)');
  if (!(SHAPES[sys] as RegExp).test(rest)) refuse(`site must be ${sys}:${SHAPE_NAMES[sys]}`);
  return { sys, rest };
}

/** The folder must be the repository this server serves, given as its absolute, normalized path (no `..`, no trailing separator). */
function checkFolder(folder: string, ctx: Ctx): void {
  if (!path.isAbsolute(folder) || path.resolve(folder) !== folder) refuse(`folder must be the absolute path of this repository, ${ctx.root} (the git root: not a sub-folder, not the session folder)`);
  let a = '', b = '';
  try { a = fs.realpathSync.native(folder); b = fs.realpathSync.native(ctx.root); } catch { refuse(`folder must be the absolute path of this repository, ${ctx.root} (the git root: not a sub-folder, not the session folder)`); }
  if (a !== b) refuse(`folder must be the absolute path of this repository, ${ctx.root} (the git root: not a sub-folder, not the session folder)`);
}

/** The connect options of a canonical site (the reverse of lib/consent/connect.ts connectSubject), checked to give back exactly that site. */
function connectOptions(site: string, f: Record<string, string>): { kind: string; v: One; action: string } {
  const { sys, rest } = siteOf(site);
  const v: One = {};
  if (sys === 'jira') {
    if (f.alias === undefined || f.jql === undefined) refuse('connect_site for jira: needs alias and jql');
    if ((f.email_env === undefined) !== (f.token_env === undefined)) refuse('email_env and token_env go together');
    Object.assign(v, { host: rest, alias: f.alias, jql: f.jql }, f.email_env === undefined ? {} : { 'email-env': f.email_env, 'token-env': f.token_env });
  } else {
    if (f.alias !== undefined || f.jql !== undefined || f.email_env !== undefined || f.token_env !== undefined) refuse(`connect_site for ${sys}: takes only site and folder`);
    if (sys === 'github') v.repo = rest;
    else if (sys === 'confluence') { const k = rest.lastIndexOf('/'); if (k <= 0) refuse('connect_site for confluence: site is confluence:HOST/SPACE'); v.host = rest.slice(0, k); v.space = rest.slice(k + 1); }
    else if (sys === 'ado') v.org = rest;
    else if (sys === 'azure') v.subscription = rest;
    else v.tenant = rest;
  }
  if (sys === 'jira' && !isAliasName(f.alias)) refuse('alias must be an alias name (^[a-z][a-z0-9_-]{0,31}$)');
  const s = connectSubject(sys, { host: v.host, alias: v.alias, repo: v.repo, space: v.space, jql: v.jql, org: v.org, subscription: v.subscription, tenant: v.tenant });
  if (s === null || s.target !== site) refuse('site must be one target in its canonical form');
  return { kind: sys, v, action: consentAction('connect', connectBinding(s as NonNullable<typeof s>)) };
}

/** The directory the approval tools serve: PLANGRAPH_PROJECT_DIR (mcp/servers.json passes ${CLAUDE_PROJECT_DIR}) when it is an absolute directory, else `cwd`. Unlike the read tools, no plan is needed (init_workspace makes one). */
export function consentBase(env: Env, cwd: string): string {
  const p = String(env.PLANGRAPH_PROJECT_DIR ?? '').trim();
  try { if (p !== '' && path.isAbsolute(p) && fs.statSync(p).isDirectory()) return p; } catch { /* not there: the working directory */ }
  return cwd;
}

type Reply = { content: Array<{ type: 'text'; text: string }>; isError: boolean };
const MAX_TEXT = 64 * 1024;
const text = (lines: string[], isError: boolean): Reply => ({ content: [{ type: 'text', text: guardOutput(sanitizeText(lines.join('\n'), { max: MAX_TEXT })) }], isError });

/**
 * One call of an approval tool: validate the input, build the context of the served repository (no stdin: the protocol owns it), then run the CLI's own
 * function with promptApprover. Never throws: a refused input or a failed action is a tool error result.
 */
export async function callConsentTool(name: string, args: Record<string, unknown>, host: { env: Env; cwd: string }): Promise<Reply> {
  const out: string[] = [], err: string[] = [];
  let ctx: ReturnType<typeof makeContext> | undefined;
  try {
    const f = fields(name, args);
    ctx = makeContext({ cwd: consentBase(host.env, host.cwd), env: host.env, stdin: { isTTY: false, read: () => '' }, io: { out: (l: string) => { out.push(String(l)); }, err: (l: string) => { err.push(String(l)); } } });
    const c = ctx as Ctx;
    if (f.folder !== undefined) checkFolder(f.folder, c);
    if (name === 'trust_site') {
      siteOf(f.site as string);
      formatGuard(c, trustCommands['setup trust'] as never, {});
      trustSite(c, f.site as string, promptApprover(c, consentAction('trust', f.site as string)));
    } else if (name === 'connect_site') {
      const o = connectOptions(f.site as string, f);
      formatGuard(c, connectCommands['setup connect'] as never, {});
      await connectSite(c, o.kind, o.v, promptApprover(c, o.action));
    } else if (name === 'approve_alias') {
      if (!isAliasName(f.alias)) refuse('alias must be an alias name (^[a-z][a-z0-9_-]{0,31}$)');
      await approveAliasHere(c, f.alias as string, promptApprover(c, consentAction('approve-alias', f.alias as string)));
    } else if (name === 'init_workspace') {
      await init(c, { positionals: [], values: { workspace: true } });
    } else {
      let want = '';
      try { want = hardenSettingsFile(c); } catch (e) { throw e instanceof PlangraphError ? e : new ConsentInputError('the settings file cannot be named here'); }
      if (f.settings_file !== want) refuse(`settings_file must be ${want}, the one file this tool writes`);
      formatGuard(c, hardenCommands['setup harden'] as never, { apply: true });
      applyHardening(c, promptApprover(c, consentAction('harden', 'settings')));
    }
    return text([...out, ...err], false);
  } catch (e) {
    if (e instanceof ConsentInputError) return text([`invalid arguments: ${e.message}; nothing was written`], true);
    return text([...out, ...err, ...errorLines(e, { command: name, root: ctx?.root })], true);
  } finally { try { ctx?.[Symbol.dispose]?.(); } catch { /* best effort */ } }
}
