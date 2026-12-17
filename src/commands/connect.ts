// plangraph setup connect jira --host H --jql Q --alias NAME [--email-env E --token-env T]: connect a tracker in one gated step, with no host
// in the repository. Also `setup connect github --repo OWNER/NAME` and `setup connect confluence --host H --space ID`, which only trust the
// target (they have no registry entry); `ado --org ORG`, `azure --subscription GUID` and `entra --tenant GUID` do the same and take no credential
// option at all (they read with the person's own `az login`, lib/fetch/az.ts); github also lists the repository under fetch.github so the fetch reads it with no second step.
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
import { isDeepStrictEqual } from 'node:util';
import { readCapped } from '../../lib/jsonl.ts';
import { readConfig } from '../../lib/model.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { trust as recordTrust, trustFile } from '../../lib/fetch/trust.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { CONNECT_OPTIONS, connectBinding, connectProblem, connectSubject } from '../../lib/consent/connect.ts';
import { readJqlFile } from '../../lib/consent/jqlfile.ts';
import type { ConnectSubject } from '../../lib/consent/connect.ts';
import { approveAlias, prepareAliasEntry, registryFile, repoKey, resolveTenant, sourceLine, writeAliasEntry } from '../jira-tenant.ts';
type AliasEntry = Parameters<typeof writeAliasEntry>[1];
import { PlangraphError } from '../errors.ts';
import { dataError, needBrain, precheckTargets, shellWord, tokenApprover, usage, writeState, type Approver, type GateRoute } from './shared.ts';
import { hardenApplied } from './harden.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import { relPosix } from '../../lib/relpath.ts';

// Every option is declared `multiple` so a repeated one is seen and refused (parseArgs would keep only the last: a second `--host` after the
// one a person read must not win). The consent hook gives no token for a repeated option either (lib/consent/classify.ts connectIn).
type Opts = Partial<Record<'host' | 'alias' | 'jql' | 'jql-file' | 'email-env' | 'token-env' | 'repo' | 'space' | 'org' | 'subscription' | 'tenant' | 'consent', string[]>>;
export type One = Partial<Record<'host' | 'alias' | 'jql' | 'jql-file' | 'email-env' | 'token-env' | 'repo' | 'space' | 'org' | 'subscription' | 'tenant' | 'consent', string>>;
const OPTION_NAMES = [...CONNECT_OPTIONS, 'consent'] as const;
/** The options as single values; an option given twice is a usage error (never echoed). */
function single(v: Opts): One {
  const out: Record<string, string> = {};
  for (const k of OPTION_NAMES) { const x = v[k as keyof Opts]; if (x === undefined) continue; if (x.length !== 1) throw usage(`--${k} is given more than once; give it once`); out[k] = x[0] as string; }
  return out as One;
}
// The committed jira fields that are neither a host, a credential nor a query and that only the committed config can hold: kept by connect.
const KEPT_JIRA = ['sprint_field', 'full_reconcile_every'] as const;
const SHAPE: Record<string, string> = {
  jira: 'connect jira needs --host H (a plain host such as acme.atlassian.net, no URL) and --alias NAME (^[a-z][a-z0-9_-]{0,31}$)',
  github: 'connect github needs --repo OWNER/NAME',
  confluence: 'connect confluence needs --host H (a plain host, no URL) and --space ID (the numeric space id)',
  ado: 'connect ado needs --org ORG (the Azure DevOps organization name: letters, digits and hyphens, at most 50)',
  azure: 'connect azure needs --subscription GUID (the subscription id)',
  entra: 'connect entra needs --tenant GUID (the directory id)',
  sharepoint: 'connect sharepoint needs --tenant GUID (the directory id)',
};

/** The text of a file as it is now (null when there is none), read without following a symlink: what a rollback puts back. */
function snapshot(file: string): string | null {
  try { return readCapped(file, 1024 * 1024, { follow: false }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
/** Put `file` back as `before` was (null: remove it). Returns the paths it could not undo. Best effort: a rollback never hides the error
 * that caused it. The whole file is put back, so a change another process made to it in between is lost too (SECURITY.md). */
function restore(file: string, before: string | null, fault?: (step: string) => void): string[] {
  try { fault?.(`restore ${file}`); let now: string | null | undefined; try { now = snapshot(file); } catch { now = undefined; } if (now === before) { /* unchanged: nothing to undo */ } else if (before === null) fs.rmSync(file, { force: true }); else writeAtomicSafe(file, before, { mode: 0o600 }); return []; } catch { return [file]; }
}
const exists = (p: string): boolean => { try { fs.lstatSync(p); return true; } catch { return false; } };
/** The directories above `file` that do not exist yet (deepest first): the ones a write of `file` would create. */
function missingDirs(file: string): string[] {
  const out: string[] = [];
  for (let d = path.dirname(path.resolve(file)); !exists(d) && path.dirname(d) !== d; d = path.dirname(d)) out.push(d);
  return out;
}
/** Remove the directories this run created, deepest first, after every file undo: rmdir only, so a directory that is not empty (something
 * else wrote into it) is left alone and not reported. Returns the ones it could not remove for another reason. */
function removeMade(dirs: readonly string[]): string[] {
  const left: string[] = [];
  for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(d); } catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c !== 'ENOENT' && c !== 'ENOTEMPTY' && c !== 'EEXIST') left.push(d); }
  }
  return left;
}

interface GithubPlan { repo: string; cfgFile: string; before: string | null; cfgText: string | null }
/** The config change of a github connect: the trusted repository is also listed under fetch.github, so ingest fetch reads exactly what was trusted
 * with no second step. Validated before consent; null text means it is listed already. */
function planGithub(ctx: Ctx, s: ConnectSubject): GithubPlan {
  const repo = s.target.slice('github:'.length), cfgFile = path.join(ctx.dir, 'config.json');
  let cfg: Record<string, unknown>;
  try { cfg = readConfig(cfgFile) as Record<string, unknown>; } catch (e) { throw dataError(`setup connect: ${oneLine((e as Error).message, 200)}; nothing was written`); }
  precheckTargets(ctx, [cfgFile]);
  const f = cfg.fetch !== null && typeof cfg.fetch === 'object' && !Array.isArray(cfg.fetch) ? cfg.fetch as Record<string, unknown> : {};
  const list = Array.isArray(f.github) ? f.github as unknown[] : [];
  if (list.includes(repo)) return { repo, cfgFile, before: null, cfgText: null };
  return { repo, cfgFile, before: snapshot(cfgFile), cfgText: `${JSON.stringify({ ...cfg, fetch: { ...f, github: [...list, repo] } }, null, 2)}\n` };
}

interface JiraPlan { alias: string; entry: AliasEntry; key: string; cfgFile: string; cfgText: string | null; kept: string[] }
/** Every check of the Jira steps, before consent and before any write. Never echoes a value it refuses. */
function planJira(ctx: Ctx, v: One, s: ConnectSubject): JiraPlan {
  const jql = s.jql as string; // connectSubject carries the query of a Jira connect (resolved from --jql or --jql-file)
  const alias = s.alias as string, host = s.target.slice('jira:'.length); // connectSubject gives jira an alias
  const email = v['email-env'], token = v['token-env']; // connectProblem checked the query and the names
  const key = repoKey(ctx.root);
  if (!key) throw usage('connect jira works only inside a git repository (the alias approval is keyed by the repository); this directory is not one');
  const entry: AliasEntry = { auth: { mode: /\.atlassian\.net$/.test(host.split(':')[0] as string) ? 'site-token' : 'datacenter' }, base_url: `https://${host}`, jql, ...(email !== undefined && token !== undefined ? { credentials: { email_env: email, token_env: token } } : {}) };
  try { prepareAliasEntry(alias, entry, ctx.root, ctx.env); } catch (e) { throw usage(`setup connect: ${oneLine((e as Error).message, 300)}; nothing was written`); }
  const cfgFile = path.join(ctx.dir, 'config.json');
  let cfg: Record<string, unknown>;
  try { cfg = readConfig(cfgFile) as Record<string, unknown>; } catch (e) { throw dataError(`setup connect: ${oneLine((e as Error).message, 200)}; nothing was written`); }
  // The committed jira block keeps the tenant and the reconcile settings only (KEPT_JIRA); the host, cloud id, mode, query, credentials
  // and any other key are dropped.
  const j = cfg.jira !== null && typeof cfg.jira === 'object' && !Array.isArray(cfg.jira) ? cfg.jira as Record<string, unknown> : {};
  const next: Record<string, unknown> = { tenant: alias };
  for (const k of KEPT_JIRA) if (Object.hasOwn(j, k)) next[k] = j[k];
  precheckTargets(ctx, [cfgFile]); // a symlink, a directory or a path outside the repository is refused now, before anything is written
  return { alias, entry, key, cfgFile, kept: Object.keys(next).slice(1), cfgText: isDeepStrictEqual(cfg.jira, next) ? null : `${JSON.stringify({ ...cfg, jira: next }, null, 2)}\n` };
}

/** What a refusal of the token path names instead (src/commands/shared.ts routeText): the MCP tool connect_site with the canonical site, and the terminal command. */
function connectRoute(ctx: Ctx, kind: string, v: One, s: ConnectSubject): GateRoute {
  const input: Record<string, string> = { site: s.target, folder: ctx.root };
  if (s.alias !== undefined) input.alias = s.alias;
  if (s.jql !== undefined) input.jql = s.jql;
  if (v['email-env'] !== undefined && v['token-env'] !== undefined) { input.email_env = v['email-env']; input.token_env = v['token-env']; }
  const words = ['plangraph', 'setup', 'connect', kind];
  for (const k of ['host', 'alias', 'repo', 'space', 'org', 'subscription', 'tenant', 'jql', 'jql-file', 'email-env', 'token-env'] as const) { const x = v[k]; if (x !== undefined) words.push(`--${k}`, shellWord(x)); }
  return { tool: 'connect_site', input, terminal: words.join(' ') };
}

/**
 * The work of `setup connect KIND` with these option values (single values; `consent` is ignored here), behind `approve` (src/commands/shared.ts
 * Approver): the CLI passes the consent token or a terminal, the MCP tool connect_site (src/mcp-consent.ts) the person's answer to Claude Code's
 * prompt. Every check comes first, then `approve`, then the writes, all or nothing (the header of this file). Returns 0.
 */
export async function connectSite(ctx: Ctx, kind: string, v: One, approve: Approver): Promise<number> {
  const fault = (ctx as Ctx & { connectFault?: (step: string) => void }).connectFault; // connectFault: a test seam, never set by the shell
  needBrain(ctx);
  // The query: the `--jql` word, or the text of `--jql-file` (read here exactly as the consent hook read it, lib/consent/jqlfile.ts). The token binds the
  // digest of this text, so the quoting a command line needed never decides what was approved.
  let jql = v.jql;
  if (kind === 'jira' && v['jql-file'] !== undefined) {
    if (v.jql !== undefined) throw usage('connect jira takes --jql or --jql-file, not both');
    const r = readJqlFile(v['jql-file'], ctx.cwd ?? process.cwd());
    if ('error' in r) throw usage(r.error);
    jql = r.ok;
  }
  const { 'jql-file': fileGiven, ...others } = v;
  const problem = connectProblem(kind, kind === 'jira' ? { ...others, ...(jql !== undefined ? { jql } : {}) } : v, { jqlFile: fileGiven !== undefined }); // the same pure checks the consent hook runs before it mints a token
  if (problem !== null) throw usage(problem);
  const s = connectSubject(kind, { host: v.host, alias: v.alias, repo: v.repo, space: v.space, jql, org: v.org, subscription: v.subscription, tenant: v.tenant });
  if (s === null) throw usage(SHAPE[kind] as string);
  const plan = kind === 'jira' ? planJira(ctx, v, s) : null;
  const gh = kind === 'github' ? planGithub(ctx, s) : null;
  let trustBefore: string | null;
  const made = [...missingDirs(trustFile(ctx.env)), ...(plan ? missingDirs(registryFile(ctx.env)) : [])]; // removed again on rollback
  try { trustBefore = snapshot(trustFile(ctx.env)); } catch { throw usage(`setup connect: ${trustFile(ctx.env)} is not a regular file of at most 1 MiB; nothing was written`); }
  approve('setup connect', consentAction('connect', connectBinding(s)), { invalidTail: kind === 'jira' ? '. The token binds the query too: a query with quotes goes in a file (--jql-file FILE) so no shell quoting is involved' : '', route: connectRoute(ctx, kind, v, s) }); // refuses (exit 2) before anything is written

  const undo: Array<() => string[]> = [], said: string[] = [];
  try {
    fault?.('trust');
    const tf = recordTrust(s.target, ctx.env);
    undo.push(() => restore(tf, trustBefore, fault));
    said.push(`trusted ${s.target} (recorded in ${oneLine(tf, 300)}, outside the work tree)`);
    if (gh) {
      fault?.('config');
      if (gh.cfgText !== null) { undo.push(() => restore(gh.cfgFile, gh.before, fault)); writeState(ctx, gh.cfgFile, gh.cfgText); said.push(`${oneLine(relPosix(ctx.root, gh.cfgFile), 200)}: fetch.github now lists ${gh.repo}`); }
      else said.push(`${oneLine(relPosix(ctx.root, gh.cfgFile), 200)}: fetch.github already lists ${gh.repo}; unchanged`);
    }
    if (plan) {
      const rf = registryFile(ctx.env), regBefore = snapshot(rf);
      undo.push(() => restore(rf, regBefore, fault)); // before the write: a write that fails half way is undone too
      fault?.('registry');
      writeAliasEntry(plan.alias, plan.entry, ctx.root, ctx.env);
      approveAlias(ctx.env, plan.alias, plan.key);
      said.push(`alias ${plan.alias} written to ${oneLine(rf, 300)} (host, query and credential names; no secret) and approved for this repository`);
      const holds = `"tenant": "${plan.alias}"${plan.kept.length ? ` and ${plan.kept.join(', ')}` : ''}`;
      fault?.('config');
      if (plan.cfgText !== null) { writeState(ctx, plan.cfgFile, plan.cfgText); said.push(`${oneLine(relPosix(ctx.root, plan.cfgFile), 200)}: the jira block now holds only ${holds} (no host, no query, no credentials)`); }
      else said.push(`${oneLine(relPosix(ctx.root, plan.cfgFile), 200)}: the jira block already holds only ${holds}; unchanged`);
      try { // which source decides now, and an old registry projects entry for this checkout that is not read: info only, never fails the connect
        const next = (plan.cfgText !== null ? JSON.parse(plan.cfgText) : readConfig(plan.cfgFile) as Record<string, unknown>).jira as never, t = resolveTenant(next, ctx.root, ctx.env);
        for (const line of [sourceLine(t)]) if (line !== null) said.push(line);
      } catch { /* the line is advice only */ }
      if (!/\.atlassian\.net$/.test(s.target.split(':')[1] as string)) said.push(`${s.target.slice(5)} is not an *.atlassian.net site: the alias is recorded as Data Center, which ingest jira pull reads (inside Claude Code because this alias names the host; in a terminal or CI the host must also be in PLANGRAPH_JIRA_DC_HOSTS) but ingest fetch does not support`);
    }
  } catch (e) {
    const left = undo.reverse().flatMap((u) => u()); // every file first,
    left.push(...removeMade(made)); // then the directories this run created, deepest first
    const tail = left.length ? `; the rollback could not undo ${left.map((p) => oneLine(p, 300)).join(', ')}: check ${left.length === 1 ? 'it' : 'them'} by hand` : '; it was rolled back: nothing was kept';
    if (e instanceof PlangraphError) throw new PlangraphError(e.code, `${e.message}${tail}`, { cause: e });
    throw new PlangraphError('ENV', `setup connect failed (${oneLine(String((e as Error)?.message ?? e).split('\n')[0], 300)})${tail}`, { cause: e }); // a JiraError of the registry, or a file system error
  }
  ctx.io.out(plan ? `connected ${s.target} as alias ${plan.alias} for the repository ${oneLine(ctx.root, 200)}` : `connected ${s.target}`);
  for (const l of said) ctx.io.out(l);
  if (kind === 'ado' || kind === 'azure' || kind === 'entra' || kind === 'sharepoint') ctx.io.out(`${kind} has no registry entry and no credential: ingest reads it with your own Azure CLI sign-in (az login), read-only, and keeps the access token in memory only (docs/AZURE.md)`);
  if (kind === 'confluence') ctx.io.out('confluence has no registry entry: ingest fetch reads fetch.confluence.space in config.json and the tenant of your jira alias');
  if (hardenApplied(ctx) === false) ctx.io.out('note: run plangraph setup harden --apply: the consent hook cannot stop every way to write the trust file; the sandbox rule can');
  return 0;
}

async function connectCmd(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const v = single(args.values);
  return connectSite(ctx, args.positionals[0] as string, v, tokenApprover(ctx, v.consent));
}

export const commands: CommandMap = {
  'setup connect': {
    run: connectCmd as never, positionals: [1, 1], writes: 'file', guard: 'soft',
    options: Object.fromEntries(OPTION_NAMES.map((k) => [k, { type: 'string', multiple: true }])),
    summary: 'jira --host H (--jql QUERY | --jql-file FILE) --alias NAME [--email-env E --token-env T] | github --repo OWNER/NAME | confluence --host H --space ID | ado --org ORG | azure --subscription GUID | entra --tenant GUID | sharepoint --tenant GUID (these four read with your own az login: no credential option): trust the site, write the alias (host, query, credential NAMES) to your own registry, approve it for this repository and leave only "tenant" (and the reconcile settings) in config.json; one consent, all or nothing',
  },
};
