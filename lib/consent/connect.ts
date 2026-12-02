// lib/consent/connect.ts: what `plangraph setup connect` approves, computed by ONE function for both sides of the consent token: the hook
// (lib/consent/classify.ts, from the words of the command) and the command (src/commands/connect.ts, from its parsed options). The subject
// is the canonical trust target (lib/fetch/trust.ts canonicalTarget: the host lower-cased, without a trailing dot or the default port 443)
// and, for Jira, the alias name, so `--host EcoWork.atlassian.net.` and `--host ecowork.atlassian.net` bind the same token.
import { canonicalTarget } from '../fetch/trust.ts';
import { isAliasName } from '../jira/registry.ts';

export const CONNECT_KINDS: readonly string[] = Object.freeze(['jira', 'github', 'confluence']);
/** The options of `setup connect` that decide where the credentials go (the query and the credential names do not). */
export interface ConnectOptions { host?: unknown; alias?: unknown; repo?: unknown; space?: unknown }
/** The canonical trust target and, for Jira, the alias name. */
export interface ConnectSubject { target: string; alias?: string }

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,120}[a-z0-9])?(?::\d{1,5})?$/; // the registry's host shape (lib/jira/registry.ts)
const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/; // the shape ingest fetch reads from fetch.github
const SPACE_RE = /^\d{1,20}$/; // ingest fetch reads a numeric Confluence space id

/** The canonical host of `h` for system `sys`, or null when it is not a plain host (no path, no URL, no `..`). */
function connectHost(sys: 'jira' | 'confluence', h: unknown): string | null {
  if (typeof h !== 'string' || h.includes('/') || h.includes('@')) return null;
  const c = canonicalTarget(`${sys}:${h}`), host = c === null ? '' : c.slice(sys.length + 1);
  return HOST_RE.test(host) ? host : null;
}

/** What `setup connect KIND` with these options approves, or null when a needed option is missing or malformed. */
export function connectSubject(kind: unknown, o: ConnectOptions): ConnectSubject | null {
  if (kind === 'jira') { const h = connectHost('jira', o.host); return h !== null && isAliasName(o.alias) ? { target: `jira:${h}`, alias: o.alias } : null; }
  if (kind === 'github') { const r = typeof o.repo === 'string' && REPO_RE.test(o.repo) && !o.repo.includes('..') ? canonicalTarget(`github:${o.repo}`) : null; return r === null ? null : { target: r }; }
  if (kind === 'confluence') { const h = connectHost('confluence', o.host); return h !== null && typeof o.space === 'string' && SPACE_RE.test(o.space) ? { target: `confluence:${h}/${o.space}` } : null; }
  return null;
}

/** The subject text of the consent action (`connect <subject>`): the target, then the alias when there is one. */
export const connectBinding = (s: ConnectSubject): string => (s.alias === undefined ? s.target : `${s.target} ${s.alias}`);
