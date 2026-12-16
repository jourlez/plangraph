// lib/sources/confluence: the Confluence Cloud source against a fetch double (test/helpers/confluence-double.ts). No network, no credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { JiraError } from '../lib/jira/error.ts';
import { validateRow } from '../lib/history/validate.ts';
import { buildSteps } from '../lib/sources/build.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { parseSourcesConfig as parseSources } from '../lib/sources/config.ts';
import { createConfluenceSource } from '../lib/sources/confluence/index.ts';
import type { ConfluenceSourceOptions } from '../lib/sources/confluence/index.ts';
import { docRow } from '../lib/sources/docrow.ts';
import type { Prepared, Skipped } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { acmeWorld, confluenceDouble, doubleClient, NOW, SITE } from './helpers/confluence-double.ts';
import type { DoubleOptions, World } from './helpers/confluence-double.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { context } from './sources-jira-double.ts';

const { ctx } = context(NOW);
function rig(over: Partial<ConfluenceSourceOptions> = {}, opts: DoubleOptions = {}, world: World = acmeWorld()) {
  const d = confluenceDouble(world, opts);
  const source = createConfluenceSource({ client: doubleClient(d), tenant: 'acme', siteUrl: SITE, spaces: ['ENG'], pageSize: 2, ...over });
  return { d, source, sink: memorySink() };
}
const load = async (r: ReturnType<typeof rig>, unit = 'space:ENG') => r.source.load({ id: unit, label: unit }, r.sink, ctx);

test('full load: doc rows, ids, facts, edges, labels, links', async () => {
  const r = rig();
  const run = await load(r);
  assert.deepEqual(run.errors, []);
  assert.equal(run.fetched, 5);
  const docs = r.sink.rows('doc');
  assert.deepEqual(docs.map((x) => x.id), ['confluence/acme/ENG:11', 'confluence/acme/ENG:12', 'confluence/acme/ENG:13', 'confluence/acme/ENG:14', 'confluence/acme/ENG:15']);
  const a = docs[0] as Record<string, any>;
  assert.equal(a.repo, 'confluence/acme/ENG'); assert.equal(a.path, '11'); assert.equal(a.doc_kind, 'other'); assert.equal(a.title, 'Architecture');
  assert.deepEqual(a.headings, ['Architecture', 'Data']);
  assert.equal(a.last_modified, '2026-06-01T10:00:00.000Z');
  assert.deepEqual(a.refs, { work_items: ['jira:ACME-12', 'jira:ACME-15'] });
  assert.match(a.text, /Orders & billing/); assert.doesNotMatch(a.text, /hidden|<|ac:/);
  assert.deepEqual(a.x['confluence.labels'], ['core', 'design']);
  assert.equal(a.x['confluence.version'], 3);
  assert.equal(a.src.system, 'confluence'); assert.equal(a.src.tenant, 'acme'); assert.equal(a.src.native_id, '11');
  assert.equal(a.src.url, `${SITE}/wiki/spaces/ENG/pages/11/Architecture`);
  assert.equal(validateRow('doc', a as never, { draft: true }), null);
  assert.deepEqual(r.sink.rows('edge').map((e) => e.id), ['documents|confluence/acme/ENG:11|jira:ACME-12', 'documents|confluence/acme/ENG:11|jira:ACME-15', 'documents|confluence/acme/ENG:12|jira:ACME-20', 'documents|confluence/acme/ENG:14|jira:ACME-30']);
  assert.equal(r.source.watermark('space:ENG'), '2026-06-10T10:00:00.000Z');
  assert.ok(r.source.keyPassAt('space:ENG'));
  assert.deepEqual(r.sink.gone('doc'), []);
});

test('paging follows cursor links, serial, only reads on the allowlist, sorted newest first', async () => {
  const r = rig();
  await load(r);
  const lists = r.d.calls.filter((c) => c.startsWith('GET /wiki/api/v2/pages?'));
  assert.equal(lists.length, 3); // 5 pages, 2 per call
  assert.match(lists[0]!, /sort=-modified-date/); assert.match(lists[0]!, /body-format=storage/); assert.match(lists[0]!, /space-id=1001/);
  assert.match(lists[1]!, /cursor=c2/); assert.match(lists[2]!, /cursor=c4/);
  assert.ok(r.d.calls.every((c) => c.startsWith('GET ')));
});

test('a 429 with Retry-After is waited out, then the run finishes', async () => {
  const r = rig({}, { rateLimit: 2 });
  const run = await load(r);
  assert.deepEqual(run.errors, []);
  assert.equal(r.sink.rows('doc').length, 5);
  assert.equal(r.d.sleeps.length, 2); assert.ok(r.d.sleeps.every((ms) => ms >= 2000));
});

test('idempotent: a second full run changes nothing', async () => {
  const r = rig();
  await load(r);
  const run2 = await load(r);
  assert.deepEqual(run2.written, { added: 0, changed: 0, same: 9 });
});

test('delta: stops at the watermark minus the overlap and reads only newer pages', async () => {
  const r = rig({ since: () => '2026-06-05T10:05:00.000Z' }); // page 12 is 5 minutes before: inside the 10 minute overlap
  const run = await load(r);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(r.sink.rows('doc').map((x) => x.id), ['confluence/acme/ENG:12', 'confluence/acme/ENG:14']);
  assert.equal(r.d.calls.filter((c) => c.startsWith('GET /wiki/api/v2/pages?')).length, 2); // stopped before the third page of the listing
  assert.equal(r.d.calls.filter((c) => c.includes('/labels')).length, 2);
  assert.equal(r.source.watermark('space:ENG'), '2026-06-10T10:00:00.000Z');
  assert.deepEqual(r.sink.gone('doc'), []); // a delta without the key pass marks nothing gone
});

test('delta with the key pass marks deleted, trashed and moved pages gone and keeps the others', async () => {
  const world = acmeWorld(), r = rig({}, {}, world);
  await load(r);
  world.pages['13']!.status = 'deleted'; world.pages['13']!._missing = true; // deleted: gone from the list, 404 by id
  world.pages['15']!.status = 'trashed'; // trashed: gone from the list, 200 with status trashed
  world.pages['12']!.spaceId = '1002'; // moved to another space
  world.pages['14']!._hidden = true; // not listed but still there: must not be marked gone
  const r2 = rig({ since: () => '2026-06-10T10:00:00.000Z', reconcile: true }, {}, world);
  for (const kind of ['doc', 'edge']) for (const row of r.sink.rows(kind)) await r2.sink.put(kind, [row], { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  const run = await load(r2);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(r2.sink.gone('doc'), ['confluence/acme/ENG:12', 'confluence/acme/ENG:13', 'confluence/acme/ENG:15']);
  assert.deepEqual(r2.sink.gone('edge'), ['documents|confluence/acme/ENG:12|jira:ACME-20']);
  assert.ok(run.openItems.some((i) => i.class === 'unverified' && i.subject === 'confluence/acme/ENG:14'));
  assert.ok(r2.source.keyPassAt('space:ENG'));
});

test('a page the account cannot read becomes an access open item, never an error', async () => {
  const world = acmeWorld(), r = rig({}, { labelsForbidden: ['11'], pageForbidden: ['13'] }, world);
  await load(r);
  assert.equal((r.sink.rows('doc')[0] as Record<string, any>).x['confluence.labels'], undefined);
  world.pages['13']!._hidden = true; // no longer listed; its page route answers 403
  const r2 = rig({ since: () => '2026-06-10T10:00:00.000Z', reconcile: true }, { pageForbidden: ['13'] }, world);
  for (const row of r.sink.rows('doc')) await r2.sink.put('doc', [row], { seen: 'x', source: 'confluence', unit: 'u', complete: false });
  const run = await load(r2);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(r2.sink.gone('doc'), []);
  assert.ok(run.openItems.some((i) => i.class === 'access' && i.subject === 'confluence/acme/ENG:13'));
  const first = await load(r);
  assert.deepEqual(first.errors, []);
  assert.ok(first.openItems.some((i) => i.class === 'access' && i.subject === 'confluence/acme/ENG:11'));
});

test('a space that is not visible is an access open item and nothing is written', async () => {
  const r = rig({ spaces: ['ENG', 'HR'] });
  const run = await load(r, 'space:HR');
  assert.deepEqual(run.errors, []);
  assert.equal(run.openItems[0]?.class, 'access');
  assert.equal(r.sink.rows('doc').length, 0);
  const forbidden = rig({}, { listForbidden: ['ENG'] });
  const run2 = await load(forbidden);
  assert.equal(run2.errors.length, 1); assert.match(run2.errors[0]!, /forbidden/); // the unit fails, the run goes on
  assert.deepEqual(forbidden.sink.gone('doc'), []);
});

test('the cap keeps the newest pages, opens a limit item and marks nothing gone', async () => {
  const r = rig({ maxPages: 2 });
  const run = await load(r);
  assert.equal(r.sink.rows('doc').length, 2);
  assert.ok(run.openItems.some((i) => i.class === 'limit'));
  assert.equal(r.source.watermark('space:ENG'), undefined);
});

test('a ticket the text stops naming loses its edge', async () => {
  const world = acmeWorld(), r = rig({}, {}, world);
  await load(r);
  world.pages['11']!._body = '<h1>Architecture</h1><p>See ACME-12 only.</p>'; world.pages['11']!.version.createdAt = '2026-06-11T10:00:00.000Z';
  await load(r);
  assert.deepEqual(r.sink.gone('edge'), ['documents|confluence/acme/ENG:11|jira:ACME-15']);
});

test('atlas_doc_format bodies are converted with the ADF converter', async () => {
  const r = rig({ bodyFormat: 'atlas_doc_format' });
  await load(r);
  const a = r.sink.rows('doc')[0] as Record<string, any>;
  assert.match(a.text, /# .+\n\nSee ACME-99\./); assert.deepEqual(a.refs, { work_items: ['jira:ACME-99'] });
  assert.ok(r.d.calls.some((c) => c.includes('body-format=atlas_doc_format')));
});

test('text is capped and marked; the row stays valid', async () => {
  const world = acmeWorld(); world.pages['11']!._body = `<p>${'word '.repeat(5000)}ACME-1</p>`;
  const r = rig({ maxTextBytes: 1024 }, {}, world);
  await load(r);
  const a = r.sink.rows('doc')[0] as Record<string, any>;
  assert.ok(Buffer.byteLength(a.text) <= 1024); assert.equal(a.x['docs.truncated'], true);
  assert.deepEqual(a.refs, { work_items: ['jira:ACME-1'] }); // references come from the whole text
});

test('reads outside the allowlist are refused in code, before the network', async () => {
  const d = confluenceDouble(), client = doubleClient(d);
  for (const [m, p] of [['POST', '/wiki/api/v2/pages'], ['GET', '/wiki/api/v2/pages/1/children'], ['PUT', '/wiki/api/v2/pages/1'], ['DELETE', '/wiki/api/v2/pages/1'], ['GET', '/wiki/rest/api/content']] as const)
    await assert.rejects(client.request(m, p), (e: unknown) => e instanceof JiraError && e.code === 'read_only');
  assert.deepEqual(d.calls, []);
});

test('a Data Center client is refused', () => {
  assert.throws(() => createConfluenceSource({ client: { mode: 'datacenter' } as never, tenant: 'acme', spaces: ['ENG'] }), /Cloud only/);
});

test('the shared document seam writes the docs-source row shape', () => {
  const o = docRow({ repo: 'acme/wiki', path: 'a', src: { system: 'x' }, title: 'T', headings: ['T'], text: `ACME-1 ${['AK', 'IA'].join('')}ABCDEFGHIJKLMNOP`, evidenceRef: 'a', tracker: 'jira', maxTextBytes: 100000 });
  assert.equal(o.row.id, 'acme/wiki:a'); assert.deepEqual(o.row.refs, { work_items: ['jira:ACME-1'] });
  assert.equal(o.open[0]?.class, 'unverified'); assert.equal(o.edges[0]?.id, 'documents|acme/wiki:a|jira:ACME-1');
});

// ---- settings and the build step (trust)
const settingsOf = (c: unknown) => parseSources({ sources: { confluence: c } } as never);
test('settings: spaces are required and checked', () => {
  assert.match(settingsOf({}).problems.join('\n'), /spaces: is required/);
  assert.match(settingsOf({ spaces: ['bad key!'] }).problems.join('\n'), /space key/);
  assert.match(settingsOf({ spaces: ['ENG'], body_format: 'html' }).problems.join('\n'), /body_format/);
  const ok = settingsOf({ spaces: ['ENG', 'OPS'], max_pages: 10, body_format: 'atlas_doc_format', max_text_bytes: 2048, labels: false });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.sources.confluence, { spaces: ['ENG', 'OPS'], maxPages: 10, bodyFormat: 'atlas_doc_format', maxTextBytes: 2048, labels: false });
});

function steps(trusted: boolean, world: World = acmeWorld(), full = false) {
  const d = confluenceDouble(world), marks = watermarkStore(null, { full });
  const deps: SourceDeps = {
    jira: async () => { if (!trusted) throw new JiraError('not_trusted', 'refused jira:acme: not trusted yet; to allow it run: plangraph setup connect jira --host acme.atlassian.net --alias acme'); return { client: doubleClient(d), tenant: 'acme', siteUrl: SITE }; },
    proof: () => null, az: () => { throw new Error('unused'); },
  };
  const built = buildSteps({ settings: { confluence: { spaces: ['ENG'] } }, deps, marks, full, rootOverride: [], workspaceRoot: path.resolve('ws'), graphDir: path.resolve('ws', '.graph'), repoIds: async () => [] });
  return { step: built.find((s) => s.id === 'confluence')!, d, marks };
}

test('a site that is not trusted is a refusal that names the connect command and reads nothing', async () => {
  const { step, d } = steps(false);
  const p = (await step.prepare()) as Skipped;
  assert.equal(p.kind, 'refused'); assert.match(p.lines?.[0] ?? '', /plangraph setup connect jira --host/);
  assert.deepEqual(d.calls, []);
});

test('not configured is skipped; a trusted site runs end to end, then a rerun is a delta that changes nothing', async () => {
  const none = buildSteps({ settings: {}, deps: {} as never, marks: watermarkStore(null, { full: false }), full: false, rootOverride: [], workspaceRoot: '.', graphDir: '.g', repoIds: async () => [] }).find((s) => s.id === 'confluence')!;
  assert.equal(((await none.prepare()) as Skipped).kind, 'unconfigured');
  const { step, d, marks } = steps(true);
  const prep = (await step.prepare()) as Prepared, sink = memorySink();
  const [unit] = await prep.source.plan(ctx);
  assert.equal(prep.isDelta(unit!, null), false);
  const run = await prep.source.load(unit!, sink, ctx);
  prep.after?.(unit!, run);
  assert.equal(sink.rows('doc').length, 5);
  assert.equal(marks.peek('confluence:acme:space:ENG'), '2026-06-10T10:00:00.000Z');
  assert.ok(marks.peek('confluence:acme:space:ENG:keys'));
  assert.equal(prep.isDelta(unit!, run), true);
  const before = d.calls.length;
  const run2 = await prep.source.load(unit!, sink, ctx);
  assert.equal(run2.written.added + run2.written.changed, 0);
  assert.equal(run2.fetched, 1); // only the newest page falls inside the overlap
  assert.ok(d.calls.length - before < 6);
});
