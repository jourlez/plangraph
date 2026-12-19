// The GitHub REST client of the pull request source: GET only, https://api.github.com only, one repository's pulls path only, no redirect followed. The token is read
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
const PULLS_PATH = /^\/repos\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\/pulls\?[A-Za-z0-9_=&.:%+-]{0,300}$/;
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
    if (!PULLS_PATH.test(path)) throw new GhError('bad_path', 'refused a request path that is not a repository pulls list');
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
