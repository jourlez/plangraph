// A Confluence Cloud v2 double for the source tests: an injected fetch that serves the routes the adapter reads (spaces, pages with cursor links, one page, labels) from a small
// synthetic world. No network. `calls` records every request.
import { makeClient } from '../../lib/jira/client.ts';
import type { JiraClient } from '../../lib/jira/types.ts';

type O = Record<string, any>;
export const CLOUD = '11111111-2222-3333-4444-555555555555';
export const SITE = 'https://acme.atlassian.net';
export const NOW = new Date('2026-06-15T00:00:00.000Z');

export interface World { spaces: Array<{ id: string; key: string; name: string }>; pages: Record<string, O> }
export interface DoubleOptions {
  /** the first N page-route requests answer 429 with Retry-After 2 */
  rateLimit?: number;
  /** ids whose label route answers 403 */
  labelsForbidden?: string[];
  /** ids whose page route answers 403 */
  pageForbidden?: string[];
  /** space keys whose list answers 403 */
  listForbidden?: string[];
}
export interface Double { fetch: (url: string, init: RequestInit) => Promise<Response>; calls: string[]; sleeps: number[]; world: World; opts: DoubleOptions }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const page = (id: string, spaceId: string, title: string, modified: string, body: string, extra: O = {}): O => ({
  id, status: 'current', title, spaceId, parentId: null, createdAt: '2026-01-01T00:00:00.000Z', version: { createdAt: modified, number: 3 }, _links: { webui: `/spaces/ENG/pages/${id}/${title.replace(/\W+/g, '+')}` },
  _body: body, labels: [], ...extra,
});

export function acmeWorld(): World {
  return {
    spaces: [{ id: '1001', key: 'ENG', name: 'Engineering' }, { id: '1002', key: 'OPS', name: 'Operations' }],
    pages: {
      '11': page('11', '1001', 'Architecture', '2026-06-01T10:00:00.000Z', '<h1>Architecture</h1><p>See ACME-12 and ACME-15.</p><h2>Data</h2><ac:structured-macro ac:name="code"><ac:plain-text-body>hidden</ac:plain-text-body></ac:structured-macro><p>Orders &amp; billing</p>', { labels: ['design', 'core'] }),
      '12': page('12', '1001', 'Runbook', '2026-06-05T10:00:00.000Z', '<h1>Runbook</h1><p>Page the on-call. ACME-20.</p>', { labels: ['ops'] }),
      '13': page('13', '1001', 'Notes', '2026-05-01T10:00:00.000Z', '<p>Plain notes, no tickets.</p>'),
      '14': page('14', '1001', 'Roadmap', '2026-06-10T10:00:00.000Z', '<h1>Roadmap</h1><p>ACME-30</p>'),
      '15': page('15', '1001', 'Old', '2026-04-01T10:00:00.000Z', '<p>Old page.</p>'),
      '21': page('21', '1002', 'Oncall', '2026-06-02T10:00:00.000Z', '<p>Rota.</p>'),
    },
  };
}

export function confluenceDouble(world: World = acmeWorld(), opts: DoubleOptions = {}): Double {
  const calls: string[] = [], sleeps: number[] = [];
  let limited = opts.rateLimit ?? 0;
  const listed = (spaceId: string, sort: string): O[] => {
    const all = Object.values(world.pages).filter((p) => p.spaceId === spaceId && p.status !== 'deleted' && p.status !== 'trashed' && !p._hidden);
    const key = (p: O): string => (sort === '-modified-date' ? p.version.createdAt : p.id.padStart(20, '0'));
    return all.sort((a, b) => (key(a) < key(b) ? (sort.startsWith('-') ? 1 : -1) : sort.startsWith('-') ? -1 : 1));
  };
  const out = (p: O, bodyFormat: string | null): O => {
    const { _body, labels, _hidden, ...rest } = p;
    return { ...rest, ...(bodyFormat === 'storage' ? { body: { storage: { representation: 'storage', value: _body } } } : bodyFormat === 'atlas_doc_format' ? { body: { atlas_doc_format: { representation: 'atlas_doc_format', value: JSON.stringify(p._adf ?? { type: 'doc', version: 1, content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: p.title }] }, { type: 'paragraph', content: [{ type: 'text', text: 'See ACME-99.' }] }] }) } } } : {}) };
  };
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url), path = u.pathname.replace(`/ex/confluence/${CLOUD}`, ''), q = u.searchParams;
    calls.push(`${init.method ?? 'GET'} ${path}${u.search}`);
    if (limited > 0) { limited--; return json({}, 429, { 'retry-after': '2' }); }
    let m: RegExpExecArray | null;
    if (path === '/wiki/api/v2/spaces') {
      const want = (q.get('keys') ?? '').split(',');
      return json({ results: world.spaces.filter((s) => want.includes(s.key)) });
    }
    if (path === '/wiki/api/v2/pages') {
      const sp = world.spaces.find((s) => s.id === q.get('space-id'));
      if (sp && opts.listForbidden?.includes(sp.key)) return json({ message: 'forbidden' }, 403);
      const limit = Number(q.get('limit') ?? 25), start = q.get('cursor') ? Number(q.get('cursor')!.slice(1)) : 0, all = listed(q.get('space-id') ?? '', q.get('sort') ?? 'id');
      const slice = all.slice(start, start + limit), next = start + limit < all.length ? `/wiki/api/v2/pages?cursor=c${start + limit}&limit=${limit}&sort=${q.get('sort')}&space-id=${q.get('space-id')}` : undefined;
      return json({ results: slice.map((p) => out(p, q.get('body-format'))), _links: { ...(next ? { next } : {}), base: SITE } });
    }
    if ((m = /^\/wiki\/api\/v2\/pages\/(\d+)\/labels$/.exec(path))) {
      if (opts.labelsForbidden?.includes(m[1]!)) return json({ message: 'forbidden' }, 403);
      return json({ results: ((world.pages[m[1]!]?.labels ?? []) as string[]).map((name, i) => ({ id: String(i), name, prefix: 'global' })) });
    }
    if ((m = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(path))) {
      if (opts.pageForbidden?.includes(m[1]!)) return json({ message: 'forbidden' }, 403);
      const p = world.pages[m[1]!];
      return p && !p._missing ? json(out(p, null)) : json({ message: 'not found' }, 404);
    }
    return json({ message: `no route ${path}` }, 404);
  };
  return { fetch: fetchImpl, calls, sleeps, world, opts };
}

export function doubleClient(d: Double): JiraClient {
  return makeClient({ baseConfig: { mode: 'scoped', cloudId: CLOUD }, creds: { email: 'ada.test@example.invalid', token: 'ATATT3xFAKE0123456789abcdefSECRETVALUE' }, fetchImpl: d.fetch as never, sleep: async (ms) => { d.sleeps.push(ms); }, now: () => NOW.getTime(), backoffMs: 1 });
}
