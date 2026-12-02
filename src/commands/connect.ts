// plangraph setup connect jira --host H --jql Q --alias NAME [--email-env E --token-env T]: connect a tracker in one gated step, with no host
// in the repository. Also `setup connect github --repo OWNER/NAME` and `setup connect confluence --host H --space ID`, which only trust the
// target (they have no registry entry; the command says so).
// Order, all or nothing: (1) validate everything, reading only (kind, host, alias, query, credential NAMES, the registry, the committed
// config, the git repository); (2) the consent gate (src/commands/shared.ts consentGate), bound to `connect <canonical target> [ALIAS]`
// (lib/consent/connect.ts, the same subject the consent hook binds); (3) trust the site (lib/fetch/trust.ts); for Jira then (4) write the
// alias to the user's own registry (src/jira-tenant.ts writeAliasEntry: host, query and credential names, never a secret), (5) approve the
// alias for this repository (approveAlias, the path of `setup doctor --fix --alias`), (6) rewrite the committed `jira` block to
// `{ "tenant": "NAME" }` only, dropping any host and query. When a step fails, the earlier ones are undone (the trust file and the registry
// are put back as they were), so a failed connect leaves no trust, no registry entry and no config change.
// Credentials: only the NAMES of environment variables are accepted (`ingest fetch` reads the secret from them at run time); a value that
// looks like a token is refused and never echoed. The output names what was written by path; it never prints a credential or the token.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { readConfig } from '../../lib/model.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { trust as recordTrust, trustFile } from '../../lib/fetch/trust.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { CONNECT_KINDS, connectBinding, connectSubject } from '../../lib/consent/connect.ts';
import type { ConnectSubject } from '../../lib/consent/connect.ts';
import { approveAlias, isEnvName, prepareAliasEntry, registryFile, repoKey, writeAliasEntry } from '../jira-tenant.ts';
type AliasEntry = Parameters<typeof writeAliasEntry>[1];
import { PlangraphError } from '../errors.ts';
import { consentGate, dataError, needBrain, precheckTargets, usage, writeState } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Opts = { host?: string; alias?: string; jql?: string; 'email-env'?: string; 'token-env'?: string; repo?: string; space?: string; consent?: string };
const ALLOWED: Record<string, readonly string[]> = { jira: ['host', 'alias', 'jql', 'email-env', 'token-env'], github: ['repo'], confluence: ['host', 'space'] };
const SHAPE: Record<string, string> = {
  jira: 'connect jira needs --host H (a plain host such as acme.atlassian.net, no URL) and --alias NAME (^[a-z][a-z0-9_-]{0,31}$)',
  github: 'connect github needs --repo OWNER/NAME',
  confluence: 'connect confluence needs --host H (a plain host, no URL) and --space ID (the numeric space id)',
};
// Known token prefixes (Atlassian, GitHub, GitLab, Slack) and long mixed-case strings with digits: a secret pasted where a NAME belongs.
const TOKEN_PREFIX = /^(?:ATATT|ATCTT|ATBB|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat|xox[abprs])/i;
const looksSecret = (s: string): boolean => TOKEN_PREFIX.test(s) || (s.length >= 20 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s));
const MAX_JQL = 2000; // the registry keeps a field of at most 2000 characters (lib/jira/registry.ts)

/** The text of a file as it is now (null when there is none), read without following a symlink: what a rollback puts back. */
function snapshot(file: string): string | null {
  try { return readCapped(file, 1024 * 1024, { follow: false }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
/** Put `file` back as `before` was (null: remove it). Best effort: a rollback never hides the error that caused it. */
function restore(file: string, before: string | null): void {
  try { if (before === null) fs.rmSync(file, { force: true }); else writeAtomicSafe(file, before, { mode: 0o600 }); } catch { /* best effort */ }
}

interface JiraPlan { alias: string; entry: AliasEntry; key: string; cfgFile: string; cfgText: string | null }
/** Every check of the Jira steps, before consent and before any write. Never echoes a value it refuses. */
function planJira(ctx: Ctx, v: Opts, s: ConnectSubject): JiraPlan {
  const alias = s.alias as string, host = s.target.slice('jira:'.length); // connectSubject gives jira an alias
  const jql = typeof v.jql === 'string' ? v.jql.trim() : '';
  if (!jql) throw usage('connect jira needs --jql QUERY (a JQL filter such as "project = ABC"); the query is kept in your own registry, not in the repository');
  if (jql.length > MAX_JQL || /[\x00-\x1f\x7f]/.test(jql)) throw usage(`--jql: at most ${MAX_JQL} characters on one line`);
  if (/\border\s+by\b/i.test(jql)) throw usage('--jql: give a filter without ORDER BY (ingest fetch orders the query itself)');
  const email = v['email-env'], token = v['token-env'];
  if ((email === undefined) !== (token === undefined)) throw usage('--email-env and --token-env go together: the NAMES of the two environment variables that hold your Jira email and API token');
  for (const [flag, x] of [['--email-env', email], ['--token-env', token]] as const) {
    if (x === undefined) continue;
    if (looksSecret(x)) throw usage(`${flag} takes the NAME of an environment variable, never the secret itself; this value looks like a token and was not written anywhere. Revoke it if it was a real token`);
    if (!isEnvName(x)) throw usage(`${flag} takes the NAME of an environment variable (letters, digits and _, not starting with a digit), never a secret`);
  }
  const key = repoKey(ctx.root);
  if (!key) throw usage('connect jira works only inside a git repository (the alias approval is keyed by the repository); this directory is not one');
  const entry: AliasEntry = { auth: { mode: /\.atlassian\.net$/.test(host.split(':')[0] as string) ? 'site-token' : 'datacenter' }, base_url: `https://${host}`, jql, ...(email !== undefined && token !== undefined ? { credentials: { email_env: email, token_env: token } } : {}) };
  try { prepareAliasEntry(alias, entry, ctx.root, ctx.env); } catch (e) { throw usage(`setup connect: ${oneLine((e as Error).message, 300)}; nothing was written`); }
  const cfgFile = path.join(ctx.dir, 'config.json');
  let cfg: Record<string, unknown>;
  try { cfg = readConfig(cfgFile) as Record<string, unknown>; } catch (e) { throw dataError(`setup connect: ${oneLine((e as Error).message, 200)}; nothing was written`); }
  const j = cfg.jira, only = j !== null && typeof j === 'object' && !Array.isArray(j) && Object.keys(j).length === 1 && (j as { tenant?: unknown }).tenant === alias;
  precheckTargets(ctx, [cfgFile]); // a symlink, a directory or a path outside the repository is refused now, before anything is written
  return { alias, entry, key, cfgFile, cfgText: only ? null : `${JSON.stringify({ ...cfg, jira: { tenant: alias } }, null, 2)}\n` };
}

async function connectCmd(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const kind = args.positionals[0] as string, v = args.values;
  needBrain(ctx);
  if (!CONNECT_KINDS.includes(kind)) throw usage('connect needs jira, github or confluence: plangraph setup connect jira --host H --jql QUERY --alias NAME');
  for (const k of ['host', 'alias', 'jql', 'email-env', 'token-env', 'repo', 'space'] as const) if (v[k] !== undefined && !(ALLOWED[kind] as readonly string[]).includes(k)) throw usage(`connect ${kind} does not take --${k}`);
  const s = connectSubject(kind, { host: v.host, alias: v.alias, repo: v.repo, space: v.space });
  if (s === null) throw usage(SHAPE[kind] as string);
  const plan = kind === 'jira' ? planJira(ctx, v, s) : null;
  let trustBefore: string | null;
  try { trustBefore = snapshot(trustFile(ctx.env)); } catch { throw usage(`setup connect: ${trustFile(ctx.env)} is not a regular file of at most 1 MiB; nothing was written`); }
  consentGate(ctx, 'setup connect', consentAction('connect', connectBinding(s)), v.consent); // refuses (exit 2) before anything is written

  const undo: Array<() => void> = [], said: string[] = [];
  try {
    const tf = recordTrust(s.target, ctx.env);
    undo.push(() => restore(tf, trustBefore));
    said.push(`trusted ${s.target} (recorded in ${oneLine(tf, 300)}, outside the work tree)`);
    if (plan) {
      const rf = registryFile(ctx.env), regBefore = snapshot(rf);
      writeAliasEntry(plan.alias, plan.entry, ctx.root, ctx.env);
      undo.push(() => restore(rf, regBefore));
      approveAlias(ctx.env, plan.alias, plan.key);
      said.push(`alias ${plan.alias} written to ${oneLine(rf, 300)} (host, query and credential names; no secret) and approved for this repository`);
      if (plan.cfgText !== null) { writeState(ctx, plan.cfgFile, plan.cfgText); said.push(`${oneLine(path.relative(ctx.root, plan.cfgFile), 200)}: the jira block now holds only "tenant": "${plan.alias}" (no host, no query)`); }
      else said.push(`${oneLine(path.relative(ctx.root, plan.cfgFile), 200)}: the jira block already holds only "tenant": "${plan.alias}"; unchanged`);
    }
  } catch (e) {
    for (const u of undo.reverse()) u();
    if (e instanceof PlangraphError) throw new PlangraphError(e.code, `${e.message}; setup connect was rolled back: nothing was kept`, { cause: e });
    throw new PlangraphError('ENV', `setup connect failed (${oneLine(String((e as Error)?.message ?? e).split('\n')[0], 300)}); it was rolled back: nothing was kept`, { cause: e }); // a JiraError of the registry, or a file system error
  }
  ctx.io.out(plan ? `connected ${s.target} as alias ${plan.alias} for the repository ${oneLine(ctx.root, 200)}` : `connected ${s.target}`);
  for (const l of said) ctx.io.out(l);
  if (kind === 'github') ctx.io.out('github has no registry entry: list the repository under fetch.github in config.json for ingest fetch to read it');
  if (kind === 'confluence') ctx.io.out('confluence has no registry entry: ingest fetch reads fetch.confluence.space in config.json and the tenant of your jira alias');
  return 0;
}

export const commands: CommandMap = {
  'setup connect': {
    run: connectCmd as never, positionals: [1, 1], writes: 'file', guard: 'soft',
    options: { host: { type: 'string' }, alias: { type: 'string' }, jql: { type: 'string' }, 'email-env': { type: 'string' }, 'token-env': { type: 'string' }, repo: { type: 'string' }, space: { type: 'string' }, consent: { type: 'string' } },
    summary: 'jira --host H --jql QUERY --alias NAME [--email-env E --token-env T] | github --repo OWNER/NAME | confluence --host H --space ID: trust the site, write the alias (host, query, credential NAMES) to your own registry, approve it for this repository and leave only "tenant" in config.json; one consent, all or nothing',
  },
};
