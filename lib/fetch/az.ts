// lib/fetch/az.ts: read-only access to Azure DevOps (dev.azure.com), Azure Resource Manager (management.azure.com) and Microsoft Graph
// (graph.microsoft.com) with the user's OWN Azure CLI sign-in. Three parts, all with injected I/O so tests use recorded fixtures:
//   1. AzTokenSource (azTokenSource): runs `az account get-access-token` through an injected exec with the allowlisted child environment
//      (lib/childenv.ts). The token lives in memory only: it is registered for redaction, never written, never logged, never put in an error.
//   2. makeAzClient: GET only, https only, host exactly in AZ_HOSTS, no userinfo, no port, no redirect (a 3xx is an error and the
//      Authorization header is never forwarded), 429 handling with Retry-After as a minimum and a hard stop, 30 s timeout, a streamed body cap,
//      and a refusal of the paths and fields that carry secrets (SECRET_PATHS, credentialSelect). Same rules as lib/jira/client.ts.
//   3. azRunner: the client bound to ONE trusted target (ado:ORG, azure:SUBSCRIPTION, entra:TENANT) by a SiteProof from lib/fetch/trust.ts,
//      exactly as ghRunner binds `gh` to one repository. Without a proof nothing is run and no token is asked for.
// azPages walks the pages of a list: Azure DevOps ($top/$skip or continuationToken), ARM nextLink and Graph @odata.nextLink; a next link
// must stay on the host of the first request, so an answer never chooses where the token goes.
// What is never read: app setting values, connection strings, Key Vault secrets, App Insights keys, client secrets and certificates (docs/AZURE.md).
import { childEnv } from '../childenv.ts';
import { oneLine } from '../sanitize.ts';
import { redact, registerSecret } from '../jira/redact.ts';
import { interceptProblem } from '../trustenv.ts';
import { isSiteProof } from './trust.ts';
import type { SiteProof } from './trust.ts';

type Env = Readonly<Record<string, string | undefined>>;

/** The resource id (audience) of an Azure DevOps token. */
export const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
/** The resource (audience) of an Azure Resource Manager token. */
export const ARM_RESOURCE = 'https://management.azure.com/';
/** The resource (audience) of a Microsoft Graph token. */
export const GRAPH_RESOURCE = 'https://graph.microsoft.com/';
/** The hosts this module talks to, each with the one resource its token is asked for. Nothing else is ever contacted. */
export const AZ_HOSTS: Readonly<Record<string, string>> = Object.freeze({ 'dev.azure.com': ADO_RESOURCE, 'management.azure.com': ARM_RESOURCE, 'graph.microsoft.com': GRAPH_RESOURCE });

export type AzErrorCode = 'read_only' | 'bad_url' | 'bad_host' | 'secret_path' | 'out_of_scope' | 'not_trusted' | 'no_token' | 'redirect' | 'rate_limited' | 'rate_limit_wait' | 'too_large' | 'network' | 'auth' | 'forbidden' | 'not_found' | 'bad_request' | 'http' | 'bad_json' | 'bad_page' | 'gone';
/** The one error type of this module; its message is redacted when it is built, so a token cannot reach it. */
export class AzError extends Error {
  declare readonly code: AzErrorCode;
  declare readonly status?: number;
  constructor(code: AzErrorCode, message: string, status?: number) {
    super(redact(message));
    this.name = 'AzError';
    Object.defineProperty(this, 'code', { value: code, enumerable: true });
    if (status !== undefined) Object.defineProperty(this, 'status', { value: status, enumerable: true });
  }
}

// ---------------------------------------------------------------- the token port
/** The injected process runner (the real one is `execFile` with `shell: false`; tests pass a fake). It rejects on a non-zero exit. */
export type AzExec = (file: string, args: string[], opts: { env: Record<string, string>; shell: false; maxBuffer: number; timeout: number; windowsHide: true }) => Promise<{ stdout: string; stderr: string }>;
/** Where an access token comes from. `tenant` is a lower-case GUID, or undefined for the Azure CLI's own default tenant. */
export interface AzTokenSource { get(tenant: string | undefined, resource: string): Promise<string>; forget(tenant: string | undefined, resource: string): void }

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,16384}$/; // a JWT: base64url pieces and dots
const TOKEN_TTL_MS = 15 * 60_000; // az tokens live about an hour; asking again after 15 minutes keeps one valid without a call per request
const RESOURCES = new Set(Object.values(AZ_HOSTS));

/** The Azure CLI as the token source. The environment of the child is built by allowlist from `env` (lib/childenv.ts), never the ambient one. `exec` and `now` are test seams. */
export function azTokenSource(exec: AzExec, env: Env = {}, now: () => number = Date.now): AzTokenSource {
  const cache = new Map<string, { token: string; at: number }>();
  const key = (tenant: string | undefined, resource: string): string => `${tenant ?? ''}|${resource}`;
  return {
    forget: (tenant, resource) => { cache.delete(key(tenant, resource)); },
    async get(tenant, resource): Promise<string> {
      if (!RESOURCES.has(resource)) throw new AzError('no_token', 'azure: no token is asked for this resource');
      if (tenant !== undefined && !GUID_RE.test(tenant)) throw new AzError('no_token', 'azure: the tenant must be a GUID');
      const k = key(tenant, resource), hit = cache.get(k);
      if (hit !== undefined && now() - hit.at < TOKEN_TTL_MS) return hit.token;
      const intercept = interceptProblem(env);
      if (intercept !== null) throw new AzError('no_token', intercept);
      const args = ['account', 'get-access-token', ...(tenant === undefined ? [] : ['--tenant', tenant]), '--resource', resource, '--query', 'accessToken', '-o', 'tsv'];
      let stdout: string;
      try {
        const r = await exec('az', args, { env: childEnv('az', env), shell: false, maxBuffer: 1024 * 1024, timeout: 60_000, windowsHide: true });
        stdout = typeof r?.stdout === 'string' ? r.stdout : '';
      } catch (e) {
        const x = e as { code?: unknown; stderr?: unknown };
        if (x.code === 'ENOENT') throw new AzError('no_token', 'the Azure CLI (az) is not installed or not on PATH; install it and run az login');
        throw new AzError('no_token', `az could not give a token (${typeof x.code === 'number' ? `exit ${x.code}` : 'failed'}): ${oneLine(typeof x.stderr === 'string' ? x.stderr : '', 200)}; run az login${tenant === undefined ? '' : ' --tenant ' + tenant}`);
      }
      const token = stdout.trim();
      if (token === '') throw new AzError('no_token', 'az answered with no token; run az login');
      if (!TOKEN_RE.test(token)) throw new AzError('no_token', 'az answered with something that is not an access token'); // the answer is not echoed
      registerSecret({ raw: token });
      cache.set(k, { token, at: now() });
      return token;
    },
  };
}

// ---------------------------------------------------------------- what may be asked
const URL_RE = /^https:\/\/([A-Za-z0-9.-]{1,253})(\/[^?#]*)?(\?[^#]*)?$/; // no userinfo (@), no port (:), no fragment
const PATH_RE = /^\/[A-Za-z0-9/._~%:,@+*!$'()=&-]*$/;
const QUERY_RE = /^\?[A-Za-z0-9/._~%:,@+*!$'()=&?-]*$/;
const MAX_URL = 4096;

// Paths that carry secrets or keys, refused even for a trusted target: plangraph never reads them (docs/AZURE.md). Tested on the decoded, lower-case path.
const SECRET_PATHS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/(?:list(?:keys|secrets|connectionstrings|credentials|publishingcredentials|sastoken|accountsas|servicesas|functionsecrets|syncfunctiontriggers)|publishxml)(?:\/|$)/, 'a key or secret listing'],
  [/\/config\/(?:appsettings|connectionstrings|authsettings|authsettingsv2|publishingcredentials)(?:\/|$)/, 'app settings (values travel with the names)'],
  [/\/functions\/admin\/token(?:\/|$)/, 'a function master token'],
  [/\/vaults\/[^/]+\/(?:secrets|keys)(?:\/|$)/, 'Key Vault secrets or keys'],
  [/\/providers\/microsoft\.insights\/components(?:\/[^/]+)?\/?$|\/providers\/microsoft\.insights\/components\/[^/]+\/apikeys(?:\/|$)/, 'Application Insights components (their keys travel with them)'],
  [/\/_apis\/(?:serviceendpoint|distributedtask\/variablegroups|distributedtask\/securefiles|tokens)(?:\/|$)/, 'Azure DevOps service connections, variable groups, secure files or tokens'],
  [/\/(?:passwordcredentials|keycredentials|addpassword|addkey|bitlockerkeys)(?:\/|$)|\/authentication\/|\/informationprotection\/bitlocker/, 'credentials or authentication methods'],
];
// Graph applications and service principals hold client secrets and certificates unless the answer is projected: a $select is required and
// may not name them.
const GRAPH_CREDENTIAL_PATH = /^\/(?:v1\.0|beta)\/(?:applications|serviceprincipals)(?:\/(?!\$count$)|$)/;
const CREDENTIAL_FIELD = /(?:password|key)credentials?|secret|passwordprofile|keyid|customkeyidentifier/;

function secretProblem(host: string, path: string, query: string): string | null {
  let p = path.toLowerCase();
  try { p = decodeURIComponent(path).toLowerCase(); } catch { return 'a path that does not decode'; }
  for (const [re, what] of SECRET_PATHS) if (re.test(p)) return what;
  if (host === 'graph.microsoft.com' && GRAPH_CREDENTIAL_PATH.test(p)) {
    const select = (new URLSearchParams(query).get('$select') ?? '').toLowerCase(); // URLSearchParams never throws on a string
    if (select === '' || CREDENTIAL_FIELD.test(select)) return 'applications or service principals without a $select that leaves the secrets and certificates out';
  }
  return null;
}

interface Parsed { host: string; path: string; query: string; href: string }
function parseUrl(url: unknown): Parsed {
  const shown = typeof url === 'string' ? oneLine(redact(url), 80) : typeof url;
  if (typeof url !== 'string' || url.length > MAX_URL) throw new AzError('bad_url', `blocked: ${shown} is not a plain https URL`);
  const m = URL_RE.exec(url);
  if (m === null) throw new AzError('bad_url', `blocked: ${shown} is not a plain https URL (https only, no user name, no port, no fragment)`);
  const host = (m[1] as string).toLowerCase(), path = m[2] ?? '/', query = m[3] ?? '';
  if (!Object.hasOwn(AZ_HOSTS, host)) throw new AzError('bad_host', `blocked: host ${oneLine(redact(host), 80)} is not on the allowlist (${Object.keys(AZ_HOSTS).join(', ')})`);
  const bad = !PATH_RE.test(path) || (query !== '' && !QUERY_RE.test(query)) || path.includes('://') || query.includes('://') || path.split('/').some((s) => s === '.' || s === '..') || /%2e|%2f|%5c/i.test(path);
  if (bad) throw new AzError('bad_url', `blocked: ${shown} has a path that is not plain`);
  const secret = secretProblem(host, path, query);
  if (secret !== null) throw new AzError('secret_path', `blocked: ${host}${oneLine(path, 60)} would read ${secret}; plangraph never reads secrets`);
  return { host, path, query, href: `https://${host}${path}${query}` };
}

// ---------------------------------------------------------------- the client
export interface AzReply { status: number; headers: Readonly<Record<string, string>>; json: unknown; /** the raw bytes of a `download` answer */ body?: Buffer }
export interface AzGetOptions { /** an `Accept` value */ accept?: string; /** an `If-None-Match` value (a 304 answer has `json: undefined`) */ ifNoneMatch?: string; /** `eventual`: the Graph `ConsistencyLevel` header that `$count` and some `$expand` queries need; only for graph.microsoft.com */ consistencyLevel?: 'eventual'; /** read the answer as bytes (at most `maxBytes`); a redirect to a file host on the SharePoint allowlist is followed once, WITHOUT the Authorization header */ download?: { maxBytes: number } }
export interface AzClient {
  /** Any method: only GET is allowed, anything else is a `read_only` error before a token is asked for. */
  request(method: string, url: string, opts?: AzGetOptions): Promise<AzReply>;
  get(url: string, opts?: AzGetOptions): Promise<AzReply>;
  /** The bytes of a file (Graph `/content`): see AzGetOptions.download. */
  download?(url: string, maxBytes: number): Promise<AzReply>;
}
export interface AzClientOptions {
  tokens: AzTokenSource;
  /** the tenant (lower-case GUID) tokens are asked for; undefined: the Azure CLI's default */
  tenant?: string | undefined;
  /** a refusal reason for a request this client must not make (azRunner binds one target), or null */
  scope?: (host: string, path: string) => string | null;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** treat a 503 like a 429 (SharePoint throttles with either, both with Retry-After) */ retryUnavailable?: boolean;
  maxRetries?: number; backoffMs?: number; maxSleepSeconds?: number; timeoutMs?: number; maxBodyBytes?: number;
}
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** The threads of a long-lived pull request come in one answer with no paging, and pass 64 MiB in a real repository. */
const ADO_MAX_BODY_BYTES = 256 * 1024 * 1024;
const HEADER_VALUE = /^[\x20-\x7e]{1,200}$/;

// A body is read in chunks and abandoned as soon as it passes the cap (a hostile server cannot make the client buffer an endless body).
async function readBody(res: Response, max: number, where: string): Promise<string> {
  if (!res.body || typeof res.body.getReader !== 'function') { const t = await res.text(); if (Buffer.byteLength(t) > max) throw new AzError('too_large', `the answer on ${where} is over ${max} bytes`); return t; }
  const reader = res.body.getReader(), chunks: Uint8Array[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new AzError('too_large', `the answer on ${where} is over ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readBytes(res: Response, max: number, where: string): Promise<Buffer> {
  if (!res.body || typeof res.body.getReader !== 'function') { const b = Buffer.from(await res.arrayBuffer()); if (b.length > max) throw new AzError('too_large', `the answer on ${where} is over ${max} bytes`); return b; }
  const reader = res.body.getReader(), chunks: Uint8Array[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new AzError('too_large', `the answer on ${where} is over ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
// Where the pre-authenticated download URL of a Graph `/content` answer may point: SharePoint and OneDrive file hosts only, https, no user name, no port.
const DOWNLOAD_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:sharepoint\.(?:com|us|cn|de)|sharepoint-df\.com|1drv\.com|microsoftpersonalcontent\.com)$/;
function downloadTarget(location: string | null): string {
  let u: URL;
  try { u = new URL(location ?? ''); } catch { throw new AzError('redirect', 'redirect refused: the download address is not a URL'); }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '' || location === null || location.length > MAX_URL || !DOWNLOAD_HOST.test(u.hostname.toLowerCase())) throw new AzError('redirect', `redirect refused: ${oneLine(redact(u.hostname), 60)} is not a SharePoint or OneDrive file host`);
  return u.href;
}

/** The read-only client. Tokens come only from `tokens`; the Authorization header is built here and never leaves this function. */
export function makeAzClient({ tokens, tenant, scope, fetchImpl, sleep, random, retryUnavailable = false, maxRetries = 4, backoffMs = 1000, maxSleepSeconds = 120, timeoutMs = 30_000, maxBodyBytes = MAX_BODY_BYTES }: AzClientOptions): AzClient {
  if (tenant !== undefined && !GUID_RE.test(tenant)) throw new AzError('bad_url', 'azure: the tenant must be a GUID');
  const tn = tenant?.toLowerCase();
  const fetchFn = fetchImpl ?? ((u: string, i: RequestInit) => globalThis.fetch(u, i)), sleepFn = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), rnd = random ?? Math.random;

  async function request(method: string, url: string, opts: AzGetOptions = {}): Promise<AzReply> {
    if (method !== 'GET') throw new AzError('read_only', `blocked: ${oneLine(redact(method), 12)} is not allowed; this reader only sends GET`);
    const u = parseUrl(url), shown = oneLine(`${u.host}${u.path}`, 80);
    const refused = scope?.(u.host, u.path) ?? null;
    if (refused !== null) throw new AzError('out_of_scope', `blocked: ${refused}`);
    for (const v of [opts.accept, opts.ifNoneMatch]) if (v !== undefined && !HEADER_VALUE.test(v)) throw new AzError('bad_url', 'blocked: a header value is not plain');
    if (opts.consistencyLevel !== undefined && (opts.consistencyLevel !== 'eventual' || u.host !== 'graph.microsoft.com')) throw new AzError('bad_url', 'blocked: ConsistencyLevel is only `eventual`, and only for Microsoft Graph');
    const resource = AZ_HOSTS[u.host] as string; // parseUrl checked the host
    let refreshed = false, dropped = 0;
    for (let attempt = 0; ; attempt++) {
      const token = await tokens.get(tn, resource);
      let res: Response;
      try {
        res = await fetchFn(u.href, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${token}`, Accept: opts.accept ?? 'application/json', ...(opts.ifNoneMatch !== undefined ? { 'If-None-Match': opts.ifNoneMatch } : {}), ...(opts.consistencyLevel !== undefined ? { ConsistencyLevel: opts.consistencyLevel } : {}) } });
      } catch (e) {
        // a GET is safe to repeat: a dropped connection is tried twice more (a timeout is not, it has already cost the whole wait)
        if ((e as Error)?.name !== 'TimeoutError' && dropped++ < 2) { await sleepFn(backoffMs * dropped); continue; }
        throw new AzError('network', `network error on GET ${shown}: ${(e as Error)?.name === 'TimeoutError' ? 'timeout' : oneLine(redact((e as Error)?.message), 120)}`);
      }
      const drain = async (): Promise<void> => { try { await res.body?.cancel(); } catch { /* ignore */ } };
      if (opts.download !== undefined && [301, 302, 303, 307, 308].includes(res.status)) { // a Graph /content answer: follow once to a file host, never with the token
        const to = downloadTarget(res.headers.get('location'));
        await drain();
        let file: Response;
        try { file = await fetchFn(to, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: '*/*' } }); }
        catch (e) { throw new AzError('network', `network error on the download of GET ${shown}: ${(e as Error)?.name === 'TimeoutError' ? 'timeout' : oneLine(redact((e as Error)?.message), 120)}`); }
        if (!file.ok) { try { await file.body?.cancel(); } catch { /* ignore */ } throw new AzError(file.status === 403 ? 'forbidden' : file.status === 404 ? 'not_found' : 'http', `the file host answered ${file.status} on the download of GET ${shown}`, file.status); }
        const body = await readBytes(file, opts.download.maxBytes, `the download of GET ${shown}`).catch((e) => { if (e instanceof AzError) throw e; throw new AzError('network', `network error reading the download of GET ${shown}`); });
        return { status: file.status, headers: {}, json: undefined, body };
      }
      if ((res.status >= 300 && res.status < 400 && res.status !== 304) || res.type === 'opaqueredirect') { await drain(); throw new AzError('redirect', `redirect refused on GET ${shown} (status ${res.status}); the token is never forwarded`, res.status); }
      if (res.status === 401 && !refreshed) { await drain(); refreshed = true; tokens.forget(tn, resource); continue; } // the token expired: one fresh one
      if (res.status === 429 || (res.status === 503 && retryUnavailable)) {
        await drain();
        const ra = Number(res.headers.get('retry-after')), raOk = res.headers.get('retry-after') !== null && Number.isFinite(ra) && ra >= 0;
        if (raOk && ra > maxSleepSeconds) throw new AzError('rate_limit_wait', `rate limited, Retry-After ${ra}s exceeds the ${maxSleepSeconds}s limit; stopping`, res.status);
        if (attempt >= maxRetries) throw new AzError('rate_limited', `rate limited after ${maxRetries} retries`, res.status);
        await sleepFn(Math.round(Math.max(raOk ? ra * 1000 : 0, backoffMs * 2 ** attempt * (0.7 + 0.6 * rnd())))); // Retry-After is a minimum
        continue;
      }
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { if (k !== 'set-cookie' && k !== 'authorization') headers[k.toLowerCase()] = v; });
      if (res.status === 304) { await drain(); return { status: 304, headers, json: undefined }; }
      if (!res.ok) {
        let extra = '';
        if (res.status === 400 || res.status === 403 || res.status === 404) { // the message of the error body is untrusted: one line, capped, redacted
          try { const j = JSON.parse(await readBody(res, 64 * 1024, shown)) as { message?: unknown; error?: { message?: unknown } }; const m = j.error?.message ?? j.message; if (typeof m === 'string') extra = `: ${oneLine(redact(m), 200)}`; } catch { /* no detail */ }
        } else await drain();
        const code = ({ 400: 'bad_request', 401: 'auth', 403: 'forbidden', 404: 'not_found', 410: 'gone' } as Record<number, AzErrorCode>)[res.status] ?? 'http';
        throw new AzError(code, `the service answered ${res.status} on GET ${shown}${extra}`, res.status);
      }
      if (opts.download !== undefined) { const body = await readBytes(res, opts.download.maxBytes, `GET ${shown}`).catch((e) => { if (e instanceof AzError) throw e; throw new AzError('network', `network error reading the answer to GET ${shown}`); }); return { status: res.status, headers, json: undefined, body }; }
      const text = await readBody(res, maxBodyBytes, `GET ${shown}`).catch((e) => {
        if (e instanceof AzError) throw e;
        throw new AzError('network', `network error reading the answer to GET ${shown}: ${(e as Error)?.name === 'TimeoutError' ? 'timeout' : oneLine(redact((e as Error)?.message), 120)}`);
      });
      if (text.trim() === '') return { status: res.status, headers, json: null };
      try { return { status: res.status, headers, json: JSON.parse(text) as unknown }; } catch { throw new AzError('bad_json', `the service answered ${res.status} with a non-JSON body on GET ${shown}`); }
    }
  }
  return Object.freeze({ request, get: (url: string, opts?: AzGetOptions) => request('GET', url, opts), download: (url: string, maxBytes: number) => request('GET', url, { download: { maxBytes } }) });
}

// ---------------------------------------------------------------- bound to one trusted target
export interface AzDeps { exec: AzExec; env?: Env; tenant?: string; fetchImpl?: AzClientOptions['fetchImpl']; sleep?: AzClientOptions['sleep']; random?: AzClientOptions['random']; now?: () => number }
const lc = (s: string): string => s.toLowerCase();

/**
 * The client for ONE trusted target: `proof` is what lib/fetch/trust.ts proveTrusted returned for `ado:ORG`, `azure:SUBSCRIPTION` or
 * `entra:TENANT`. Without it (null, a copy, a hand-built object, another system) nothing is asked for and every request is refused. The proof
 * binds the host and the scope: an Azure DevOps request must be under /ORG/, an ARM request under /subscriptions/SUBSCRIPTION, a Graph request
 * is made with a token for TENANT. `deps.tenant` (a GUID) picks the directory of an ado or azure token; the Azure CLI's default otherwise.
 */
export function azRunner(proof: SiteProof | null, deps: AzDeps): AzClient {
  const t = isSiteProof(proof) ? proof.target : '', i = t.indexOf(':'), sys = t.slice(0, i), name = t.slice(i + 1);
  const known = i > 0 && (sys === 'ado' || sys === 'azure' || sys === 'entra' || sys === 'sharepoint');
  const refuse = (): never => { throw new AzError('not_trusted', 'the target is not trusted (plangraph setup trust ado:ORG, azure:SUBSCRIPTION, entra:TENANT or sharepoint:TENANT)'); };
  if (!known) return Object.freeze({ request: async () => refuse(), get: async () => refuse(), download: async () => refuse() });
  const scope = (host: string, path: string): string | null => {
    if (sys === 'ado') return host === 'dev.azure.com' && lc(path.split('/')[1] as string) === lc(name) ? null : 'the request is not for the trusted Azure DevOps organization';
    if (sys === 'azure') return host === 'management.azure.com' && (lc(path) === `/subscriptions/${lc(name)}` || lc(path).startsWith(`/subscriptions/${lc(name)}/`)) ? null : 'the request is not for the trusted subscription';
    return host === 'graph.microsoft.com' ? null : 'the request is not for Microsoft Graph';
  };
  const tenant = sys === 'entra' || sys === 'sharepoint' ? name : deps.tenant;
  return makeAzClient({ tokens: azTokenSource(deps.exec, deps.env ?? {}, deps.now), tenant, scope, ...(sys === 'sharepoint' ? { retryUnavailable: true } : {}), ...(sys === 'ado' ? { maxBodyBytes: ADO_MAX_BODY_BYTES, timeoutMs: 120_000 } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.random ? { random: deps.random } : {}) });
}

// ---------------------------------------------------------------- paging
export type AzPaging = 'ado-skip' | 'ado-token' | 'arm' | 'graph';
export interface AzPage { items: unknown[]; reply: AzReply }
const MAX_PAGES = 5000;

/**
 * The pages of one list, in order. `ado-skip`: `$top`/`$skip` (stops on a short page). `ado-token`: `continuationToken` from the
 * `x-ms-continuationtoken` header or the body. `arm`: `nextLink`. `graph`: `@odata.nextLink`. A next link must be https, on the host of the
 * first request and not the one just read, so an answer cannot send the token elsewhere. The list is `value` (an array) or the body itself.
 */
export async function* azPages(get: AzClient['get'], url: string, style: AzPaging, opts: { pageSize?: number; maxPages?: number; accept?: string } = {}): AsyncGenerator<AzPage> {
  const pageSize = opts.pageSize ?? 1000, maxPages = opts.maxPages ?? MAX_PAGES;
  const first = parseUrl(url), base = new URL(first.href);
  const itemsOf = (j: unknown): unknown[] => (Array.isArray(j) ? j : j !== null && typeof j === 'object' && Array.isArray((j as { value?: unknown }).value) ? (j as { value: unknown[] }).value : []);
  const link = (j: unknown, name: string): string | undefined => { const v = j !== null && typeof j === 'object' ? (j as Record<string, unknown>)[name] : undefined; return typeof v === 'string' && v !== '' ? v : undefined; };
  let next: string | undefined = first.href, skip = 0, token: string | undefined;
  for (let n = 0; next !== undefined; n++) {
    if (n >= maxPages) throw new AzError('bad_page', `more than ${maxPages} pages; stopping`);
    let at: string = next;
    if (style === 'ado-skip') { const u = new URL(base); u.searchParams.set('$top', String(pageSize)); u.searchParams.set('$skip', String(skip)); at = u.href; }
    if (style === 'ado-token') { const u = new URL(base); u.searchParams.set('$top', String(pageSize)); if (token !== undefined) u.searchParams.set('continuationToken', token); at = u.href; }
    const reply: AzReply = await get(at, opts.accept === undefined ? undefined : { accept: opts.accept });
    const items = itemsOf(reply.json);
    yield { items, reply };
    if (style === 'ado-skip') { skip += items.length; next = items.length > 0 && items.length >= pageSize ? at : undefined; continue; }
    if (style === 'ado-token') { const h = reply.headers['x-ms-continuationtoken'], b = link(reply.json, 'continuationToken'), t = h !== undefined && h !== '' ? h : b; if (t !== undefined && t === token) throw new AzError('bad_page', 'the continuation token did not change'); token = t; next = t === undefined ? undefined : at; continue; }
    const l = link(reply.json, style === 'arm' ? 'nextLink' : '@odata.nextLink');
    if (l === undefined) { next = undefined; continue; }
    const p = parseUrl(l); // the same rules as any request: https, allowlisted host, plain path
    if (p.host !== first.host) throw new AzError('bad_page', `the next link names another host (${oneLine(p.host, 60)}); refused`);
    if (p.href === at) throw new AzError('bad_page', 'the next link is the page just read');
    next = p.href;
  }
}
