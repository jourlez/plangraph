// Tests for the Jira source's delta mode, reconciliation of moved and deleted keys, and key paging when a page token is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiraSource, jqlTime } from '../lib/sources/jira/index.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { context, doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';
import type { Double } from './sources-jira-double.ts';

const seedRow = (id: string) => ({ v: 1, kind: 'work_item', id, src: { system: 'jira' } });
async function seed(sink: MemorySink, ids: string[]): Promise<void> {
  const o = { seen: '2026-01-01T00:00:00.000Z', source: 'jira', unit: 'seed', complete: false };
  await sink.put('work_item', ids.map(seedRow), o); await sink.put('work_item_detail', ids.map((id) => ({ ...seedRow(id), kind: 'work_item_detail' })), o);
}
function make(d: Double, extra: Record<string, unknown> = {}) { return createJiraSource({ client: doubleClient(d), siteUrl: SITE, tenant: 'acme', ...extra }); }
const world = (d: Double) => d.world.issues;
const upd = (d: Double, k: string) => new Date(world(d)[k]!.fields.updated.replace('+0000', 'Z')).toISOString();
async function loadOne(d: Double, unit: string, extra: Record<string, unknown> = {}, sink: MemorySink = memorySink()): Promise<{ run: SourceRun; sink: MemorySink; src: ReturnType<typeof make> }> {
  const src = make(d, extra), c = context();
  return { run: await src.load({ id: unit, label: unit }, sink, c.ctx), sink, src };
}

test('jqlTime writes the watermark minus the overlap in the user time zone, minute precision', () => {
  assert.equal(jqlTime('2026-04-20T12:00:00.000Z', 'UTC', 10), '2026-04-20 11:50');
  assert.equal(jqlTime('2026-04-20T12:00:00.000Z', 'America/New_York', 10), '2026-04-20 07:50');
  assert.equal(jqlTime('2026-01-01T00:05:00.000Z', 'Asia/Kolkata', 0), '2026-01-01 05:35');
  assert.equal(jqlTime('2026-04-20T12:00:00.000Z', '', 10), '2026-04-19 11:50', 'an unknown zone reads UTC with a day more overlap');
  assert.equal(jqlTime('2026-04-20T12:00:00.000Z', 'Not/AZone', 0), '2026-04-19 12:00');
});

test('delta mode asks only for issues updated at or after the watermark and reads just those', async () => {
  const d = jiraDouble();
  const since = '2026-04-20T00:00:00.000Z';
  const want = d.world.order.filter((k) => k.startsWith('WEB-') && upd(d, k) >= since);
  assert.ok(want.length > 0 && want.length < 20);
  const { run, sink } = await loadOne(d, 'project:WEB', { since, overlapMinutes: 0 });
  assert.deepEqual(run.errors, []);
  assert.equal(run.fetched, want.length);
  assert.deepEqual(sink.rows('work_item').map((r) => r.key).sort(), [...want].sort());
  const jql = d.bodies.filter((b) => Array.isArray(b.fields)).map((b) => String(b.jql));
  assert.ok(jql.every((j) => j.includes('updated >= "2026-04-20 00:00"') && j.endsWith('ORDER BY key ASC')), jql.join('\n'));
  assert.equal(run.expected, want.length);
});

test('delta mode with a per-unit watermark function, and the watermark of a clean load is the newest updated read', async () => {
  const d = jiraDouble();
  const full = await loadOne(d, 'project:WEB');
  const newest = d.world.order.filter((k) => k.startsWith('WEB-')).map((k) => upd(d, k)).sort().pop();
  assert.equal(full.src.watermark('project:WEB'), newest);
  assert.equal(full.src.watermark('project:ACME'), undefined);
  const d2 = jiraDouble();
  const { run } = await loadOne(d2, 'project:WEB', { since: (id: string) => (id === 'project:WEB' ? newest : undefined), overlapMinutes: 0 });
  assert.equal(run.fetched, d2.world.order.filter((k) => k.startsWith('WEB-') && upd(d2, k) >= (newest as string)).length);
  const failed = await loadOne(jiraDouble({ remoteForbidden: ['WEB-3'] }), 'project:WEB');
  assert.equal(failed.src.watermark('project:WEB'), undefined, 'a load with errors does not move the watermark');
});

test('delta mode never marks anything gone unless reconcile is asked for', async () => {
  const d = jiraDouble({ deleted: ['ACME-99'] });
  const sink = memorySink(); await seed(sink, ['jira:ACME-17', 'jira:ACME-99']);
  const { run } = await loadOne(d, 'project:ACME', { since: '2026-05-01T00:00:00.000Z' }, sink);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(sink.gone('work_item'), []);
  assert.deepEqual(d.calls.filter((c) => /\/issue\/ACME-(17|99)/.test(c)), []);
});

test('a full load marks moved and deleted keys gone, records the move, and leaves keys that still exist alone', async () => {
  const d = jiraDouble({ deleted: ['ACME-99'], hidden: ['ACME-7'] });
  const sink = memorySink(); await seed(sink, ['jira:ACME-17', 'jira:ACME-99', 'jira:ACME-7', 'jira:ACME-5']);
  const { run } = await loadOne(d, 'project:ACME', {}, sink);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(sink.gone('work_item'), ['jira:ACME-17', 'jira:ACME-99']);
  assert.deepEqual(sink.gone('work_item_detail'), ['jira:ACME-17', 'jira:ACME-99']);
  assert.deepEqual(run.excluded, ['jira:ACME-17', 'jira:ACME-99']);
  assert.ok(sink.rows('edge').some((e) => e.id === 'supersedes|jira:WEB-20|jira:ACME-17'));
  const open = run.openItems.find((o) => o.subject === 'jira:ACME-7');
  assert.ok(open && open.class === 'unverified' && /still exists/.test(open.text));
  assert.equal(sink.gone('work_item').includes('jira:ACME-5'), false, 'a key the project query returned is never checked');
  assert.deepEqual(d.calls.filter((c) => /GET \/rest\/api\/3\/issue\/ACME-\d+\?/.test(c)).map((c) => c.split('?')[0]!.split('/').pop()).sort(), ['ACME-17', 'ACME-7', 'ACME-99']);
});

test('delta with reconcile compares the keys Jira still has (one key-only pass) and marks moved or deleted keys gone', async () => {
  const d = jiraDouble({ deleted: ['ACME-99'] });
  const sink = memorySink(); await seed(sink, ['jira:ACME-17', 'jira:ACME-99', 'jira:ACME-4']);
  const { run } = await loadOne(d, 'project:ACME', { since: '2026-05-20T00:00:00.000Z', reconcile: true }, sink);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(sink.gone('work_item'), ['jira:ACME-17', 'jira:ACME-99']);
  assert.equal(sink.gone('work_item').includes('jira:ACME-4'), false);
  const keyPass = d.bodies.filter((b) => b.jql && Array.isArray(b.fields) && b.fields[0] === 'summary');
  assert.ok(keyPass.length >= 1 && keyPass.every((b) => !String(b.jql).includes('updated')));
});

test('a partial load never marks anything gone', async () => {
  const forbidden = jiraDouble({ deleted: ['ACME-99'], remoteForbidden: ['ACME-5'] });
  const s1 = memorySink(); await seed(s1, ['jira:ACME-17', 'jira:ACME-99']);
  const r1 = await loadOne(forbidden, 'project:ACME', {}, s1);
  assert.equal(r1.run.errors.length, 1);
  assert.deepEqual([s1.gone('work_item'), s1.gone('work_item_detail'), r1.run.excluded], [[], [], []]);
  assert.equal(forbidden.calls.some((c) => /issue\/ACME-17\?/.test(c)), false, 'no verification is even started');

  const bounded = jiraDouble({ deleted: ['ACME-99'] });
  const s2 = memorySink(); await seed(s2, ['jira:ACME-17', 'jira:ACME-99']);
  const r2 = await loadOne(bounded, 'project:ACME', { pageSize: 10, maxPages: 2 }, s2);
  assert.ok(r2.run.errors.some((e) => /page bound/.test(e)));
  assert.deepEqual(s2.gone('work_item'), []);
  assert.equal(r2.run.fetched, 20);
});

test('a fatal error stops the load with a partial result and marks nothing gone', async () => {
  const d = jiraDouble({ deleted: ['ACME-99'] });
  const sink = memorySink(); await seed(sink, ['jira:ACME-99']);
  const base = doubleClient(d);
  let n = 0;
  const flaky = { ...base, request: (m: string, p: string, o?: never) => (++n > 12 ? Promise.reject(Object.assign(new Error('quota'), { code: 'quota' })) : base.request(m, p, o)) } as typeof base;
  const src = createJiraSource({ client: flaky, siteUrl: SITE, tenant: 'acme' });
  const run = await src.load({ id: 'project:ACME', label: 'x' }, sink, context().ctx);
  assert.ok(run.errors.length >= 1);
  assert.deepEqual(sink.gone('work_item'), []);
});

test('when a page token is refused, paging restarts from the last key with a lower bound only and no key is lost or doubled', async () => {
  const d = jiraDouble({ refuseTokens: true });
  const { run, sink } = await loadOne(d, 'project:ACME', { pageSize: 10 });
  assert.deepEqual(run.errors, []);
  assert.equal(sink.rows('work_item').length, 41);
  assert.equal(run.fetched, 41);
  const jql = d.bodies.filter((b) => Array.isArray(b.fields)).map((b) => String(b.jql));
  assert.ok(jql.some((j) => /AND key > "ACME-\d+" ORDER BY key ASC$/.test(j)));
  for (const j of jql) { assert.ok((j.match(/key [<>]=? /g) ?? []).length <= 1, j); assert.equal(/key <|key >=|key BETWEEN/i.test(j), false, j); assert.ok(j.endsWith('ORDER BY key ASC')); }
  assert.equal(d.bodies.filter((b) => b.nextPageToken).length >= 1, true);
});

test('page size is capped at 100 and a normal load pages with nextPageToken only', async () => {
  const d = jiraDouble();
  await loadOne(d, 'project:ACME', { pageSize: 1000 });
  const searches = d.bodies.filter((b) => Array.isArray(b.fields) && b.fields[0] === '*all');
  assert.ok(searches.every((b) => b.maxResults === 100));
  assert.ok(searches.every((b) => !('startAt' in b)));
  assert.equal(searches.length, 1);
  const d2 = jiraDouble();
  await loadOne(d2, 'project:ACME', { pageSize: 10 });
  const s2 = d2.bodies.filter((b) => Array.isArray(b.fields) && b.fields[0] === '*all');
  assert.equal(s2.length, 5);
  assert.deepEqual(s2.map((b) => b.nextPageToken ?? null), [null, 'pt-000010', 'pt-000020', 'pt-000030', 'pt-000040']);
  assert.ok(s2.every((b) => b.expand === 'changelog'));
});
