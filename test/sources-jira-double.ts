// A Jira Cloud double for the source tests: an injected fetch that answers the REST routes the adapter reads from the synthetic acme world
// (test/helpers/acme.ts). No network. `calls` records every request so tests can say what was and was not read.
import { buildJira, issueChangelogPage, jiraIssue, pageByToken } from './helpers/acme.ts';
import type { AcmeJira } from './helpers/acme.ts';
import { makeClient } from '../lib/jira/client.ts';
import type { JiraClient } from '../lib/jira/types.ts';
import type { IdentityObservation, SourceContext } from '../lib/sources/port.ts';

type O = Record<string, any>;
export const CLOUD = '11111111-2222-3333-4444-555555555555';
export const SITE = 'https://acme.atlassian.net';
export const NOW = new Date('2026-06-15T00:00:00.000Z');

export interface DoubleOptions {
  /** key -> how many comments the search answer keeps (the rest must be read from the comment route) */
  truncateComments?: Record<string, number>;
  /** the first request that carries a nextPageToken gets a 400 (an expired token) */
  refuseTokens?: boolean;
  /** keys that answer 404 (deleted) */
  deleted?: string[];
  /** status codes to answer before the real answer, in order, for the next requests (429 with Retry-After: 2) */
  rateLimit?: number;
  /** issues stored in the account but hidden from search (a permission gap) */
  hidden?: string[];
  /** keys whose remotelink route answers 403 */
  remoteForbidden?: string[];
  timeZone?: string;
}
export interface Double { fetch: (url: string, init: RequestInit) => Promise<Response>; calls: string[]; bodies: O[]; world: AcmeJira; sleeps: number[]; stats: { maxInflight: number } }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const keyNum = (k: string): number => Number(k.slice(k.lastIndexOf('-') + 1));

export function jiraDouble(opts: DoubleOptions = {}, world: AcmeJira = buildJira()): Double {
  const calls: string[] = [], bodies: O[] = [], sleeps: number[] = [];
  let limited = opts.rateLimit ?? 0;
  const statuses = (world.statuses as O).ACME[0].statuses as O[];
  const stats = { maxInflight: 0 };
  let inflight = 0;
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    inflight++; stats.maxInflight = Math.max(stats.maxInflight, inflight);
    try { await Promise.resolve(); return await route(url, init); } finally { inflight--; }
  };
  const route = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url), path = u.pathname.replace(`/ex/jira/${CLOUD}`, '');
    const method = init.method ?? 'GET', q = u.searchParams;
    calls.push(`${method} ${path}${u.search}`);
    const body: O = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (init.body) bodies.push(body);
    if (limited > 0 && path !== '/rest/api/3/myself') { limited--; return json({}, 429, { 'retry-after': '2' }); }
    let m: RegExpExecArray | null;
    if (path === '/rest/api/3/myself') return json({ accountId: 'acme-acct-0001', active: true, timeZone: opts.timeZone ?? 'UTC' });
    if (path === '/rest/api/3/field') return json(world.fields);
    if (path === '/rest/api/3/status') return json(statuses);
    if (path === '/rest/api/3/project/search') return json({ ...(world.projects as O), startAt: 0, maxResults: 50 });
    if ((m = /^\/rest\/api\/3\/project\/([A-Z0-9]+)\/versions$/.exec(path))) return json((world.versions as O)[m[1]!] ?? []);
    if (path === '/rest/api/3/workflows/search') return json(world.workflows);
    if (path === '/rest/agile/1.0/board') return json({ ...(world.boards as O), values: (world.boards as O).values.filter((b: O) => b.location.projectKey === q.get('projectKeyOrId')) });
    if ((m = /^\/rest\/agile\/1\.0\/board\/(\d+)\/sprint$/.exec(path))) return json((world.sprints as O)[m[1]!] ?? { values: [], isLast: true });
    if (path === '/rest/api/3/search/approximate-count') { const where = String(body.jql); return json({ count: visible(where).length }); }
    if (path === '/rest/api/3/search/jql' && method === 'POST') {
      if (opts.refuseTokens && body.nextPageToken) return json({ errorMessages: ['The next page token is invalid or expired.'] }, 400);
      const keys = visible(String(body.jql));
      const page = pageByToken(keys, Number(body.maxResults ?? 50), body.nextPageToken);
      const issues = page.values.map((k) => {
        const iss = structuredClone(world.issues[k]!) as O;
        const cut = opts.truncateComments?.[k];
        if (cut !== undefined) iss.fields.comment = { ...iss.fields.comment, comments: iss.fields.comment.comments.slice(0, cut), maxResults: cut };
        if (String(body.expand ?? '').includes('changelog')) { const h = world.changelogs[k]!; iss.changelog = { startAt: 0, maxResults: Math.min(100, h.length), total: h.length, histories: h.slice(0, 100) }; }
        return iss;
      });
      return json({ issues, ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}), isLast: page.isLast });
    }
    if ((m = /^\/rest\/api\/3\/issue\/([A-Z0-9]+-\d+)(\/changelog|\/comment|\/remotelink|\/worklog)?$/.exec(path))) {
      const key = m[1]!, sub = m[2];
      if (opts.deleted?.includes(key)) return json({ errorMessages: ['Issue does not exist or you do not have permission to see it.'] }, 404);
      const iss = jiraIssue(world, key);
      if (!iss) return json({ errorMessages: ['Issue does not exist'] }, 404);
      if (!sub) return json(iss);
      const start = Number(q.get('startAt') ?? 0), max = Number(q.get('maxResults') ?? 100);
      if (sub === '/changelog') return json(issueChangelogPage(world, key, start, max));
      if (sub === '/comment') { const all = world.comments[key]?.comments ?? []; return json({ startAt: start, maxResults: max, total: all.length, comments: all.slice(start, start + max) }); }
      if (sub === '/worklog') { const all = world.worklogs[key]?.worklogs ?? []; return json({ startAt: start, maxResults: max, total: all.length, worklogs: all.slice(start, start + max) }); }
      if (opts.remoteForbidden?.includes(key)) return json({ errorMessages: ['forbidden'] }, 403);
      return json(world.remotelinks[key] ?? []);
    }
    return json({ errorMessages: [`unrouted ${method} ${path}`] }, 404);
  };
  /** Keys a JQL returns: the project, an optional `updated >=` (read as UTC) and an optional `key >` lower bound, in key order. */
  function visible(jql: string): string[] {
    const proj = /project = "([A-Z0-9]+)"/.exec(jql)?.[1];
    const upd = /updated >= "(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})"/.exec(jql);
    const lower = /key > "([A-Z0-9]+-\d+)"/.exec(jql)?.[1];
    return world.order.filter((k) => (!proj || k.startsWith(`${proj}-`)) && !opts.hidden?.includes(k)
      && (!upd || Date.parse(world.issues[k]!.fields.updated.replace('+0000', 'Z')) >= Date.parse(`${upd[1]}T${upd[2]}:${upd[3]}:00Z`))
      && (!lower || keyNum(k) > keyNum(lower)));
  }
  return { fetch: fetchImpl, calls, bodies, world, sleeps, stats };
}

/** A real read-only client (so the allowlist is exercised) over the double. */
export function doubleClient(d: Double): JiraClient {
  return makeClient({ baseConfig: { mode: 'scoped', cloudId: CLOUD }, creds: { email: 'ada.test@example.invalid', token: 'ATATT3xFAKE0123456789abcdefSECRETVALUE' }, fetchImpl: d.fetch as never, sleep: async (ms) => { d.sleeps.push(ms); }, backoffMs: 1, random: () => 0.5, now: () => NOW });
}

export interface People { seen: IdentityObservation[]; ctx: SourceContext }
/** A context whose `person` records every observation and names the person by the observed name, so the ids are readable. */
export function context(now: Date = NOW): People {
  const seen: IdentityObservation[] = [];
  const slug = (o: IdentityObservation): string => `person:${(o.name ?? o.id ?? o.email ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  return { seen, ctx: { now: () => now, person: (o) => { seen.push(o); return slug(o); } } };
}
