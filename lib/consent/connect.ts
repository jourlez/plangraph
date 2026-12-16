// lib/consent/connect.ts: what `plangraph setup connect` approves, computed by ONE function for both sides of the consent token: the hook
// (lib/consent/classify.ts, from the words of the command) and the command (src/commands/connect.ts, from its parsed options). The subject
// is the canonical trust target (lib/fetch/trust.ts canonicalTarget: the host lower-cased, without a trailing dot or the default port 443)
// and, for Jira, the alias name, so `--host Acme.atlassian.net.` and `--host acme.atlassian.net` bind the same token.
// connectProblem holds the other checks of the command that are pure (options allowed per kind, the query, the credential NAMES), so the
// hook mints no token for a command the command would refuse before it spends the token.
// Layering: lib/consent imports lib/jira/registry.ts (isAliasName, isEnvName). That module is pure (no fs, no network, no process); keep
// it that way, or move the two name checks out of lib/jira.
import crypto from 'node:crypto';
import { canonicalTarget, REPO_RE } from '../fetch/trust.ts';
import { isAliasName, isEnvName } from '../jira/registry.ts';

/** The options of `setup connect` that decide where the credentials go (the query and the credential names do not). */
export interface ConnectOptions { host?: unknown; alias?: unknown; repo?: unknown; space?: unknown; jql?: unknown; org?: unknown; subscription?: unknown; tenant?: unknown }
/** The canonical trust target and, for Jira, the alias name and the query: the token binds the query's own bytes (`jql`, trimmed), however the query reached the command (a quoted word of the command line, or the text of a `--jql-file`), so no shell quoting rule decides what was approved. */
export interface ConnectSubject { target: string; alias?: string; jql?: string }

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,120}[a-z0-9])?(?::\d{1,5})?$/; // the registry's host shape (lib/jira/registry.ts)
const SPACE_RE = /^\d{1,20}$/; // ingest fetch reads a numeric Confluence space id

/** The canonical host of `h` for system `sys`, or null when it is not a plain host (no path, no URL, no `..`). */
function connectHost(sys: 'jira' | 'confluence', h: unknown): string | null {
  if (typeof h !== 'string' || h.includes('/') || h.includes('@')) return null;
  const c = canonicalTarget(`${sys}:${h}`), host = c === null ? '' : c.slice(sys.length + 1);
  return HOST_RE.test(host) ? host : null;
}

/** What `setup connect KIND` with these options approves, or null when a needed option is missing or malformed. */
export function connectSubject(kind: unknown, o: ConnectOptions): ConnectSubject | null {
  if (kind === 'jira') { const h = connectHost('jira', o.host); return h !== null && isAliasName(o.alias) ? { target: `jira:${h}`, alias: o.alias, ...(typeof o.jql === 'string' && o.jql.trim() !== '' ? { jql: o.jql.trim() } : {}) } : null; }
  if (kind === 'github') { const r = typeof o.repo === 'string' && REPO_RE.test(o.repo) && !o.repo.includes('..') ? canonicalTarget(`github:${o.repo}`) : null; return r === null ? null : { target: r }; }
  if (kind === 'confluence') { const h = connectHost('confluence', o.host); return h !== null && typeof o.space === 'string' && SPACE_RE.test(o.space) ? { target: `confluence:${h}/${o.space}` } : null; }
  if (kind === 'ado' || kind === 'azure' || kind === 'entra' || kind === 'sharepoint') { // the sources that use the person's own `az login` (lib/fetch/az.ts): the target is the whole subject
    const v = kind === 'ado' ? o.org : kind === 'azure' ? o.subscription : o.tenant; // entra and sharepoint both take --tenant
    const t = typeof v === 'string' && !v.includes('..') ? canonicalTarget(`${kind}:${v}`) : null;
    return t === null ? null : { target: t };
  }
  return null;
}

/** The query digest the token binds (SHA-256 of the query's UTF-8 bytes, 32 hex digits). */
export const jqlDigest = (jql: string): string => crypto.createHash('sha256').update(jql, 'utf8').digest('hex').slice(0, 32);
/** The subject text of the consent action (`connect <subject>`): the target, the alias when there is one, then `jql:<digest>` of the query when the subject carries one (Jira). */
export const connectBinding = (s: ConnectSubject): string => `${s.alias === undefined ? s.target : `${s.target} ${s.alias}`}${s.jql === undefined ? '' : ` jql:${jqlDigest(s.jql)}`}`;

/** The options each kind takes (besides --consent and the global ones). The command and the hook read this one table. */
const CONNECT_ALLOWED: Readonly<Record<string, readonly string[]>> = Object.freeze({ jira: ['host', 'alias', 'jql', 'jql-file', 'email-env', 'token-env'], github: ['repo'], confluence: ['host', 'space'], ado: ['org'], azure: ['subscription'], entra: ['tenant'], sharepoint: ['tenant'] });
/** The kinds that read with the person's own `az login`: they take no credential option, and no secret is ever asked for. */
const AZ_KINDS: readonly string[] = Object.freeze(['ado', 'azure', 'entra', 'sharepoint']);
export const CONNECT_OPTIONS: readonly string[] = Object.freeze(['host', 'alias', 'jql', 'jql-file', 'email-env', 'token-env', 'repo', 'space', 'org', 'subscription', 'tenant']);
const MAX_JQL = 2000; // the registry keeps a field of at most 2000 characters (lib/jira/registry.ts)
// Known token prefixes (Atlassian, GitHub, GitLab, Slack), a run of 32 or more hex digits, and long mixed-case strings with digits: a secret
// pasted where a NAME belongs.
const TOKEN_PREFIX = /^(?:ATATT|ATCTT|ATBB|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat|xox[abprs])/i;
const looksSecret = (s: string): boolean => TOKEN_PREFIX.test(s) || /[0-9a-fA-F]{32,}/.test(s) || (s.length >= 20 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s));

/**
 * Why `setup connect KIND` would refuse these option values (one line that never echoes a value), or null. `o` holds the given options by
 * name (`host`, `jql`, `email-env`, ...); `jql` is the query TEXT, whether it was given as `--jql` or read from `--jql-file` by the caller (the
 * command and the hook each read the file; `jql-file` itself is never in `o`: pass `jqlFile: true` to say the query came from one). The checks
 * are pure: the subject (connectSubject) and what needs the file system (the registry, config.json, the git repository, the query file) are
 * checked elsewhere.
 */
export function connectProblem(kind: string, o: Readonly<Record<string, string | undefined>>, opts: { jqlFile?: boolean } = {}): string | null {
  const allowed = Object.hasOwn(CONNECT_ALLOWED, kind) ? CONNECT_ALLOWED[kind] as readonly string[] : null;
  if (!allowed) return 'connect needs jira, github, confluence, ado, azure, entra or sharepoint: plangraph setup connect jira --host H --jql QUERY --alias NAME';
  if (AZ_KINDS.includes(kind) && (o['email-env'] !== undefined || o['token-env'] !== undefined)) return `connect ${kind} reads with your own Azure CLI sign-in (az login) and takes no credential option: drop --email-env and --token-env`;
  for (const k of CONNECT_OPTIONS) if (o[k] !== undefined && !allowed.includes(k)) return `connect ${kind} does not take --${k}`;
  if (kind !== 'jira') return null;
  if (o['jql-file'] !== undefined) return 'connect jira takes --jql or --jql-file, not both'; // callers pass the resolved text as jql
  const jql = typeof o.jql === 'string' ? o.jql.trim() : '';
  if (!jql) return `connect jira needs --jql QUERY (a JQL filter such as "project = ABC") or --jql-file FILE${opts.jqlFile ? ' (the file holds no query)' : ''}; the query is kept in your own registry, not in the repository`;
  if (jql.length > MAX_JQL || /[\x00-\x1f\x7f]/.test(jql)) return `--jql: at most ${MAX_JQL} characters on one line`;
  if (/\border\s+by\b/i.test(jql)) return '--jql: give a filter without ORDER BY (ingest fetch orders the query itself)';
  const email = o['email-env'], token = o['token-env'];
  if ((email === undefined) !== (token === undefined)) return '--email-env and --token-env go together: the NAMES of the two environment variables that hold your Jira email and API token';
  for (const [flag, x] of [['--email-env', email], ['--token-env', token]] as const) {
    if (x === undefined) continue;
    if (looksSecret(x)) return `${flag} takes the NAME of an environment variable, never the secret itself; this value looks like a token and was not written anywhere. Revoke it if it was a real token`;
    if (!isEnvName(x)) return `${flag} takes the NAME of an environment variable (letters, digits and _, not starting with a digit), never a secret`;
  }
  return null;
}
