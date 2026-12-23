// lib/jira/write.ts: the tracker WRITER, a separate module from the read-only client (lib/jira/client.ts, which stays read-only and pinned). It has its own
// allowlist (create, update, transition, delete, plus the two reads they need: a transition list and the create metadata), its own credential (the
// write token, never the read token: src/jira-tenant.ts writeCredentials) and a second gate of its own: `authorize` (the owner's operations, projects
// and maximum changes per run, from config.json tracker.authorize). With no authorize, an empty one, or no credentials, every write is refused here,
// whatever the caller passed. Retry with backoff on 429 and 5xx. No fs, no process, no console; secrets are redacted from every message.
import { oneLine } from '../sanitize.ts';
import { JiraError } from './error.ts';
import { validateBase } from './host.ts';
import { redact, registerSecret } from './redact.ts';
import { AUTH_MODES, isAuthMode } from './types.ts';
import type { ClientOptions, JiraErrorCode } from './types.ts';

type Json = Record<string, unknown>;

type WriteOp = 'create' | 'update' | 'transition' | 'delete';
const WRITE_OPS: readonly WriteOp[] = ['create', 'update', 'transition', 'delete'];
/** The owner's grant (config.json tracker.authorize): what may be written, where, and how much in one run. */
export interface Authorize { operations: readonly string[]; projects: readonly string[]; maxChanges: number }

/** The authorize block of a config, or null when it is absent, empty or malformed (null refuses every write). */
export function parseAuthorize(v: unknown): Authorize | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const ops = Array.isArray(o.operations) ? o.operations.filter((x): x is WriteOp => typeof x === 'string' && (WRITE_OPS as readonly string[]).includes(x)) : [];
  const projects = Array.isArray(o.projects) ? o.projects.filter((x): x is string => typeof x === 'string' && /^[A-Z][A-Z0-9_]{0,23}$/.test(x)) : [];
  const max = o.max_changes;
  if (ops.length === 0 || projects.length === 0 || typeof max !== 'number' || !Number.isInteger(max) || max < 1) return null;
  return { operations: [...new Set(ops)], projects: [...new Set(projects)], maxChanges: max };
}

export interface WriterOptions extends ClientOptions { authorize?: Authorize | null }
interface CreateResult { key: string; id?: string }
export interface JiraWriter {
  readonly mode: string;
  /** writes sent so far by this writer */
  readonly sent: () => number;
  create(project: string, fields: Record<string, unknown>, opts?: { findExisting?: () => Promise<string | null> }): Promise<CreateResult>;
  update(key: string, fields: Record<string, unknown>): Promise<void>;
  transition(key: string, to: string): Promise<{ id: string; name: string }>;
  remove(key: string): Promise<void>;
  /** the field ids a create of this issue type accepts in this project (create metadata) */
  createFields(project: string, issueType: string): Promise<Set<string> & { /** the fields the tracker requires and has no default for: id to display name */ required: Map<string, string> }>;
}

const K = '[A-Z][A-Z0-9]*-\\d+';
const rules = (api: string): Array<[string, RegExp, WriteOp | null]> => [
  ['POST', new RegExp(`^${api}/issue$`), 'create'],
  ['PUT', new RegExp(`^${api}/issue/${K}$`), 'update'],
  ['DELETE', new RegExp(`^${api}/issue/${K}$`), 'delete'],
  ['POST', new RegExp(`^${api}/issue/${K}/transitions$`), 'transition'],
  ['GET', new RegExp(`^${api}/issue/${K}/transitions$`), null],
  ['GET', new RegExp(`^${api}/issue/createmeta/[A-Z][A-Z0-9_]*/issuetypes(?:/\\d+)?$`), null],
];
const MAX_BODY = 4 * 1024 * 1024;

export function makeWriter({ baseConfig = {}, creds, fetchImpl, sleep, now: _now, random, log, dcHosts, siteHosts, allowInsecureLocalhostForTests = false, maxRetries = 4, backoffMs = 1000, maxSleepSeconds = 120, timeoutMs = 30000, authorize = null }: WriterOptions = {}): JiraWriter {
  const mode = baseConfig.auth?.mode ?? baseConfig.mode ?? AUTH_MODES.SCOPED;
  if (!isAuthMode(mode)) throw new JiraError('bad_config', 'auth.mode must be scoped, site-token or datacenter');
  const dc = mode === AUTH_MODES.DATACENTER;
  const url = baseConfig.baseUrl ?? (mode === AUTH_MODES.SCOPED ? 'https://api.atlassian.com' : '');
  const base = validateBase(url, { mode, dcHosts, siteHosts, allowInsecureLocalhostForTests });
  let prefix = '';
  if (mode === AUTH_MODES.SCOPED) {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(String(baseConfig.cloudId || ''))) throw new JiraError('bad_config', 'scoped mode needs a cloudId (see docs/JIRA.md)');
    prefix = `/ex/jira/${baseConfig.cloudId}`;
  }
  if (!creds || !creds.token || (!dc && !creds.email)) throw new JiraError('no_credentials', 'no write credential: every write is refused (see docs/JIRA.md, Writing to the tracker)');
  const token = String(creds.token), email = String(creds.email || '');
  registerSecret({ raw: token }); if (!dc) registerSecret(Buffer.from(`${email}:${token}`).toString('base64'));
  const authHeader = dc ? `Bearer ${token}` : `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  const fetchFn = fetchImpl ?? globalThis.fetch, sleepFn = sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))), rnd = random ?? Math.random;
  const api = dc ? '/rest/api/2' : '/rest/api/3', table = rules(api);
  const say = (s: string): void => { if (log) log(redact(s)); };
  let sent = 0;

  const refuse = (msg: string): never => { throw new JiraError('not_authorized', msg); };
  /** The second gate: the owner's grant. Counted per writer, so a run cannot exceed max_changes whatever the caller does. */
  function gate(op: WriteOp, key: string): void {
    if (authorize === null || authorize.operations.length === 0 || authorize.projects.length === 0) refuse(`write refused: config.json tracker.authorize is absent or empty (docs/JIRA.md)`);
    const a = authorize as Authorize;
    if (!a.operations.includes(op)) refuse(`write refused: ${op} is not in tracker.authorize operations`);
    const project = key.split('-')[0] as string;
    if (!a.projects.includes(project)) refuse(`write refused: project ${oneLine(project, 30)} is not in tracker.authorize projects`);
    if (sent >= a.maxChanges) refuse(`write refused: tracker.authorize max_changes (${a.maxChanges}) reached for this run`);
  }

  async function request(method: string, path: string, body: unknown, hook?: () => Promise<string | null>): Promise<{ status: number; json: Json; found?: string }> {
    const safe = redact(String(path)).slice(0, 80);
    const rule = typeof path === 'string' && /^\/[A-Za-z0-9/._-]*$/.test(path) ? table.find(([m, re]) => m === method && re.test(path)) : undefined;
    if (!rule) throw new JiraError('write_refused', `blocked: ${method} ${safe} is not on the writer allowlist`);
    const target = `${base.origin}${base.basePath}${prefix}${path}`;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetchFn(target, { method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: authHeader, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined } as RequestInit);
      } catch (e) { throw new JiraError('network', `network error on ${method} ${safe}: ${e && (e as Error).name === 'TimeoutError' ? 'timeout' : redact(e && (e as Error).message)}`); }
      say(`${method} ${path} -> ${res.status}`);
      const drain = async (): Promise<void> => { try { await res.body?.cancel(); } catch { /* ignore */ } };
      if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') { await drain(); throw new JiraError('redirect', `redirect refused on ${method} ${safe}`, { status: res.status }); }
      if (res.status === 429 || res.status >= 500) {
        await drain();
        const ra = Number(res.headers.get('retry-after')), raOk = Number.isFinite(ra) && ra >= 0;
        if (res.status === 429 && raOk && ra > maxSleepSeconds) throw new JiraError('rate_limit_wait', `rate limited, Retry-After ${ra}s exceeds the ${maxSleepSeconds}s limit; stopping`, { status: 429 });
        if (attempt >= maxRetries) throw new JiraError(res.status === 429 ? 'rate_limited' : 'http', `Jira answered ${res.status} on ${method} ${safe} after ${maxRetries} retries`, { status: res.status });
        await sleepFn(Math.round(Math.max(raOk ? ra * 1000 : 0, backoffMs * 2 ** attempt * (0.7 + 0.6 * rnd()))));
        if (hook && res.status >= 500) { const found = await hook(); if (found !== null) return { status: 200, json: {}, found }; } // a create that may have landed: look before sending it again
        continue;
      }
      if (!res.ok) {
        let extra = '';
        if (res.status === 400) { try { const j = JSON.parse((await res.text()).slice(0, 64 * 1024)) as Json; const errs = j.errors && typeof j.errors === 'object' ? Object.entries(j.errors as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`) : []; extra = ': ' + oneLine([...(Array.isArray(j.errorMessages) ? j.errorMessages.map(String) : []), ...errs].join('; '), 240); } catch { /* no detail */ } } else await drain();
        const code = ({ 400: 'bad_request', 401: 'auth', 403: 'forbidden', 404: 'not_found' } as Record<number, JiraErrorCode>)[res.status] || 'http';
        throw new JiraError(code, `Jira answered ${res.status} on ${method} ${safe}${extra}`, { status: res.status });
      }
      let text = '';
      try { text = (await res.text()).slice(0, MAX_BODY); } catch (e) { throw new JiraError('network', `network error reading the answer to ${method} ${safe}: ${redact(e && (e as Error).message)}`); }
      if (text.trim() === '') return { status: res.status, json: {} };
      try { return { status: res.status, json: JSON.parse(text) as Json }; } catch { throw new JiraError('bad_json', `Jira answered ${res.status} with a non-JSON body on ${method} ${safe}`); }
    }
  }

  const writer: JiraWriter = {
    mode,
    sent: () => sent,
    async create(project, fields, opts = {}) {
      if (!/^[A-Z][A-Z0-9_]{0,23}$/.test(project)) throw new JiraError('bad_key', 'create needs a project key such as ABC');
      gate('create', `${project}-0`);
      sent++;
      const r = await request('POST', `${api}/issue`, { fields: { ...fields, project: { key: project } } }, opts.findExisting);
      if (r.found !== undefined) return { key: r.found };
      const key = r.json.key;
      if (typeof key !== 'string' || !new RegExp(`^${K}$`).test(key)) throw new JiraError('bad_json', 'Jira answered a create without an issue key');
      return { key, ...(typeof r.json.id === 'string' ? { id: r.json.id } : {}) };
    },
    async update(key, fields) { gate('update', key); sent++; await request('PUT', `${api}/issue/${key}`, { fields }); },
    async transition(key, to) {
      gate('transition', key);
      const list = await request('GET', `${api}/issue/${key}/transitions`, undefined);
      const all = Array.isArray(list.json.transitions) ? (list.json.transitions as Array<{ id?: unknown; name?: unknown; to?: { name?: unknown } }>) : [];
      const want = to.trim().toLowerCase();
      const hit = all.find((t) => typeof t.id === 'string' && (String(t.to?.name ?? '').toLowerCase() === want || String(t.name ?? '').toLowerCase() === want));
      if (!hit) throw new JiraError('bad_request', `no transition to ${oneLine(to, 60)} is open on ${key}: ${oneLine(all.map((t) => String(t.to?.name ?? t.name ?? '')).join(', '), 160)}`);
      sent++;
      await request('POST', `${api}/issue/${key}/transitions`, { transition: { id: hit.id } });
      return { id: String(hit.id), name: String(hit.to?.name ?? hit.name ?? to) };
    },
    async remove(key) { gate('delete', key); sent++; await request('DELETE', `${api}/issue/${key}`, undefined); },
    async createFields(project, issueType) {
      const types = await request('GET', `${api}/issue/createmeta/${project}/issuetypes`, undefined);
      const list = (Array.isArray(types.json.issueTypes) ? types.json.issueTypes : Array.isArray(types.json.values) ? types.json.values : []) as Array<{ id?: unknown; name?: unknown }>;
      const t = list.find((x) => String(x.name ?? '').toLowerCase() === issueType.toLowerCase());
      if (!t || !/^\d+$/.test(String(t.id))) throw new JiraError('bad_fields', `the project does not offer the issue type ${oneLine(issueType, 60)}`);
      const meta = await request('GET', `${api}/issue/createmeta/${project}/issuetypes/${String(t.id)}`, undefined);
      const fl = (Array.isArray(meta.json.fields) ? meta.json.fields : Array.isArray(meta.json.values) ? meta.json.values : []) as Array<{ fieldId?: unknown; key?: unknown; name?: unknown; required?: unknown; hasDefaultValue?: unknown }>;
      const id = (f: (typeof fl)[number]): string => String(f.fieldId ?? f.key ?? '');
      const required = new Map(fl.filter((f) => id(f) !== '' && f.required === true && f.hasDefaultValue !== true).map((f) => [id(f), String(f.name ?? id(f))]));
      return Object.assign(new Set(fl.map(id).filter(Boolean)), { required });
    },
  };
  return Object.freeze(writer);
}
