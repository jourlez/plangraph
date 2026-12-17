// lib/sources/confluence (index.ts and map.ts): the corners of the Confluence source that the double of sources-confluence.test.ts does not reach, on a scripted client:
// hostile paging, odd ids and dates, a delta that stops at the watermark, a key pass, and every answer the reconcile pass can get for a page that is no longer listed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraError } from '../lib/jira/error.ts';
import type { JiraClient } from '../lib/jira/types.ts';
import { createConfluenceSource } from '../lib/sources/confluence/index.ts';
import type { ConfluenceSourceOptions } from '../lib/sources/confluence/index.ts';
import { mapPage } from '../lib/sources/confluence/map.ts';
import type { MapEnv } from '../lib/sources/confluence/map.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { context } from './sources-jira-double.ts';
const xs = (r: unknown, k: string): unknown => ((r as { x?: Record<string, unknown> } | undefined)?.x ?? {})[k];

const NOW = new Date('2026-06-15T00:00:00.000Z');
const { ctx } = context(NOW);
type Q = Record<string, string>;
type Answer = unknown;
type Handler = (path: string, query: Q) => Answer | Promise<Answer>;
const client = (h: Handler, mode: 'cloud' | 'datacenter' = 'cloud'): JiraClient => ({ mode, request: async (_m: string, p: string, o?: { query?: Q }) => h(p.replace('/wiki/api/v2', ''), o?.query ?? {}) } as unknown as JiraClient);
const SPACES = { results: [{ id: '1', key: 'ENG', name: 'Engineering' }] };
const pg = (id: string | number, modified: string | undefined, body = '<p>text</p>', extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, status: 'current', title: `Page ${id}`, spaceId: '1', ...(modified ? { version: { createdAt: modified, number: 2 } } : {}), body: { storage: { value: body } }, ...extra,
});
const src = (h: Handler, over: Partial<ConfluenceSourceOptions> = {}) => createConfluenceSource({ client: client(h), tenant: 'acme', spaces: ['ENG'], labels: false, ...over });
const unit = { id: 'space:ENG', label: 'ENG' };
const base = (extra: Handler = () => ({ results: [] })): Handler => (p, q) => (p === '/spaces' ? SPACES : extra(p, q));
const notFound = new JiraError('not_found', 'gone');

test('a Data Center client is refused at construction', () => {
  assert.throws(() => createConfluenceSource({ client: client(() => ({}), 'datacenter'), tenant: 'acme', spaces: ['ENG'] }), /Cloud only/);
});
test('plan lists only valid, distinct space keys; an unknown unit and a space that is not visible are reported without a write', async () => {
  const s = createConfluenceSource({ client: client(base()), tenant: 'acme', spaces: ['ENG', 'ENG', 'bad key', 'OPS'] });
  assert.deepEqual((await s.plan(ctx)).map((u) => u.id), ['space:ENG', 'space:OPS']);
  const sink = memorySink();
  assert.match((await s.load({ id: 'team:x', label: 'x' }, sink, ctx)).errors[0] as string, /not a configured Confluence unit/);
  const none = await s.load({ id: 'space:OPS', label: 'OPS' }, sink, ctx);
  assert.equal(none.openItems[0]?.class, 'access');
  assert.equal(none.fetched, 0);
});
test('a space key matches the space list without regard to case; a numeric space id works', async () => {
  const seen: Q[] = [];
  const s = createConfluenceSource({ client: client((p, q) => { if (p === '/spaces') return { results: [{ id: 7, key: 'eng', name: 'e' }, { id: 'x', key: 'BAD' }, { key: 'NOID', id: '' }] }; seen.push(q); return { results: [pg(5, '2026-06-01T00:00:00Z')] }; }), tenant: 'acme', spaces: ['ENG'], labels: false });
  const r = await s.load(unit, memorySink(), ctx);
  assert.equal(r.fetched, 1);
  assert.equal(seen[0]?.['space-id'], '7');
});
test('errors of any shape are reported on the run, never thrown: a plain Error, a JiraError and a thrown string', async () => {
  const bad = (e: unknown) => src(base(() => { throw e; }));
  assert.match((await bad(new Error('boom')).load(unit, memorySink(), ctx)).errors.join(), /boom/);
  assert.match((await bad(new JiraError('http', 'down')).load(unit, memorySink(), ctx)).errors.join(), /http: down/);
  assert.match((await bad('plain').load(unit, memorySink(), ctx)).errors.join(), /plain/);
});
test('paging: a repeated cursor, an over-long cursor, a control-character cursor and a cursor-less link each end the list safely', async () => {
  const run = async (links: (n: number) => Record<string, unknown>) => { let n = 0; return src(base(() => ({ results: [pg(++n, '2026-06-01T00:00:00Z')], _links: links(n) }))).load(unit, memorySink(), ctx); };
  assert.match((await run(() => ({ next: '/wiki/api/v2/pages?cursor=same' }))).errors.join(), /cursor repeated/);
  assert.equal((await run(() => ({ next: `/p?cursor=${'a'.repeat(4001)}` }))).errors.length, 0);
  assert.equal((await run(() => ({ next: '/p?cursor=a%01b' }))).errors.length, 0);
  assert.equal((await run(() => ({ next: '/p?limit=5' }))).errors.length, 0);
  assert.equal((await run(() => ({ next: `/p?${'x'.repeat(9000)}` }))).errors.length, 0);
  assert.equal((await run(() => ({ next: 'http://[bad' }))).errors.length, 0);
  assert.equal((await run(() => ({ next: 7 }))).errors.length, 0);
});
test('paging: a server that never ends stops at the call bound', async () => {
  let n = 0;
  const r = await src(base(() => ({ results: [], _links: { next: `/p?cursor=c${++n}` } })), { maxPages: 2 }).load(unit, memorySink(), ctx);
  assert.match(r.errors.join(), /call bound reached/);
});
test('pages without a usable id are reported; numeric ids work; a page without any date still loads; a non-object answer reads as empty', async () => {
  const r = await src(base(() => ({ results: [pg('abc', '2026-06-01T00:00:00Z'), { title: 'no id' }, pg(8, undefined, '<p>x</p>', { createdAt: '2026-05-01T00:00:00Z' }), pg(9, undefined)] }))).load(unit, memorySink(), ctx);
  assert.equal(r.fetched, 2);
  assert.equal(r.errors.length, 2);
  const e = await src((p) => (p === '/spaces' ? SPACES : 'not an object')).load(unit, memorySink(), ctx);
  assert.equal(e.fetched, 0);
});
test('labels: names are sorted, a nameless label is dropped, 403 and 404 leave an access item, any other error stops the run', async () => {
  const mk = (labels: () => unknown) => src(base((p) => (p.endsWith('/labels') ? labels() : { results: [pg(3, '2026-06-01T00:00:00Z')] })), { labels: true });
  const sink = memorySink();
  await mk(() => ({ results: [{ name: 'zeta' }, { name: '' }, { name: 'alpha' }] })).load(unit, sink, ctx);
  assert.deepEqual(xs(sink.rows('doc')[0], 'confluence.labels'), ['alpha', 'zeta']);
  const f = await mk(() => { throw new JiraError('forbidden', 'no'); }).load(unit, memorySink(), ctx);
  assert.match(f.openItems[0]?.text ?? '', /labels of page 3 could not be read \(forbidden\)/);
  const n = await mk(() => { throw notFound; }).load(unit, memorySink(), ctx);
  assert.equal(n.openItems[0]?.class, 'access');
  const s = await mk(() => { throw new JiraError('http', 'x'); }).load(unit, memorySink(), ctx);
  assert.match(s.errors.join(), /http/);
});
test('max_pages: the newest pages are read, the rest is a limit item, nothing is marked gone and no watermark is kept', async () => {
  const s = src(base(() => ({ results: [pg(1, '2026-06-03T00:00:00Z'), pg(2, '2026-06-02T00:00:00Z'), pg(3, '2026-06-01T00:00:00Z')] })), { maxPages: 2 });
  const r = await s.load(unit, memorySink(), ctx);
  assert.equal(r.fetched, 2);
  assert.equal(r.openItems.some((i) => i.class === 'limit'), true);
  assert.equal(s.watermark(unit.id), undefined);
});
test('a page that stops naming a ticket has its stale documents edge marked gone; the page that still names it keeps it', async () => {
  let body = '<p>See ACME-1 and ACME-2</p>';
  const s = src(base(() => ({ results: [pg(4, '2026-06-01T00:00:00Z', body)] })));
  const sink = memorySink();
  await s.load(unit, sink, ctx);
  assert.equal(sink.rows('edge').length, 2);
  body = '<p>See ACME-1 only</p>';
  await s.load(unit, sink, ctx);
  assert.deepEqual(sink.gone('edge'), ['documents|confluence/acme/ENG:4|jira:ACME-2']);
});
test('delta: a read stops at the watermark minus the overlap, keeps an older watermark, and a clean full read sets one', async () => {
  const pages = [pg(1, '2026-06-10T00:00:00Z'), pg(2, '2026-06-05T00:00:00Z'), pg(3, '2026-05-01T00:00:00Z'), pg(5, undefined)];
  let calls = 0;
  const s = src(base(() => { calls++; return { results: pages, _links: { next: '/p?cursor=never' } }; }), { since: () => '2026-06-20T00:00:00Z' });
  const r = await s.load(unit, memorySink(), ctx);
  assert.equal(r.errors.length, 0);
  assert.equal(calls, 1);
  assert.equal(s.watermark(unit.id), undefined);
  const overlap = src(base(() => ({ results: [pg(1, '2026-06-10T00:00:00Z')] })), { since: () => '2026-06-10T00:05:00Z' });
  await overlap.load(unit, memorySink(), ctx);
  assert.equal(overlap.watermark(unit.id), '2026-06-10T00:05:00.000Z');
  const full = src(base(() => ({ results: pages })));
  await full.load(unit, memorySink(), ctx);
  assert.equal(full.watermark(unit.id), '2026-06-10T00:00:00.000Z');
  const junk = src(base(() => ({ results: [pg(1, '2026-06-10T00:00:00Z')] })), { since: () => 'not a date' });
  await junk.load(unit, memorySink(), ctx);
  assert.equal(junk.watermark(unit.id), '2026-06-10T00:00:00.000Z');
});
test('delta with a key pass: it lists ids only, a failed key pass proves nothing, and an empty one does not reconcile', async () => {
  const listing = (keyPass: () => unknown): Handler => base((_p, q) => (q.sort === 'id' ? keyPass() : { results: [pg(1, '2026-06-10T00:00:00Z')] }));
  const run = async (keyPass: () => unknown, reconcile: ConfluenceSourceOptions['reconcile'] = () => true) => { const s = src(listing(keyPass), { since: () => '2026-06-09T00:00:00Z', reconcile }); const r = await s.load(unit, memorySink(), ctx); return { s, r }; };
  const ok = await run(() => ({ results: [{ id: 1 }, { id: '2' }, { title: 'x' }] }));
  assert.ok(ok.s.keyPassAt(unit.id));
  const bad = await run(() => ({ results: [{ id: 1 }], _links: { next: '/p?cursor=same' } }));
  assert.equal(bad.s.keyPassAt(unit.id), undefined);
  const empty = await run(() => ({ results: [] }));
  assert.equal(empty.s.keyPassAt(unit.id), undefined);
  const notDue = await run(() => { throw new Error('must not run'); }, false);
  assert.equal(notDue.r.errors.length, 0);
});
test('reconcile: each answer for an unlisted page decides whether it is marked gone, left, flagged, or ends the run', async () => {
  const answers: Record<string, () => unknown> = {
    '21': () => ({ status: 'trashed' }), '22': () => ({ status: 'deleted' }), '23': () => ({ status: 'current', spaceId: 99 }), '24': () => ({ status: 'current', spaceId: '1' }),
    '25': () => { throw notFound; }, '26': () => { throw new JiraError('forbidden', 'no'); },
  };
  const sink = memorySink();
  const seed = [...Object.keys(answers), 'x9'].map((id) => ({ id: `confluence/acme/ENG:${id}`, kind: 'doc' as const }));
  await sink.put('doc', seed.map((s) => ({ v: 1, kind: 'doc', id: s.id, src: { system: 'confluence', tenant: 'acme', native_id: s.id } }) as never), { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  await sink.put('edge', [{ v: 1, kind: 'edge', id: 'documents|confluence/acme/ENG:21|jira:ACME-1', src: { system: 'confluence', tenant: 'acme', native_id: '21' } } as never], { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  const s = src(base((p) => (p === '/pages' ? { results: [pg(1, '2026-06-10T00:00:00Z')] } : (answers[p.slice('/pages/'.length)] as () => unknown)())));
  const r = await s.load(unit, sink, ctx);
  assert.deepEqual(sink.gone('doc'), ['confluence/acme/ENG:21', 'confluence/acme/ENG:22', 'confluence/acme/ENG:23', 'confluence/acme/ENG:25']);
  assert.deepEqual(sink.gone('edge'), ['documents|confluence/acme/ENG:21|jira:ACME-1']);
  assert.equal(r.openItems.filter((i) => i.class === 'access').length, 1);
  assert.equal(r.openItems.filter((i) => i.class === 'unverified').length, 1);
  assert.equal(r.errors.length, 0);
});
test('reconcile: past max_lookups the rest is left and a limit item says so', async () => {
  const sink = memorySink();
  await sink.put('doc', ['31', '32', '33'].map((id) => ({ v: 1, kind: 'doc', id: `confluence/acme/ENG:${id}`, src: { system: 'confluence', tenant: 'acme', native_id: id } }) as never), { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  const r = await src(base((p) => (p === '/pages' ? { results: [pg(1, '2026-06-10T00:00:00Z')] } : { status: 'current' })), { maxLookups: 1 }).load(unit, sink, ctx);
  assert.equal(r.openItems.some((i) => i.class === 'limit' && /More than 1 stored/.test(i.text)), true);
});

const env: MapEnv = { tenant: 'acme', space: 'ENG', bodyFormat: 'storage', maxTextBytes: 10_000, tracker: 'jira' };
test('mapPage: an unusable id is null; a bad or missing body reads as empty; links are only built for a site-relative path', () => {
  assert.equal(mapPage({ id: 'x1' }, env), null);
  assert.equal(mapPage({ title: 'no id' }, env), null);
  const m = mapPage({ id: 12, parentId: '5', status: 'archived', _links: { webui: '//evil.example/x' } }, { ...env, siteUrl: 'https://acme.atlassian.net', projects: new Set(['ACME']) }, ['a']);
  assert.equal(m?.row.title, 'page 12');
  assert.equal(m?.row.src.url, undefined);
  assert.equal(xs(m?.row, 'confluence.parent_id'), '5');
  assert.equal(mapPage({ id: '1', _links: { webui: '/x' } }, { ...env, siteUrl: 'https://acme.atlassian.net' })?.row.src.url, 'https://acme.atlassian.net/wiki/x');
  assert.equal(mapPage({ id: '1', body: 'string', _links: 'x' }, env)?.row.size, 0);
});
test('mapPage: a storage body over the markup bound is cut and marked; headings are plain text', () => {
  const big = `<h1>Top <b>bold</b></h1>${'a'.repeat(8 * 1024 * 1024 + 10)}<h2>lost</h2>`;
  const m = mapPage({ id: '1', body: { storage: { value: big } } }, { ...env, maxTextBytes: 100 });
  assert.equal(xs(m?.row, 'confluence.body_cut'), true);
  assert.deepEqual(m?.row.headings, ['Top bold']);
});
test('mapPage: an ADF body parses to markdown; invalid JSON, an empty value and an oversize document leave a limit note and no text', () => {
  const adf = { type: 'doc', version: 1, content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plan' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'ACME-5' }] }] };
  const e = { ...env, bodyFormat: 'atlas_doc_format' as const };
  const ok = mapPage({ id: '1', body: { atlas_doc_format: { value: JSON.stringify(adf) } } }, e);
  assert.deepEqual(ok?.row.headings, ['Plan']);
  assert.equal(ok?.edges.length, 1);
  assert.match(mapPage({ id: '1', body: { atlas_doc_format: { value: '{nope' } } }, e)?.notes[0]?.text ?? '', /not valid JSON/);
  assert.equal(mapPage({ id: '1', body: { atlas_doc_format: { value: '' } } }, e)?.notes.length, 0);
  const huge = mapPage({ id: '1', body: { atlas_doc_format: { value: 'x'.repeat(4 * 1024 * 1024 + 1) } } }, e);
  assert.match(huge?.notes[0]?.text ?? '', /over 4194304/);
  assert.equal(xs(huge?.row, 'confluence.body_cut'), undefined);
});
test('a page with secret-looking text and a project filter yields an open item and only the filtered keys', async () => {
  const key = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
  const s = src(base(() => ({ results: [pg(6, '2026-06-01T00:00:00Z', `<p>${key} ACME-1 OTHER-2</p>`)] })), { projects: ['other'], siteUrl: 'https://acme.atlassian.net/' });
  const sink = memorySink();
  const r = await s.load(unit, sink, ctx);
  assert.equal(r.openItems.some((i) => i.class === 'unverified'), true);
  assert.deepEqual(sink.rows('edge').map((e) => e.to), ['jira:OTHER-2']);
});
test('reconcile: an error that is not a Jira error ends the run with its message', async () => {
  const sink = memorySink();
  await sink.put('doc', [{ v: 1, kind: 'doc', id: 'confluence/acme/ENG:41', src: { system: 'confluence', tenant: 'acme', native_id: '41' } } as never], { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  const r = await src(base((p) => { if (p === '/pages') return { results: [pg(1, '2026-06-10T00:00:00Z')] }; throw new TypeError('lookup broke'); })).load(unit, sink, ctx);
  assert.match(r.errors.join(), /lookup broke/);
});
