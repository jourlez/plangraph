// Tests for lib/sources/jira/index.ts over a scripted client: paging restarts and bounds, completion of cut answers, bad units, reconcile outcomes and error classes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiraSource, jqlTime } from '../lib/sources/jira/index.ts';
import type { JiraSourceOptions } from '../lib/sources/jira/index.ts';
import { JiraError } from '../lib/jira/error.ts';
import type { JiraClient } from '../lib/jira/types.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { context } from './sources-jira-double.ts';

type O = Record<string, any>;
interface Script {
  search?: (body: O, n: number) => unknown;
  get?: (path: string, query: O | undefined) => unknown;
  count?: () => Promise<number | null>;
  changelog?: (key: string) => Promise<unknown[]>;
  mode?: string;
  timeZone?: string;
}
const raw = (n: number, over: O = {}): O => ({
  key: `ACME-${n}`, id: String(n),
  fields: { summary: `s${n}`, status: { name: 'Open' }, created: '2026-03-02T09:00:00.000Z', updated: `2026-03-0${n}T09:00:00.000Z`, comment: { total: 0, comments: [] }, worklog: { total: 0, worklogs: [] }, ...over },
  changelog: { total: 0, histories: [] },
});
const defaults = (path: string): unknown => {
  if (path === '/rest/api/3/project/search') return { values: [{ key: 'ACME', name: 'Acme' }, { key: 'lower' }, { key: 'NONAME' }, { name: 'nokey' }], isLast: true };
  if (path === '/rest/api/3/field') return [{ id: 'customfield_1', name: 'Sprint', custom: true, schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }, { id: 'summary', name: 'Summary' }, { name: 'noid' }, { id: 'x' }];
  if (path === '/rest/api/3/status') return [{ name: 'Open', statusCategory: { key: 'new' } }, { name: 'NoCat' }, {}];
  if (path.endsWith('/versions') || path.endsWith('/remotelink')) return [];
  return { values: [], isLast: true };
};
function client(s: Script = {}, calls: string[] = [], bodies: O[] = []): JiraClient {
  let n = 0;
  return {
    mode: (s.mode ?? 'scoped') as never, identity: {} as never, now: () => new Date('2026-06-15T00:00:00.000Z'),
    verify: async () => ({ timeZone: s.timeZone ?? 'UTC' }), search: async () => { throw new Error('unused'); }, issue: async () => { throw new Error('unused'); },
    count: s.count ?? (async () => null), changelog: s.changelog ?? (async () => []),
    request: async (method: string, path: string, opts: O = {}) => {
      calls.push(`${method} ${path}`);
      if (method === 'POST') { bodies.push(opts.body); const a = s.search ? s.search(opts.body, n++) : { issues: [], isLast: true }; if (a instanceof Error) throw a; return a as never; }
      const a = s.get ? s.get(path, opts.query) : undefined;
      if (a instanceof Error) throw a;
      return (a === undefined ? defaults(path) : a) as never;
    },
  } as JiraClient;
}
const make = (s: Script = {}, o: Partial<JiraSourceOptions> = {}, calls: string[] = [], bodies: O[] = []) => createJiraSource({ client: client(s, calls, bodies), siteUrl: 'https://jira.example.test/', tenant: 'tn', ...o });
const run = async (src: ReturnType<typeof make>, unit = 'project:ACME', sink = memorySink()) => ({ r: await src.load({ id: unit, label: unit }, sink, context().ctx), sink });
const page = (keys: number[], extra: O = {}) => ({ issues: keys.map((k) => raw(k)), ...extra });

test('a Data Center client is refused and the plan labels projects by name or key and skips bad keys', async () => {
  assert.throws(() => make({ mode: 'datacenter' }), /Cloud only/);
  const units = await make().plan(context().ctx);
  assert.deepEqual(units.map((u) => [u.id, u.label]), [['catalog', 'Fields and workflows'], ['project:ACME', 'Acme'], ['project:NONAME', 'NONAME']]);
});

test('page size is clamped and the page bound stops a runaway server', async () => {
  for (const [given, sent] of [[500, 100], [0, 1], [undefined, 100]] as const) {
    const bodies: O[] = [];
    await run(make({}, given === undefined ? {} : { pageSize: given }, [], bodies));
    assert.equal(bodies[0]?.maxResults, sent);
  }
  const { r } = await run(make({ search: (_b, n) => page([n + 1], { nextPageToken: `t${n}`, isLast: false }) }, { maxPages: 2 }));
  assert.ok(r.errors.some((e) => e.includes('page bound reached')));
  assert.equal(r.fetched, 2);
});

test('offset paging of boards stops on a total without isLast, on an empty page, and on the page bound', async () => {
  const seen: string[] = [];
  const get = (path: string, q: O | undefined) => {
    if (path === '/rest/agile/1.0/board') { seen.push(`b${q?.startAt}`); return q?.startAt === '0' ? { values: [{ id: 1, name: 'B', location: { projectKey: 'ACME' } }, { id: 2, name: 'B2' }], total: 2 } : { values: [] }; }
    if (path.includes('/sprint')) { seen.push(`s${q?.startAt}`); return { values: Number(q?.startAt) < 2 ? [{ id: 5, name: 'S', state: 'active' }, { id: 6, name: 'S', state: 'active' }] : [] }; }
    return undefined;
  };
  const { r, sink } = await run(make({ get }));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(seen.filter((x) => x.startsWith('b')), ['b0']);
  assert.ok(seen.filter((x) => x.startsWith('s')).includes('s2'));
  assert.equal(sink.rows('board').length, 2);
  assert.equal(sink.rows('sprint').length, 2);
});

test('a refused page token restarts from the last key; a refusal with no key read, or a first-page 400, stops with an error', async () => {
  const bodies: O[] = [];
  const { r } = await run(make({ search: (b, n) => (n === 0 ? page([1, 2], { nextPageToken: 't1', isLast: false }) : n === 1 ? new JiraError('bad_request', 'token') : page([3], { isLast: true })) }, {}, [], bodies));
  assert.deepEqual(r.errors, []);
  assert.equal(r.fetched, 3);
  assert.match(bodies[2]?.jql, /key > "ACME-2"/);
  assert.equal(bodies[2]?.nextPageToken, undefined);
  const first = await run(make({ search: () => new JiraError('bad_request', 'no') }));
  assert.match(first.r.errors[0] ?? '', /bad_request/);
  const refused = await run(make({ search: (_b, n) => (n === 0 ? { issues: [], nextPageToken: 't', isLast: false } : new JiraError('bad_request', 'token')) }));
  assert.ok(refused.r.errors.includes('search paging stopped (page repeats)'));
  const stuck = await run(make({ search: (_b, n) => (n === 0 ? { issues: [raw(1)], nextPageToken: 't', isLast: false } : { issues: [], nextPageToken: 'u', isLast: false }) }));
  assert.ok(stuck.r.errors.includes('search paging stopped (page repeats)'));
});

test('restarts are limited to 50, and a page without a token restarts or ends depending on whether it held issues', async () => {
  const loop = await run(make({ search: (_b, n) => (n === 0 ? page([1], { nextPageToken: 't', isLast: false }) : { issues: [raw(1)], nextPageToken: 't', isLast: false }) }));
  assert.ok(loop.r.errors.includes('search paging stopped (page repeats)'));
  const noToken = await run(make({ search: (_b, n) => (n === 0 ? page([1], { isLast: false }) : n === 1 ? page([2], { isLast: false }) : { issues: [], isLast: false }) }));
  assert.deepEqual(noToken.r.errors, []);
  assert.equal(noToken.r.fetched, 2);
  const noKeyNoLast = await run(make({ search: () => ({ issues: [raw(1)], isLast: false }) }));
  assert.ok(noKeyNoLast.r.errors.every((e) => e.startsWith('search paging stopped')));
});

test('a page without a token that is not the last, with no key read yet, stops with a reason', async () => {
  const { r } = await run(make({ search: () => ({ issues: [{}], isLast: false }) }));
  assert.ok(r.errors.includes('search paging stopped (no token on a page that is not the last)'));
});

test('bad issues are reported one by one, fatal errors stop the unit, and good issues still land', async () => {
  const bad = { ...raw(4), key: 'bad' };
  const noSummary = raw(2, { summary: '' });
  const { r, sink } = await run(make({ search: () => ({ issues: [raw(1), noSummary, bad, raw(5, { comment: undefined })], isLast: true }), get: (p) => (p.endsWith('ACME-5/comment') ? new Error('boom') : undefined) }));
  assert.ok(r.errors.some((e) => e.includes('jira:ACME-2') && e.includes('lacks a summary')));
  assert.ok(r.errors.some((e) => e.includes('jira:bad') && e.includes('unusable key')));
  assert.ok(r.errors.some((e) => e.includes('jira:ACME-5') && e.includes('boom')));
  assert.equal(sink.rows('work_item').length, 1);
  const fatal = await run(make({ search: () => ({ issues: [{ ...raw(1), changelog: undefined }], isLast: true }), changelog: async () => { throw new JiraError('auth', 'denied'); } }));
  assert.deepEqual(fatal.r.errors, ['auth: denied']);
  assert.equal(fatal.sink.rows('work_item').length, 0);
});

test('cut comments, worklogs and changelogs are read in full, and remote links can be switched off', async () => {
  const calls: string[] = [];
  const cut = raw(1, { comment: { total: 3, comments: [{ id: 1, created: '2026-03-02T09:00:00.000Z', body: 'a' }] }, worklog: { total: 2, worklogs: [] } });
  const noTotal = raw(2, { comment: {}, worklog: {} });
  const s: Script = {
    search: () => ({ issues: [{ ...cut, changelog: { total: 5, histories: [{ id: 1 }] } }, { ...noTotal, changelog: { histories: new Array(100).fill({ id: 2, created: '2026-03-02T09:00:00.000Z', items: [] }) } }], isLast: true }),
    get: (p, q) => {
      if (p.endsWith('ACME-1/comment')) return { comments: Number(q?.startAt) === 0 ? [{ id: 1, created: '2026-03-02T09:00:00.000Z', body: 'a' }, { id: 2, created: '2026-03-02T09:01:00.000Z', body: 'b' }] : [{ id: 3, created: '2026-03-02T09:02:00.000Z', body: 'c' }] };
      if (p.endsWith('ACME-1/worklog')) return { worklogs: Number(q?.startAt) === 0 ? [{ id: 'w1' }, { id: 'w2' }] : [] };
      if (p.endsWith('ACME-2/comment')) return { comments: [] };
      return undefined;
    },
    changelog: async (k) => (k === 'ACME-1' ? [{ id: 9, created: '2026-03-02T09:00:00.000Z', items: [] }, 4] : []),
  };
  const { r, sink } = await run(make(s, { remoteLinks: false }, calls));
  assert.deepEqual(r.errors, []);
  const d = (sink.rows('work_item_detail').find((x) => x.id === 'jira:ACME-1') as O);
  assert.equal(d.comments.length, 3);
  assert.equal(d.worklogs.length, 2);
  assert.equal(d.changelog.length, 1);
  assert.equal(calls.some((c) => c.includes('remotelink')), false);
  const withLinks = [] as string[];
  await run(make({ search: () => page([1], { isLast: true }) }, {}, withLinks));
  assert.ok(withLinks.some((c) => c.includes('ACME-1/remotelink')));
});

test('a unit id that is not catalog or a project is reported, and an unreadable since means a full load', async () => {
  const bad = await run(make(), 'repo:thing');
  assert.deepEqual(bad.r.errors, ['unit repo:thing: not a Jira unit (expected "catalog" or "project:<KEY>")']);
  for (const since of ['garbage', () => undefined, () => 'garbage']) {
    const bodies: O[] = [];
    await run(make({}, { since }, [], bodies));
    assert.doesNotMatch(String(bodies[0]?.jql), /updated >=/);
  }
});

test('boards without an id are skipped, a Kanban board without sprints is fine, and other sprint errors are reported', async () => {
  const boards = { values: [{ name: 'no id' }, { id: 5, name: 'K' }], isLast: true };
  const ok = await run(make({ get: (p) => (p === '/rest/agile/1.0/board' ? boards : p.endsWith('/5/sprint') ? new JiraError('bad_request', 'kanban') : undefined) }));
  assert.deepEqual(ok.r.errors, []);
  const notOk = await run(make({ get: (p) => (p === '/rest/agile/1.0/board' ? boards : p.endsWith('/5/sprint') ? new Error('sprint trouble') : undefined) }));
  assert.deepEqual(notOk.r.errors, ['sprint trouble']);
});

test('a project that the list does not hold still loads its issues, and sprints seen only on issues are written', async () => {
  const sprints = (id: number) => ({ id, name: `S${id}`, state: 'active' });
  const { r, sink } = await run(make({
    search: () => page([1], { isLast: true }),
    get: (p) => (p === '/rest/api/3/project/search' ? { values: [], isLast: true } : p === '/rest/agile/1.0/board' ? { values: [{ id: 5, name: 'B' }], isLast: true } : p.endsWith('/5/sprint') ? { values: [sprints(76)], isLast: true } : undefined),
  }));
  assert.deepEqual(r.errors, []);
  assert.equal(sink.rows('project').length, 0);
  const withSprints = await run(make({
    search: () => ({ issues: [raw(1, { customfield_1: [sprints(76), sprints(77), { name: 'no id' }] })], isLast: true }),
    get: (p) => (p === '/rest/agile/1.0/board' ? { values: [{ id: 5, name: 'B' }], isLast: true } : p.endsWith('/5/sprint') ? { values: [sprints(76)], isLast: true } : undefined),
  }));
  assert.deepEqual(withSprints.sink.rows('sprint').map((x) => x.id).sort(), ['jira:76', 'jira:77']);
});

test('the count is compared with what was read, a fatal count error stops the unit and other count errors are ignored', async () => {
  const mismatch = await run(make({ search: () => page([1], { isLast: true }), count: async () => 5 }));
  assert.equal(mismatch.r.expected, 5);
  assert.ok(mismatch.r.openItems.some((o) => o.class === 'unverified' && o.subject === 'jira:ACME'));
  const fatal = await run(make({ count: async () => { throw new JiraError('auth', 'no'); } }));
  assert.deepEqual(fatal.r.errors, ['auth: no']);
  const soft = await run(make({ search: () => page([1], { isLast: true }), count: async () => { throw new Error('flaky'); } }));
  assert.deepEqual(soft.r.errors, []);
  assert.equal(soft.r.expected, undefined);
});

test('text attachments and unknown rich text become open items', async () => {
  const { r } = await run(make({ search: () => ({ issues: [raw(1, { attachment: [{ id: 1, filename: 'a.txt', mimeType: 'text/plain' }], description: { type: 'doc', version: 1, content: [{ type: 'weirdnode', content: [] }] } })], isLast: true }) }));
  const subjects = r.openItems.map((o) => o.subject).sort();
  assert.deepEqual(subjects, ['jira-adf:ACME', 'jira-attachments:ACME']);
});

const WF_PATH = '/rest/api/3/workflows/search';
const WF_STATUSES = [{ id: '1', name: 'Open', statusReference: 'r1', statusCategory: 'TODO' }, { id: '2', name: 'Review', statusReference: 'r2', statusCategory: 'IN_PROGRESS' }];
const wf = (id: string, over: O = {}): O => ({ id, name: id, scope: { type: 'GLOBAL' }, statuses: [{ statusReference: 'r1' }, { statusReference: 'r2' }], transitions: [{ id: '5', name: 'go', links: [{ fromStatusReference: 'r1' }], toStatusReference: 'r2' }], ...over });

test('a catalog load writes fields and workflows, skipping entries that lack ids or names', async () => {
  const { r, sink } = await run(make({ get: (p) => (p === WF_PATH ? { values: [wf('e1'), {}], statuses: WF_STATUSES, isLast: true } : undefined) }), 'catalog');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.openItems, []);
  assert.equal(r.fetched, 6);
  assert.equal(sink.rows('field').length, 2);
  assert.equal(sink.rows('workflow').length, 1);
});

test('workflows are read from the search endpoint page by page, with the statuses and the project of each page', async () => {
  const seen: O[] = [];
  const get = (p: string, q: O | undefined): unknown => {
    if (p === '/rest/api/3/project/search') return { values: [{ id: '10001', key: 'ACME', name: 'Acme' }], isLast: true };
    if (p !== WF_PATH) return undefined;
    seen.push(q as O);
    return q?.startAt === '0'
      ? { values: [wf('e1')], statuses: [WF_STATUSES[0]], isLast: false }
      : { values: [wf('e2', { scope: { type: 'PROJECT', project: { id: '10001' } } })], statuses: WF_STATUSES, isLast: true };
  };
  const { r, sink } = await run(make({ get }), 'catalog');
  assert.deepEqual([r.errors, r.openItems], [[], []]);
  assert.deepEqual(seen.map((q) => [q.startAt, q.expand]), [['0', 'values.transitions'], ['1', 'values.transitions']]);
  const [one, two] = sink.rows('workflow') as O[];
  assert.deepEqual(one!.statuses, [{ id: '1', name: 'Open', category: 'new' }, { id: '2', name: 'Review', category: 'indeterminate' }]);
  assert.deepEqual(one!.transitions, [{ id: '5', name: 'go', from: ['1'], to: '2' }]);
  assert.deepEqual([one!.project, two!.project], [undefined, 'ACME']);
});

for (const [cause, status] of [['forbidden', 403], ['auth', 401]] as const) {
  test(`a refused workflow list (${status}) is a gap open item, not a failed run`, async () => {
    const { r, sink } = await run(make({ get: (p) => (p === WF_PATH ? new JiraError(cause, 'no', { status }) : undefined) }), 'catalog');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.openItems.map((o) => [o.class, o.subject]), [['gap', 'jira-workflows:tn']]);
    assert.match(r.openItems[0]!.text, new RegExp(String(status)));
    assert.equal(sink.rows('field').length, 2);
    assert.equal(r.fetched, 4);
  });
}

test('a network error on the workflow list stays an error', async () => {
  const { r } = await run(make({ get: (p) => (p === WF_PATH ? new JiraError('network', 'down') : undefined) }), 'catalog');
  assert.equal(r.errors.length, 1);
  assert.deepEqual(r.openItems, []);
});

test('an empty workflow list and a status the answer does not list are reported, not dropped in silence', async () => {
  const empty = await run(make(), 'catalog');
  assert.deepEqual(empty.r.openItems.map((o) => [o.class, o.subject]), [['gap', 'jira-workflows:tn']]);
  const lost = await run(make({ get: (p) => (p === WF_PATH ? { values: [wf('e1')], statuses: [WF_STATUSES[0]], isLast: true } : undefined) }), 'catalog');
  assert.deepEqual(lost.r.openItems.map((o) => [o.class, o.subject]), [['gap', 'jira-workflows:tn']]);
  assert.match(lost.r.openItems[0]!.text, /1 status/);
});

test('a full load marks gone only the keys Jira says were moved or deleted, and reports the rest', async () => {
  const sink = memorySink();
  await sink.put('work_item', ['ACME-8', 'ACME-9', 'ACME-10', 'ACME-11', 'ACME-x', 'ACME-13'].map((k) => ({ id: `jira:${k}` }) as never), { seen: 'x', source: 'jira', unit: 'u', complete: true });
  const get = (p: string) => {
    if (p.endsWith('/ACME-8')) return { key: 'ACME-80' };
    if (p.endsWith('/ACME-9')) return { key: 'ACME-9' };
    if (p.endsWith('/ACME-10')) return new JiraError('not_found', 'gone');
    if (p.endsWith('/ACME-11')) return new Error('flaky');
    if (p.endsWith('/ACME-13')) return {};
    return undefined;
  };
  const { r } = await run(make({ search: () => page([1], { isLast: true }), get }), 'project:ACME', sink);
  assert.deepEqual(r.excluded.sort(), ['jira:ACME-10', 'jira:ACME-8']);
  assert.deepEqual(sink.gone('work_item').sort(), ['jira:ACME-10', 'jira:ACME-8']);
  assert.ok(r.openItems.some((o) => o.subject === 'jira:ACME-9'));
  assert.ok(r.errors.some((e) => e.startsWith('jira:ACME-11: flaky')));
  assert.ok(sink.rows('edge').some((e) => e.id === 'supersedes|jira:ACME-80|jira:ACME-8'));
  const fatal = memorySink();
  await fatal.put('work_item', [{ id: 'jira:ACME-12' } as never], { seen: 'x', source: 'jira', unit: 'u', complete: true });
  const f = await run(make({ search: () => page([1], { isLast: true }), get: (p) => (p.endsWith('/ACME-12') ? new JiraError('auth', 'denied') : undefined) }), 'project:ACME', fatal);
  assert.deepEqual(f.r.errors, ['auth: denied']);
});

test('a delta load reads from the watermark, keeps its mark, and reconciles only when asked, with a complete key pass', async () => {
  const bodies: O[] = [];
  const sink = memorySink();
  await sink.put('work_item', [{ id: 'jira:ACME-8' } as never], { seen: 'x', source: 'jira', unit: 'u', complete: true });
  const search = (b: O) => (b.fields[0] === 'summary' ? { issues: [{ key: 'ACME-1' }, { summary: 'no key' }], isLast: true } : page([1], { isLast: true }));
  const src = make({ search, get: (p) => (p.endsWith('/ACME-8') ? new JiraError('not_found', 'x') : undefined), timeZone: 'America/Chicago' }, { since: '2026-03-01T00:00:00.000Z', reconcile: true }, [], bodies);
  const { r } = await run(src, 'project:ACME', sink);
  assert.match(String(bodies[0]?.jql), /updated >= "2026-02-28 17:50"/);
  assert.deepEqual(r.excluded, ['jira:ACME-8']);
  assert.equal(src.watermark('project:ACME'), '2026-03-01T09:00:00.000Z');
  assert.equal(src.watermark('project:OTHER'), undefined);
  const noRec = await run(make({ search }, { since: '2026-03-01T00:00:00.000Z' }), 'project:ACME', sink);
  assert.deepEqual(noRec.r.excluded, []);
  const calls: string[] = [];
  const incomplete = await run(make({ search: (b, n) => (b.fields[0] === 'summary' ? { issues: [], nextPageToken: 'x', isLast: false } : page([1], { isLast: true })), get: (p) => { calls.push(p); return undefined; } }, { since: () => '2026-03-01T00:00:00.000Z', reconcile: true }), 'project:ACME', sink);
  assert.ok(incomplete.r.errors.some((e) => e.includes('page repeats')));
  assert.deepEqual(incomplete.r.excluded, []);
  const empty = await run(make({ search: (b) => (b.fields[0] === 'summary' ? { issues: [], isLast: true } : page([1], { isLast: true })) }, { since: '2026-03-01T00:00:00.000Z', reconcile: true }), 'project:ACME', sink);
  assert.deepEqual(empty.r.excluded, []);
  assert.deepEqual(empty.r.errors, []);
});

test('jqlTime uses the zone when it is known and a day more of overlap in UTC when it is not', () => {
  assert.equal(jqlTime('2026-03-01T12:00:00.000Z', 'UTC', 10), '2026-03-01 11:50');
  assert.equal(jqlTime('2026-03-01T12:00:00.000Z', 'Not/AZone', 10), '2026-02-28 11:50');
  assert.equal(jqlTime('2026-03-01T12:00:00.000Z', '', 0), '2026-02-28 12:00');
});

test('rows that fail validation are reported by id and kept out of the sink, and the good ones still land', async () => {
  const { r, sink } = await run(make({
    search: () => ({ issues: [raw(1, { customfield_1: [{ id: 'bad\u0001id', name: 'S', state: 'active' }] }), raw(2)], isLast: true }),
    get: (p) => (p === '/rest/agile/1.0/board' ? { values: [{ id: 5, name: 'B' }], isLast: true } : p.endsWith('/5/sprint') ? { values: [{ id: 1, name: 'S', state: 'bogus' }, { id: 2, name: 'S', state: 'active' }], isLast: true } : undefined),
  }));
  assert.ok(r.errors.some((e) => e.startsWith('sprint jira:1: ')));
  assert.ok(r.errors.some((e) => e.startsWith('work_item jira:ACME-1: ')));
  assert.deepEqual(sink.rows('sprint').map((x) => x.id), ['jira:2']);
  assert.deepEqual(sink.rows('work_item').map((x) => x.id), ['jira:ACME-2']);
});
