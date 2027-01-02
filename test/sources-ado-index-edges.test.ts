// Tests for lib/sources/ado/index.ts and api.ts over a scripted read-only client: denied organizations, failing endpoints of every class, odd answers,
// truncation, delta and full pull request loads, and the rule that only a complete unit may mark rows gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoSource } from '../lib/sources/ado/index.ts';
import type { AdoOptions } from '../lib/sources/ado/index.ts';
import { makeAdoApi } from '../lib/sources/ado/api.ts';
import { AzError } from '../lib/fetch/az.ts';
import { memorySink } from './helpers/memory-sink.ts';

type O = Record<string, any>;
type Handler = (path: string, u: URL) => unknown;
class Thrown { value: unknown; constructor(value: unknown) { this.value = value; } }
const NOW = new Date('2026-06-15T00:00:00.000Z');
const ctx = () => ({ now: () => NOW, person: (o: { name?: string; id?: string }) => `person:${(o.name ?? o.id ?? 'x').toLowerCase()}` });
const REPOS = [{ id: 'AAA1', name: 'r1', defaultBranch: 'refs/heads/main', webUrl: 'https://example.test/r1', size: 5 }, { id: 'BBB2', name: 'r2', isDisabled: true }, { id: 'CCC3' }, { name: 'noid' }];
const base = (path: string, u: URL): unknown => {
  if (path === '/o/_apis/projects') return { value: [{ name: 'p', id: '1' }] };
  if (path === '/o/_apis/projects/p') return { name: 'p', id: '1' };
  if (path === '/o/p/_apis/git/repositories') return { value: REPOS };
  if (path === '/o/p/_apis/policy/configurations') return { value: [] };
  if (path === '/o/p/_apis/pipelines') return { value: [] };
  if (path === '/o/p/_apis/build/builds') return { value: [] };
  if (path.endsWith('/stats/branches')) return [{ name: 'main', isBaseVersion: true, commit: { commitId: 'c1', committer: { date: '2026-06-01T00:00:00Z' } } }];
  if (path.endsWith('/pullrequests')) return { value: [] };
  if (/\/pullrequests\/\d+\/(threads|workitems)$/.test(path)) return [];
  if (path.endsWith('/commits')) return { value: [] };
  void u;
  return undefined;
};
function rig(over: Handler = () => undefined, o: Partial<AdoOptions> = {}) {
  const calls: string[] = [];
  const get = async (url: string) => {
    const u = new URL(url), path = decodeURIComponent(u.pathname);
    calls.push(`${path}${u.search}`);
    const a = over(path, u) ?? base(path, u);
    if (a instanceof Thrown) throw a.value;
    if (a instanceof Error) throw a;
    if (a === undefined) throw new AzError('not_found', 'nothing', 404);
    return { status: 200, headers: {}, json: a };
  };
  return { src: adoSource({ org: 'o', get: get as never, ...o }), calls };
}
const load = async (r: ReturnType<typeof rig>, unit: string, sink = memorySink()) => ({ run: await r.src.load({ id: unit, label: unit }, sink, ctx()), sink });
const auth = (status = 401) => new AzError(status === 403 ? 'forbidden' : 'auth', 'denied', status);

test('an unreadable organization plans one denied unit whose load says what was refused', async () => {
  for (const [err, shown] of [[auth(), '401'], [new AzError('auth', 'no status'), 'an access error']] as const) {
    const r = rig((p) => (p === '/o/_apis/projects' ? err : undefined));
    assert.deepEqual(await r.src.plan(ctx()), [{ id: 'denied:o', label: 'o (not readable)' }]);
    const { run } = await load(r, 'denied:o');
    assert.equal(run.complete, false);
    assert.match(run.openItems[0]?.text ?? '', new RegExp(shown));
    assert.equal(run.openItems[0]?.class, 'access');
  }
  const unplanned = await load(rig(), 'denied:o');
  assert.match(unplanned.run.openItems[0]?.text ?? '', /the project list of the organization answered an access error/);
});

test('plan lists projects by name, limits them, skips nameless ones, and omits disabled, nameless and unreadable repositories', async () => {
  const r = rig((p) => (p === '/o/_apis/projects' ? { value: [{ name: 'p' }, { id: 'no name' }, { name: 'a-other' }, { name: 'b-broken' }] } : p === '/o/a-other/_apis/git/repositories' ? { value: [{ name: 'z' }, { name: 'y' }, {}] } : p === '/o/b-broken/_apis/git/repositories' ? auth() : undefined));
  assert.deepEqual((await r.src.plan(ctx())).map((u) => u.id), ['project:a-other', 'prs:a-other/y', 'prs:a-other/z', 'project:b-broken', 'project:p', 'prs:p/noid', 'prs:p/r1']);
  assert.deepEqual((await rig(undefined, { projects: ['p'] }).src.plan(ctx())).map((u) => u.id), ['project:p', 'prs:p/noid', 'prs:p/r1']);
});

test('a unit that is not ours is reported without any request', async () => {
  const r = rig();
  for (const id of ['other:thing', 'prs:noslash', 'prs:/leading']) assert.deepEqual((await load(r, id)).run.errors, [`${id}: not a unit of this source`]);
  assert.deepEqual(r.calls, []);
});

test('endpoint failures are classed: access errors give one open item per subject and need, a 404 is soft only where expected, anything else is an error', async () => {
  const pipes = { value: [{ id: 1, name: 'one', configuration: { type: 'yaml', path: 'a.yml', repository: { id: 'AAA1' } } }, { id: 2, name: 'two' }, { name: 'no id' }] };
  const r = rig((p) => {
    if (p === '/o/_apis/projects/p') return auth(403);
    if (p === '/o/p/_apis/pipelines') return pipes;
    if (p === '/o/p/_apis/build/builds') return new AzError('http', 'boom', 500);
    if (p.includes('/build/definitions/')) return new AzError('not_found', 'gone', 404);
    if (p.endsWith('/items')) return new Error('');
    if (p === '/o/p/_apis/policy/configurations') return auth();
    if (p.endsWith('/AAA1/stats/branches')) return auth();
    return undefined;
  });
  const { run, sink } = await load(r, 'project:p');
  assert.equal(run.complete, false);
  assert.equal(run.watermark, undefined);
  assert.ok(run.openItems.some((o) => o.subject === 'azure-devops:o/p' && /the project .* answered 403/.test(o.text)));
  assert.ok(run.openItems.some((o) => /the branch policies/.test(o.text) && /answered 401/.test(o.text)));
  assert.ok(run.errors.some((e) => e.startsWith('project:p: the builds: http 500: boom')));
  assert.ok(run.errors.some((e) => e.includes('the pipeline YAML: unexpected error')));
  assert.equal((sink.rows('project')[0] as O).name, 'p');
  assert.equal(sink.rows('pipeline').length, 2);
  const again = rig((p) => (p === '/o/p/_apis/policy/configurations' || p === '/o/p/_apis/pipelines' ? auth() : p === '/o/_apis/projects/p' ? auth() : undefined));
  const second = await load(again, 'project:p');
  assert.equal(second.run.openItems.filter((o) => o.class === 'access').length, 3);
  assert.deepEqual(second.run.openItems.filter((o) => o.class !== 'access').map((o) => [o.class, o.subject]), [['gap', 'azure-devops/o/p/noid']], 'the listed repository without a default branch is the one warning');
});

test('a repository list that fails is reported once and the project still loads', async () => {
  const r = rig((p) => (p === '/o/p/_apis/git/repositories' ? auth() : undefined));
  const { run, sink } = await load(r, 'project:p');
  assert.equal(run.complete, false);
  assert.ok(run.openItems.some((o) => /the repository list/.test(o.text)));
  assert.equal(sink.rows('repo').length, 0);
  const pulls = await load(r, 'prs:p/r1');
  assert.ok(pulls.run.openItems.some((o) => /the repository list/.test(o.text)));
  assert.equal(pulls.run.errors.length, 0);
});

test('pipelines: YAML is read when the repository and path are known, long text is cut at the cap, and missing pieces are tolerated', async () => {
  const long = 'x'.repeat(50);
  const pipes = { value: [
    { id: 1, name: 'long', configuration: { path: 'a.yml', repository: { id: 'aaa1' } } },
    { id: 2, name: 'short', configuration: { path: 'b.yml', repository: { id: 'AAA1' } } },
    { id: 3, name: 'nopath', configuration: { repository: { id: 'AAA1' } } },
    { id: 4, name: 'unknown repo', configuration: { path: 'c.yml', repository: { id: 'ZZZ' } } },
    { id: 'str', name: 'string id', configuration: { path: 'b.yml', repository: { id: 'AAA1' } } },
    { id: 5, name: 'nofile', configuration: { path: 'd.yml', repository: { id: 'AAA1' } } },
  ] };
  const fileFor = (u: URL) => u.searchParams.get('path');
  const over: Handler = (p, u) => {
    if (p === '/o/p/_apis/pipelines') return pipes;
    if (p.includes('/build/definitions/')) return p.endsWith('/1') ? { id: 1, repository: { id: 'AAA1', defaultBranch: 'refs/heads/dev' }, process: { yamlFilename: 'a.yml' } } : new AzError('not_found', 'x', 404);
    if (p.endsWith('/items')) return fileFor(u) === 'a.yml' ? { content: long } : fileFor(u) === 'b.yml' ? { content: 'short' } : {};
    if (p === '/o/p/_apis/build/builds') return { value: [{ id: 1, definition: { id: 1 }, finishTime: '2026-06-10T00:00:00Z', result: 'succeeded' }, { id: 9, definition: { id: 99 }, finishTime: '2026-06-10T00:00:00Z' }] };
    return undefined;
  };
  const a = rig(over, { caps: { definitionBytes: 10 } });
  const { run, sink } = await load(a, 'project:p');
  assert.deepEqual(run.errors, []);
  const rows = Object.fromEntries(sink.rows('pipeline').map((r) => [String(r.id).split('/').pop(), r as O]));
  assert.equal(rows['1']?.definition, 'x'.repeat(10));
  assert.equal(rows['1']?.x['ado.definition_truncated'], true);
  assert.equal(rows['2']?.definition, 'short');
  assert.equal(rows['3']?.definition, undefined);
  assert.equal(rows['4']?.definition, undefined);
  assert.equal(rows['5']?.definition, undefined);
  assert.ok(a.calls.some((c) => c.includes('versionDescriptor.version=dev')));
  assert.equal(rows['5']?.runs[0].total, 0);
  const off = rig(over, { definitions: false });
  await load(off, 'project:p');
  assert.equal(off.calls.some((c) => c.endsWith('/items') || c.includes('/items?')), false);
});

test('repositories: disabled ones and branchStats=false skip branch reads, nameless ones are excluded and stop the watermark', async () => {
  const r = rig();
  const { run, sink } = await load(r, 'project:p');
  assert.equal(run.complete, false);
  assert.ok(run.excluded.some((e) => e.startsWith('repo: an item without the fields')));
  assert.equal(run.watermark, undefined);
  assert.deepEqual(sink.rows('repo').map((x) => x.id), ['azure-devops/o/p/noid', 'azure-devops/o/p/r1', 'azure-devops/o/p/r2']);
  assert.equal(r.calls.filter((c) => c.includes('/stats/branches')).length, 1);
  const none = rig(undefined, { branchStats: false });
  await load(none, 'project:p');
  assert.equal(none.calls.some((c) => c.includes('/stats/branches')), false);
});

test('a complete project load marks gone the stored repositories and pipelines it no longer sees, and the project row carries its native id', async () => {
  const sink = memorySink();
  const seed = (kind: string, id: string) => sink.put(kind, [{ v: 1, kind, id, src: { system: 'azure-devops' } }], { seen: 'x', source: 'ado', unit: 'u', complete: false });
  await seed('repo', 'azure-devops/o/p/old');
  await seed('pipeline', 'azure-devops:o/p/pipeline/77');
  const r = rig((p) => (p === '/o/p/_apis/git/repositories' ? { value: [{ id: 'AAA1', name: 'r1' }] } : undefined));
  const { run } = await load(r, 'project:p', sink);
  assert.equal(run.complete, true, JSON.stringify([run.errors, run.excluded, run.openItems]));
  assert.deepEqual(sink.gone('repo'), ['azure-devops/o/p/old']);
  assert.deepEqual(sink.gone('pipeline'), ['azure-devops:o/p/pipeline/77']);
  assert.ok(run.watermark);
  assert.equal(((sink.rows('project')[0] as O).src as O).native_id, '1');
});

const PR = (n: number, over: O = {}): O => ({ pullRequestId: n, title: `t${n}`, creationDate: '2026-06-01T00:00:00Z', status: 'active', ...over });
const prRoutes = (prs: O[], extra: Handler = () => undefined): Handler => (p, u) => {
  const e = extra(p, u);
  if (e !== undefined) return e;
  if (p.endsWith('/pullrequests')) return { value: prs.filter((x) => (u.searchParams.get('searchCriteria.status') === 'all' ? true : x.status === u.searchParams.get('searchCriteria.status') || (u.searchParams.get('searchCriteria.status') === 'closed' && x.status === 'completed'))) };
  return undefined;
};

test('a full pull request load keeps good pull requests, reports bad ones, and marks gone what is stored but missing', async () => {
  const sink = memorySink();
  await sink.put('pull_request', [{ v: 1, kind: 'pull_request', id: 'azure-devops/o/p/r1#99', src: { system: 'azure-devops' } }], { seen: 'x', source: 'ado', unit: 'u', complete: false });
  const r = rig(prRoutes([PR(1), PR(2, { title: '' }), { title: 'no id' }, PR(3, { status: 'completed' })]));
  const { run } = await load(r, 'prs:p/r1', sink);
  assert.equal(run.mode, 'full');
  assert.equal(run.expected, 3);
  assert.equal(run.fetched, 2);
  assert.equal(run.complete, false);
  assert.ok(run.excluded.some((e) => e.startsWith('pull_request: an item')));
  assert.deepEqual(sink.rows('pull_request').map((x) => x.id), ['azure-devops/o/p/r1#1', 'azure-devops/o/p/r1#3', 'azure-devops/o/p/r1#99']);
  assert.deepEqual(sink.gone('pull_request'), []);
  const clean = await load(rig(prRoutes([PR(1)])), 'prs:p/r1', sink);
  assert.equal(clean.run.complete, true);
  assert.deepEqual(sink.gone('pull_request').sort(), ['azure-devops/o/p/r1#3', 'azure-devops/o/p/r1#99']);
  assert.ok(clean.run.watermark);
});

test('a delta load reads open and recently closed pull requests, is never complete for reconcile, and honours full=true', async () => {
  const stamp = '2026-06-01T00:00:00.000Z';
  const sink = memorySink();
  const r = rig(prRoutes([PR(1), PR(2, { status: 'completed' })]), { watermark: () => stamp, overlapMs: 1000 });
  const { run } = await load(r, 'prs:p/r1', sink);
  assert.equal(run.mode, 'delta');
  assert.equal(run.watermark, '2026-06-14T23:59:59.000Z');
  assert.ok(r.calls.some((c) => c.includes('searchCriteria.status=active')));
  assert.ok(r.calls.some((c) => c.includes('searchCriteria.status=completed') && c.includes('searchCriteria.minTime=2026-06-01')));
  assert.equal(sink.rows('pull_request').length, 2);
  assert.deepEqual(sink.gone('pull_request'), []);
  const full = rig(prRoutes([PR(1)]), { watermark: () => stamp, full: true });
  assert.equal((await load(full, 'prs:p/r1')).run.mode, 'full');
  const failing = rig((p, u) => (p.endsWith('/pullrequests') && u.searchParams.get('searchCriteria.status') === 'completed' ? auth() : prRoutes([PR(1)])(p, u)), { watermark: () => stamp });
  const f = await load(failing, 'prs:p/r1');
  assert.equal(f.run.complete, false);
  assert.equal(f.run.watermark, undefined);
  assert.equal(f.run.fetched, 1);
});

test('pull requests of a disabled or unknown repository load nothing, and failing sub-requests keep the unit incomplete', async () => {
  const off = await load(rig(), 'prs:p/r2');
  assert.deepEqual([off.run.fetched, off.run.errors, off.run.complete], [0, [], true]);
  const missing = await load(rig(), 'prs:p/ghost');
  assert.deepEqual(missing.run.errors, ["prs:p/ghost: the repository is not in the project's list"]);
  assert.equal(missing.run.complete, false);
  const noGuid = await load(rig((p) => (p === '/o/p/_apis/git/repositories' ? { value: [{ name: 'r9' }] } : undefined)), 'prs:p/r9');
  assert.equal(noGuid.run.complete, false);
  const subs = rig(prRoutes([PR(1, { labels: ['a', { name: 'b' }, 3], reviewers: [{ displayName: 'Rev', vote: 10 }], isDraft: true })], (p) => (p.endsWith('/threads') ? auth() : p.endsWith('/commits') ? new AzError('http', 'x', 500) : p.endsWith('/workitems') ? [{ id: '12' }] : undefined)));
  const { run, sink } = await load(subs, 'prs:p/r1');
  assert.equal(run.complete, false);
  assert.equal(run.openItems.length, 1);
  assert.equal(run.errors.length, 1);
  assert.equal(sink.rows('pull_request').length, 1);
  assert.ok(sink.rows('edge').some((e) => String(e.to) === 'azure-boards:12'));
});

test('the api builds every url from an organization, project and ids, validates the organization, and reads lists in either shape', async () => {
  assert.throws(() => makeAdoApi('bad org', async () => ({ status: 200, headers: {}, json: {} })), /organization name/);
  const urls: string[] = [];
  const answers: unknown[] = [[{ a: 1 }], { value: [{ b: 2 }] }, { nothing: true }, 'text', { content: 'body' }, { content: 5 }];
  const api = makeAdoApi('org-1', (async (url: string) => { urls.push(url); return { status: 200, headers: {}, json: answers[Math.min(urls.length - 1, answers.length - 1)] }; }) as never, '7.0');
  assert.deepEqual(await api.repositories('my proj'), [{ a: 1 }]);
  assert.deepEqual(await api.branchStats('p', 'g'), [{ b: 2 }]);
  assert.deepEqual(await api.prThreads('p', 'g', 4), []);
  assert.deepEqual(await api.project('p'), {});
  assert.equal(await api.fileText('p', 'g', '/a b.yml', undefined), 'body');
  assert.equal(await api.fileText('p', 'g', '/a.yml', 'main'), undefined);
  assert.match(urls[0] ?? '', /^https:\/\/dev\.azure\.com\/org-1\/my%20proj\/_apis\/git\/repositories\?api-version=7\.0$/);
  assert.match(urls[4] ?? '', /items\?api-version=7\.0&path=%2Fa%20b\.yml&includeContent=true&\$format=json$/);
  assert.match(urls[5] ?? '', /versionDescriptor\.version=main&versionDescriptor\.versionType=branch$/);
  assert.equal(api.org, 'org-1');
  assert.throws(() => { (api as { org: string }).org = 'x'; }, TypeError);
});

test('error text covers errors without a status, thrown values that are not errors, and access errors without a status', async () => {
  const r = rig((p) => (p === '/o/_apis/projects/p' ? new AzError('auth', 'no status') : p === '/o/p/_apis/policy/configurations' ? new AzError('network', 'down') : p === '/o/p/_apis/pipelines' ? new Thrown('just a string') : p === '/o/p/_apis/build/builds' ? new Thrown(null) : undefined));
  const { run } = await load(r, 'project:p');
  assert.ok(run.openItems.some((o) => /answered auth;/.test(o.text)));
  assert.ok(run.errors.some((e) => e.includes('the branch policies: network: down')));
  assert.ok(run.errors.some((e) => e.includes('the pipeline list: unexpected error: ')));
});

test('a draft that fails validation is named in excluded and never reaches the sink', async () => {
  const r = rig((p) => (p === '/o/p/_apis/git/repositories' ? { value: [{ id: 'AAA1', name: 'ok' }, { id: 'BBB2', name: 'bad\u0001name' }] } : undefined));
  const { run, sink } = await load(r, 'project:p');
  assert.ok(run.excluded.some((e) => e.startsWith('repo azure-devops/o/p/bad')));
  assert.deepEqual(sink.rows('repo').map((x) => x.id), ['azure-devops/o/p/ok']);
  assert.equal(run.complete, false);
});

test('the YAML is read from the repository default branch when the definition names none, and from none when neither does', async () => {
  const pipes = { value: [{ id: 1, name: 'a', configuration: { path: 'a.yml', repository: { id: 'AAA1' } } }] };
  for (const [repo, expected] of [[{ id: 'AAA1', name: 'r1', defaultBranch: 'refs/heads/trunk' }, /version=trunk/], [{ id: 'AAA1', name: 'r1' }, /items\?api-version=7\.1&path=a\.yml&includeContent=true&\$format=json$/]] as const) {
    const r = rig((p) => (p === '/o/p/_apis/pipelines' ? pipes : p === '/o/p/_apis/git/repositories' ? { value: [repo] } : p.includes('/build/definitions/') ? new AzError('not_found', 'x', 404) : undefined));
    await load(r, 'project:p');
    assert.ok(r.calls.some((c) => expected.test(c)), String(expected));
  }
});

test('a delta load with a failing open list still reads the closed ones, and a failing work item list keeps the rest of the pull request', async () => {
  const closedOnly = rig((p, u) => (p.endsWith('/pullrequests') ? (u.searchParams.get('searchCriteria.status') === 'active' ? auth() : { value: [PR(4, { status: 'completed' })] }) : undefined), { watermark: () => '2026-06-01T00:00:00.000Z' });
  const a = await load(closedOnly, 'prs:p/r1');
  assert.equal(a.run.fetched, 1);
  assert.equal(a.run.complete, false);
  const noLinks = rig(prRoutes([PR(5)], (p) => (p.endsWith('/workitems') ? auth() : undefined)));
  const b = await load(noLinks, 'prs:p/r1');
  assert.equal(b.run.fetched, 1);
  assert.equal(b.run.openItems.length, 1);
});

test('projects without a name are skipped in a limited plan and sorted among named ones', async () => {
  const r = rig((p) => (p === '/o/_apis/projects' ? { value: [{ id: '1' }, { name: 'p' }, { name: 'a' }, { id: '2' }] } : p === '/o/a/_apis/git/repositories' ? { value: [] } : undefined), { projects: ['p', 'a'] });
  assert.deepEqual((await r.src.plan(ctx())).map((u) => u.id), ['project:a', 'project:p', 'prs:p/noid', 'prs:p/r1']);
});
