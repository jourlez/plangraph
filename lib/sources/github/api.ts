// The GitHub REST client of the GitHub source: GET only, https://api.github.com only, the listed repository reads only, no redirect followed. The token is read
// when the first request is made (never at construction, so a dry run needs none), registered for redaction, and goes into the Authorization header and nowhere else:
// no error, log line, row or file carries it. An answer never chooses where the next request goes: a Link header is reduced to its path and checked against the repository.
import type { FetchLike } from '../../jira/types.ts';
import { redact, registerSecret } from '../../jira/redact.ts';
import { oneLine } from '../../sanitize.ts';

export interface GhReply { status: number; headers: Readonly<Record<string, string>>; body: unknown }
export type GhGet = (path: string) => Promise<GhReply>;
export type GhErrorCode = 'no_token' | 'bad_path' | 'network' | 'redirect' | 'bad_json' | 'too_large';
export class GhError extends Error {
  declare readonly code: GhErrorCode;
  constructor(code: GhErrorCode, message: string) {
    super(redact(message));
    this.name = 'GhError';
    Object.defineProperty(this, 'code', { value: code, enumerable: true });
  }
}

const HOST = 'https://api.github.com';
const REPO_PATH = '\\/repos\\/[A-Za-z0-9._-]{1,100}\\/[A-Za-z0-9._-]{1,100}';
const QUERY = '\\?[A-Za-z0-9_=&.:%+-]{0,300}';
/** Every request there is: the pull request list, the deployment list, one deployment's statuses, the environment list and one workflow run. Nothing else, and never `..`. */
const ALLOWED: readonly RegExp[] = [`pulls${QUERY}`, `deployments${QUERY}`, `deployments\\/\\d{1,20}\\/statuses${QUERY}`, `environments${QUERY}`, 'actions\\/runs\\/\\d{1,20}'].map((p) => new RegExp(`^${REPO_PATH}\\/${p}$`));
const MAX_BYTES = 32 * 1024 * 1024;

export interface GhClientOptions {
  /** The value of the environment variable the settings name, read on the first request. Undefined or empty: no request is made. */
  token: () => string | undefined;
  /** The name of that variable, for the message when it is not set (a name, never a value). */
  tokenName: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export function makeGithubGet(o: GhClientOptions): GhGet {
  const doFetch: FetchLike = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  return async (path) => {
    if (path.includes('..') || !ALLOWED.some((r) => r.test(path))) throw new GhError('bad_path', 'refused a request path that is not a repository pulls list or one of its deployment reads');
    const token = o.token();
    if (token === undefined || token === '') throw new GhError('no_token', `the environment variable ${oneLine(o.tokenName, 80)} is not set or is empty`);
    registerSecret(token);
    let res: Response;
    try {
      res = await doFetch(`${HOST}${path}`, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'plangraph' },
      });
    } catch (e) { throw new GhError('network', `the request failed: ${oneLine((e as Error)?.message, 160)}`); }
    if (res.status >= 300 && res.status < 400) throw new GhError('redirect', `the server answered ${res.status}, a redirect that is not followed`);
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    let text = '';
    try { text = await res.text(); } catch { text = ''; }
    if (text.length > MAX_BYTES) throw new GhError('too_large', 'the answer is larger than 32 MiB');
    let body: unknown = null;
    if (text !== '') { try { body = JSON.parse(text); } catch { if (res.status >= 200 && res.status < 300) throw new GhError('bad_json', 'the answer is not JSON'); } }
    return { status: res.status, headers, body };
  };
}

/** The path and query of the `rel="next"` link of a Link header (the host is dropped), or undefined. */
export function nextLink(link: string | undefined): string | undefined {
  const m = link === undefined ? null : /<([^>]*)>\s*;\s*rel="?next"?/.exec(link);
  if (m === null) return undefined;
  try { const u = new URL(m[1] as string, HOST); return `${u.pathname}${u.search}`; } catch { return undefined; }
}

/** The next page of `/repos/<repo>/<what>`: undefined when there is none, null when the header names another address (the read is then cut). GitHub writes the repository by its
 *  number (`/repositories/123/<what>`), so only the query of the answer is kept, under this repository's own path. */
export function nextPage(link: string | undefined, repo: string, what: string): string | null | undefined {
  const next = nextLink(link);
  if (next === undefined) return undefined;
  const q = next.indexOf('?'), at = next.slice(0, q), own = `/repos/${repo}/${what}`, numbered = /^\/repositories\/\d{1,20}\/(.+)$/.exec(at);
  return q > 0 && (at.toLowerCase() === own.toLowerCase() || numbered?.[1] === what) ? `${own}${next.slice(q)}` : null;
}

/** A refusal that means "the rate limit is used up", not "no access". */
export const rateLimited = (r: GhReply): boolean => (r.status === 403 || r.status === 429) && (r.headers['x-ratelimit-remaining'] === '0' || r.headers['retry-after'] !== undefined);
export function resetNote(r: GhReply): string {
  const reset = Number(r.headers['x-ratelimit-reset']), after = Number(r.headers['retry-after']);
  if (Number.isFinite(reset) && reset > 0) return `resets at ${new Date(reset * 1000).toISOString()}`;
  if (Number.isFinite(after) && after >= 0) return `retry after ${Math.round(after)} seconds`;
  return 'reset time unknown';
}
