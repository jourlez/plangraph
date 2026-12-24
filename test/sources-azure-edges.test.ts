// Tests for lib/sources/azure (index, facts, env) over a scripted read-only client: unreadable subscriptions and apps, odd lists, name collisions, slots,
// function apps, deployment sources and tags, validation drops and reconciliation; plus the pure helpers on their edge inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AzError } from '../lib/fetch/az.ts';
import { azureSource } from '../lib/sources/azure/index.ts';
import type { AzureSourceDeps } from '../lib/sources/azure/index.ts';
import { classifyEnv } from '../lib/sources/azure/env.ts';
import { defaultRepoId, executionSummary, laterOf, repoFromUrl, runtimeOf, toTime } from '../lib/sources/azure/facts.ts';
import { memorySink } from './helpers/memory-sink.ts';

type O = Record<string, any>;
const SUB = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-06-15T00:00:00.000Z');
const ctx = { now: () => NOW, person: () => 'person:x' };
const arm = (group: string, type: string, name: string) => `/subscriptions/${SUB}/resourceGroups/${group}/providers/${type}/${name}`;
class Thrown { value: unknown; constructor(value: unknown) { this.value = value; } }
type Handler = (path: string) => unknown;

function rig(items: unknown, over: Handler = () => undefined, deps: Partial<AzureSourceDeps> = {}) {
  const urls: string[] = [];
  const get = async (url: string) => {
    const u = new URL(url), p = u.pathname.toLowerCase();
    urls.push(url);
    let a = over(p);
    if (a === undefined) a = p === `/subscriptions/${SUB}` ? { displayName: 'Sub One', state: 'Enabled', tenantId: 'T-1' } : p === `/subscriptions/${SUB}/resources` ? (items instanceof Error ? items : { value: items }) : new AzError('not_found', 'none', 404);
    if (a instanceof Thrown) throw a.value;
    if (a instanceof Error) throw a;
    return { status: 200, headers: {}, json: a };
  };
  const client = { get, request: (_m: string, u: string) => get(u) } as never;
  return { src: azureSource({ subscriptions: async () => [SUB], client: () => client, ...deps }), urls };
}
const load = async (r: ReturnType<typeof rig>, sink = memorySink()) => ({ run: await r.src.load({ id: SUB.toUpperCase(), label: 'x' }, sink, ctx), sink });
const rows = (sink: ReturnType<typeof memorySink>, kind = 'resource') => sink.rows(kind) as Array<O>;
const site = (name: string, over: O = {}) => ({ id: arm('rg-prod', 'Microsoft.Web/sites', name), name, type: 'Microsoft.Web/sites', kind: 'app', ...over });

test('an unreadable subscription is still an account row; a denied list asks for Reader, other failures are a gap and an error, and nothing is marked gone', async () => {
  const denied = await load(rig(new AzError('forbidden', 'AuthorizationFailed', 403), (p) => (p === `/subscriptions/${SUB}` ? new AzError('http', 'x', 500) : undefined)));
  assert.equal(rows(denied.sink, 'account')[0]?.readable, false);
  assert.equal(rows(denied.sink, 'account')[0]?.name, SUB);
  assert.equal(denied.run.openItems[0]?.class, 'access');
  assert.deepEqual(denied.run.errors, []);
  for (const [err, code] of [[new AzError('http', 'server said no', 500), 'http'], [new Thrown('plain string'), 'other']] as const) {
    const r = rig(new Error('unused'), (p) => (p === `/subscriptions/${SUB}/resources` ? err : undefined));
    const { run, sink } = await load(r);
    assert.equal(run.openItems[0]?.class, 'gap');
    assert.match(run.openItems[0]?.text ?? '', new RegExp(`\\(${code}\\)`));
    assert.equal(run.errors.length, 1);
    assert.equal(rows(sink, 'account')[0]?.readable, false);
    assert.equal(rows(sink).length, 0);
  }
  const stored = memorySink();
  await stored.put('resource', [{ id: `azure:${SUB}/old` } as never], { seen: 'x', source: 'azure', unit: SUB, complete: true });
  await load(rig(new AzError('http', 'x', 500)), stored);
  assert.deepEqual(stored.gone('resource'), []);
});

test('listed items without id, name or type or with a repeated id are excluded, and the expected count follows', async () => {
  const good = site('app1');
  const { run, sink } = await load(rig([good, 'text', null, { id: good.id.toUpperCase(), name: 'again', type: 'Microsoft.Web/sites' }, { name: 'n', type: 't' }, { id: arm('g', 'Microsoft.Storage/storageAccounts', 'st1'), name: 'st1' }]));
  assert.equal(run.excluded.length, 5);
  assert.equal(run.expected, 1);
  assert.equal(rows(sink).length, 1);
});

test('resources that share a name get the app the plain id and the others an @type suffix, in a stable order', async () => {
  const items = [
    { id: arm('g', 'Microsoft.Insights/components', 'shared'), name: 'shared', type: 'microsoft.insights/components' },
    { id: arm('g', 'Microsoft.Web/sites', 'shared'), name: 'shared', type: 'Microsoft.Web/sites', kind: 'app' },
    { id: arm('g2', 'Microsoft.Insights/components', 'Shared'), name: 'Shared', type: 'Microsoft.Insights/components' },
    { id: arm('g', 'Microsoft.Storage/storageAccounts', 'shared'), name: 'shared', type: 'Microsoft.Storage/storageAccounts' },
  ];
  const { sink } = await load(rig(items));
  assert.deepEqual(rows(sink).map((r) => r.id).sort(), [`azure:${SUB}/Shared@microsoft.insights/components`, `azure:${SUB}/shared`, `azure:${SUB}/shared@microsoft.insights/components`, `azure:${SUB}/shared@microsoft.storage/storageaccounts`]);
  assert.ok(rows(sink).every((r) => r.type === 'Microsoft.Insights/components' || !r.type.startsWith('microsoft.')));
});

test('an app that cannot be read is flagged, a missing one is only noted, and the app, plan and edges come from the site answer', async () => {
  const plan = arm('rg-prod', 'Microsoft.Web/serverfarms', 'plan1');
  const items = [site('ok', { identity: { type: 'SystemAssigned', principalId: 'pid' }, sku: { name: 'P1', tier: 'Premium' }, tags: { env: 'prod' } }), site('denied'), site('broken'), site('gone')];
  const path = (n: string) => arm('rg-prod', 'microsoft.web/sites', n).toLowerCase().replace('resourcegroups', 'resourcegroups');
  const r = rig(items, (p) => {
    if (p === `${path('ok')}`.replace(/^/, '') || p.endsWith('/sites/ok')) return { properties: { serverFarmId: plan, httpsOnly: true, state: 'Running', hostNames: ['b.example.test', '', 'a.example.test', 5], lastModifiedTimeUtc: '2026-06-01T00:00:00Z' } };
    if (p.endsWith('/sites/ok/config/web')) return { properties: { alwaysOn: true, linuxFxVersion: 'NODE|20-lts' } };
    if (p.endsWith('/sites/denied')) return new AzError('forbidden', 'no', 403);
    if (p.endsWith('/sites/broken')) return new AzError('http', 'bad', 500);
    return undefined;
  });
  const { run, sink } = await load(r);
  const byName = Object.fromEntries(rows(sink).map((x) => [x.name, x]));
  assert.deepEqual(byName.ok.access, { readable: true });
  assert.equal(byName.ok.runtime.stack, 'node');
  assert.deepEqual(byName.ok.hostnames, ['a.example.test', 'b.example.test']);
  assert.equal(byName.ok.service_plan, 'plan1');
  assert.equal(byName.ok.identity, 'SystemAssigned');
  assert.equal(byName.ok.x['azure.principal_id'], 'pid');
  assert.equal(byName.ok.last_modified, '2026-06-01T00:00:00.000Z');
  assert.deepEqual(byName.denied.access, { readable: false, reason: 'AuthorizationFailed, needs Reader' });
  assert.deepEqual(byName.broken.access, { readable: false, reason: 'the app could not be read (http)' });
  assert.deepEqual(byName.gone.access, { readable: true });
  assert.equal(run.openItems.filter((o) => o.class === 'access').length, 2);
  assert.ok(run.errors.some((e) => e.startsWith('gone: ')));
  assert.ok(rows(sink, 'edge').some((e) => e.type === 'in' && String(e.to).endsWith('/plan1')));
  assert.ok(run.openItems.some((o) => o.class === 'limit' && /web apps/.test(o.text)));
  assert.equal(run.openItems.some((o) => /function apps/.test(o.text)), false);
});

test('a config answer that is flat is used as it is, and a config that fails is reported unless it is a 404', async () => {
  const r = rig([site('flat'), site('failing')], (p) => (p.endsWith('/sites/flat') ? {} : p.endsWith('/sites/flat/config/web') ? { alwaysOn: false } : p.endsWith('/sites/failing') ? {} : p.endsWith('/sites/failing/config/web') ? new AzError('http', 'cfg trouble', 500) : undefined));
  const { run, sink } = await load(r);
  assert.deepEqual(rows(sink).find((x) => x.name === 'flat')?.config, { always_on: false });
  assert.ok(run.errors.some((e) => e.startsWith('failing config/web: ')));
});

test('function apps list their functions and language, sum 30-day executions, tolerate failures and say when the worker model is unknown', async () => {
  const fnApp = (name: string, kind = 'functionapp') => site(name, { kind });
  const r = rig([fnApp('f1'), fnApp('f2'), fnApp('f3'), fnApp('f4,linux')], (p) => {
    if (/\/sites\/f\d(,linux)?$/.test(p)) return { properties: { state: 'Running' } };
    if (p.endsWith('/sites/f1/config/web')) return { netFrameworkVersion: 'v8.0' };
    if (p.endsWith('/sites/f1/functions')) return { value: [{ properties: { name: 'A', language: 'DotNetAssembly' } }, { name: 'app/B', properties: { language: 'Java' } }, 'junk', { properties: {} }, { properties: { name: 'A' } }] };
    if (p.endsWith('/sites/f1/providers/microsoft.insights/metrics')) return { value: [{ timeseries: [{ data: [{ timeStamp: '2026-06-10T00:00:00Z', total: 5 }] }] }] };
    if (p.endsWith('/sites/f2/config/web')) return { netFrameworkVersion: 'v8.0' };
    if (p.endsWith('/sites/f2/functions')) return new AzError('http', 'fn trouble', 500);
    if (p.endsWith('/sites/f2/providers/microsoft.insights/metrics')) return new AzError('forbidden', 'x', 403);
    if (p.endsWith('/sites/f3/providers/microsoft.insights/metrics')) return new AzError('http', 'metric trouble', 500);
    if (p.endsWith('/sites/f3/functions')) return { value: [] };
    return undefined;
  });
  const { run, sink } = await load(r);
  const byName = Object.fromEntries(rows(sink).map((x) => [x.name, x]));
  assert.deepEqual(byName.f1.functions, ['A', 'B']);
  assert.equal(byName.f1.runtime.model, 'in-process');
  assert.deepEqual(byName.f1.metrics, { source: 'azure-monitor', executions_30d: 5, window_days: 30, last_active: '2026-06-10' });
  assert.equal(byName.f2.functions, undefined);
  assert.equal(byName.f2.metrics, undefined);
  assert.ok(run.errors.some((e) => e.startsWith('f2 functions: ')));
  assert.ok(run.errors.some((e) => e.startsWith('f3 metrics: ')));
  assert.ok(run.openItems.some((o) => o.class === 'unverified' && o.subject.endsWith('/f2')));
  assert.equal(run.openItems.some((o) => o.class === 'unverified' && o.subject.endsWith('/f1')), false);
  assert.ok(run.openItems.some((o) => o.class === 'limit' && /function apps/.test(o.text)));
  assert.ok(run.openItems.some((o) => o.class === 'limit' && /execution counts/.test(o.text)));
});

test('deployment sources and repo tags make deployed_as edges; unknown hosts and unknown tags are open items; slots take their app verdict', async () => {
  const appArm = arm('rg-prod', 'Microsoft.Web/sites', 'web');
  const items = [
    site('web', { tags: { env: 'prod' } }), { id: `${appArm}/slots/stage`, name: 'web/stage', type: 'Microsoft.Web/sites/slots', kind: 'app' }, { id: `${arm('rg-x', 'Microsoft.Web/sites', 'ghost')}/slots/s1`, name: 'ghost/s1', type: 'Microsoft.Web/sites/slots' },
    site('a1'), site('a2', { tags: { Repo: 'acme-api' } }), site('a3', { tags: { repository: 'https://github.com/Owner/Thing.git' } }), site('a4', { tags: { 'git-repo': 'unknown-thing' } }), site('a5', { tags: { 'source-repo': 'weird value!!' } }), site('a6', { tags: { env: 'dev' } }),
  ];
  const sourceOf: Record<string, string> = { web: 'https://dev.azure.com/org/proj/_git/web', a1: 'https://git.example.test/x/y', a2: `https://user:${'x'.repeat(3)}@github.com/Own/Rep`, a6: 'not a url' };
  const r = rig(items, (p) => {
    const m = /\/sites\/([a-z0-9]+)\/sourcecontrols\/web$/.exec(p);
    if (m) return sourceOf[m[1] as string] === undefined ? new AzError('forbidden', 'x', 403) : { properties: { repoUrl: sourceOf[m[1] as string] } };
    if (/\/sites\/[a-z0-9]+$/.test(p)) return { properties: {} };
    return undefined;
  }, { resolveRepo: (h) => (h === 'acme-api' ? 'azure-devops/org/proj/acme-api' : h === 'weird value!!' ? 'azure-devops/org/proj/w' : null) });
  const { run, sink } = await load(r);
  const edges = rows(sink, 'edge').map((e) => `${e.type}|${e.from}|${e.to}|${e.confidence}`);
  assert.ok(edges.some((e) => e.startsWith('deployed_as|azure-devops/org/proj/web|') && e.endsWith('deterministic')));
  assert.ok(edges.some((e) => e.startsWith('deployed_as|github/own/rep|')));
  assert.ok(edges.some((e) => e.startsWith('deployed_as|azure-devops/org/proj/acme-api|') && e.endsWith('declared')));
  assert.ok(edges.some((e) => e.startsWith('deployed_as|github/owner/thing|') && e.endsWith('declared')));
  const tagRefs = rows(sink, 'edge').filter((e) => e.confidence === 'declared' && e.type === 'deployed_as').map((e) => e.evidence[0].ref).sort();
  assert.deepEqual(tagRefs, ['Repo=acme-api', 'repository=https://github.com/Owner/Thing', 'source-repo']);
  assert.ok(run.openItems.some((o) => /names a repository host plangraph does not map/.test(o.text)));
  assert.ok(run.openItems.some((o) => /tag git-repo of a4/.test(o.text)));
  const slot = rows(sink).find((x) => x.name === 'web/stage');
  assert.equal(slot?.env, 'prod');
  assert.match(slot?.env_rule, /^deterministic:parent:tag:env$/);
  assert.ok(edges.some((e) => e.startsWith(`in|azure:${SUB}/web/stage|azure:${SUB}/web|`)));
  assert.ok(edges.some((e) => e.startsWith(`in|azure:${SUB}/ghost/s1|azure:${SUB}/ghost|`)));
  assert.deepEqual(rows(sink).find((x) => x.name === 'web')?.deploy_slots, ['stage']);
});

test('rows that fail validation are dropped and named, and a complete load marks gone the resources and edges it no longer lists', async () => {
  const sink = memorySink();
  const seed = (kind: string, id: string) => sink.put(kind, [{ id } as never], { seen: 'x', source: 'azure', unit: SUB, complete: true });
  await seed('resource', `azure:${SUB}/old`);
  await seed('edge', `in|azure:${SUB}/old|azure:${SUB}/plan`);
  await seed('edge', `deployed_as|github/o/r|azure:${SUB}/old`);
  await seed('edge', 'deployed_as|github/o/r|azure:other/untouched');
  const items = [{ id: arm('g', 'Microsoft.Storage/storageAccounts', 'ok'), name: 'ok', type: 'Microsoft.Storage/storageAccounts' }, { id: arm('g', 'Microsoft.Storage/storageAccounts', 'bad\u0001name'), name: 'bad\u0001name', type: 'Microsoft.Storage/storageAccounts' }];
  const { run } = await load(rig(items), sink);
  assert.ok(run.errors.some((e) => e.startsWith('dropped resource ')));
  assert.deepEqual(sink.gone('resource'), [`azure:${SUB}/old`]);
  assert.deepEqual(sink.gone('edge').sort(), [`deployed_as|github/o/r|azure:${SUB}/old`, `in|azure:${SUB}/old|azure:${SUB}/plan`]);
});

test('names, kinds and ids in unusual places: a slot with a flat id, apps without a kind, a plan id without a subscription and many types on one name', async () => {
  const plain = { id: arm('rg-prod', 'Microsoft.Web/sites', 'nokind'), name: 'nokind', type: 'Microsoft.Web/sites' };
  const flatSlot = { id: arm('rg-prod', 'Microsoft.Web/sites', 'flat'), name: 'flat', type: 'Microsoft.Web/sites/slots' };
  const fnApp = site('fn1', { kind: 'functionapp' });
  const types = ['Microsoft.Compute/virtualMachines', 'Microsoft.Storage/storageAccounts', 'Microsoft.Network/publicIPAddresses', 'Microsoft.Cache/Redis'];
  const crowd = [...types.map((t) => ({ id: arm('g1', t, 'crowd'), name: 'crowd', type: t })), ...[...types].reverse().map((t) => ({ id: arm('g2', t, 'Crowd'), name: 'Crowd', type: t })), ...types.map((t) => ({ id: arm('g0', t, 'CROWD'), name: 'CROWD', type: t }))];
  const { run, sink } = await load(rig([plain, flatSlot, fnApp, ...crowd], (p) => (p === `/subscriptions/${SUB}` ? new AzError('http', 'x', 500) : p.endsWith('/sites/nokind') ? { properties: { serverFarmId: '/providers/Microsoft.Web/serverfarms/planx' } } : p.endsWith('/sites/fn1') ? {} : undefined)));
  assert.ok(rows(sink, 'edge').some((e) => e.to === `azure:${SUB}/planx`));
  assert.ok(run.openItems.some((o) => o.class === 'limit' && /function apps/.test(o.text) && o.text.includes(SUB)));
  assert.equal(rows(sink).find((r) => r.id === `azure:${SUB}/CROWD`)?.type, 'Microsoft.Cache/Redis', 'the first type in order holds the plain id');
  assert.equal(rows(sink).find((r) => r.name === 'flat')?.env, 'prod');
});

test('subscription and organization names: a limit item names the subscription, and a slot without a known parent keeps its own verdict', async () => {
  const items = [site('only', {}), { id: `${arm('rg-qa', 'Microsoft.Web/sites', 'orphan')}/slots/s`, name: 'orphan/s', type: 'Microsoft.Web/sites/slots' }];
  const { run, sink } = await load(rig(items, (p) => (p === `/subscriptions/${SUB}` ? new AzError('http', 'x', 500) : undefined)));
  assert.ok(run.openItems.some((o) => o.class === 'limit' && o.text.includes(SUB)));
  assert.equal(rows(sink).find((x) => x.name === 'orphan/s')?.env, 'nonprod');
  const noDetails = await load(rig([{ id: arm('g', 'Microsoft.Storage/storageAccounts', 's'), name: 's', type: 'Microsoft.Storage/storageAccounts', provisioningState: 'Succeeded', identity: 'weird', sku: 'weird' }]));
  const r = rows(noDetails.sink)[0] as O;
  assert.equal(r.state, 'Succeeded');
  assert.equal(r.identity, undefined);
  assert.equal(r.sku, undefined);
});

test('toTime, laterOf, runtimeOf, executionSummary, repoFromUrl and defaultRepoId on their edge inputs', () => {
  assert.equal(toTime('+275760-09-13T00:00:00Z'), undefined);
  assert.equal(toTime('2026-06-01T00:00:00'), '2026-06-01T00:00:00.000Z');
  assert.equal(toTime('nope'), undefined);
  assert.equal(toTime(3), undefined);
  assert.equal(laterOf(undefined, 'b'), 'b');
  assert.equal(laterOf('a', undefined), 'a');
  assert.equal(laterOf('a', 'b'), 'b');
  assert.equal(laterOf('c', 'b'), 'c');
  assert.equal(laterOf('a', 'a'), 'a');
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'NODE|~' }, { functionApp: false }), { runtime: { stack: 'node' } });
  assert.deepEqual(runtimeOf({ linuxFxVersion: '1bad|1.0' }, { functionApp: false }), { runtime: { version: '1.0' } });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'custom-stack|v2' }, { functionApp: true }), { runtime: { stack: 'custom-stack', version: '2' } });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'DOTNET-ISOLATED|8.0' }, { functionApp: true }), { runtime: { stack: 'dotnet', version: '8.0', model: 'isolated' }, modelSource: 'linuxFxVersion' });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'DOTNET|6.0' }, { functionApp: true }), { runtime: { stack: 'dotnet', version: '6.0', model: 'in-process' }, modelSource: 'linuxFxVersion' });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v8.0' }, { functionApp: true, functionLanguage: 'dotnet-isolated' }), { runtime: { stack: 'dotnet', version: '8.0', model: 'isolated' }, modelSource: 'functions-language' });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v8.0' }, { functionApp: true, functionLanguage: 'Java' }), { runtime: { stack: 'dotnet', version: '8.0' } });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v4.0', pythonVersion: '~' }, { functionApp: false }), {});
  assert.deepEqual(runtimeOf(undefined, { functionApp: false }), {});
  assert.equal(executionSummary({}, NOW), undefined);
  assert.equal(executionSummary({ value: [{ timeseries: [{ data: [3, { timeStamp: 'bad', total: 1 }, { timeStamp: '2026-06-14T00:00:00Z' }, { timeStamp: '2026-06-13T00:00:00Z', total: 2.4 }, { timeStamp: '2026-06-12T00:00:00Z', total: 1 }, { timeStamp: '2020-01-01T00:00:00Z', total: 9 }, { timeStamp: '2027-01-01T00:00:00Z', total: 9 }] }] }] }, NOW)?.executions_30d, 3);
  assert.equal(executionSummary({ value: [{ timeseries: [{ data: [{ timeStamp: '2026-06-14T00:00:00Z', total: 0 }] }] }] }, NOW)?.last_active, undefined);
  assert.equal(executionSummary({ value: [{ timeseries: [{ data: [] }] }] }, NOW), undefined);
  assert.equal(repoFromUrl('ssh://host/x'), null);
  assert.equal(repoFromUrl('not a url'), null);
  assert.equal(repoFromUrl('https://dev.azure.com/o/p/_git')?.repo, undefined);
  assert.equal(repoFromUrl('https://acme.visualstudio.com/Proj/_git/Repo%2')?.repo, 'Repo%2');
  assert.equal(repoFromUrl('https://acme.visualstudio.com/Proj/_git/Repo')?.org, 'acme');
  assert.equal(repoFromUrl('https://gitlab.example.test/a/b'), null);
  assert.equal(defaultRepoId({ host: 'azure-devops', repo: 'R', url: 'u' }), 'azure-devops//' + '/r');
  assert.equal(defaultRepoId({ host: 'github', repo: 'R', url: 'u' }), 'github//r');
});

test('classifyEnv: a tag rule without a tag name never matches, and unknown matches fall through to names', () => {
  assert.deepEqual(classifyEnv({ name: 'app-qa' }, [{ match: 'tag', pattern: '.*', env: 'prod' }]), { env: 'nonprod', detail: 'qa', rule: 'inferred:resource-name:qa' });
  assert.deepEqual(classifyEnv({ name: 'x', tags: { team: 'prod' } }, [{ match: 'tag', tag: 'Team', pattern: '^prod$', env: 'prod' }]), { env: 'prod', detail: 'prod', rule: 'deterministic:config-tag:team' });
  assert.deepEqual(classifyEnv({ name: 'x' }, [{ match: 'tag', tag: 'team', pattern: '(', env: 'prod' }]), { env: 'unknown' });
});

test('three resources of one name and one type (across resource groups, or under parents of one group) never share a row id: group first, then a short hash of the ARM id', async () => {
  const items = [
    { id: arm('g1', 'Microsoft.Web/serverfarms', 'plan'), name: 'plan', type: 'Microsoft.Web/serverfarms' },
    { id: arm('g2', 'Microsoft.Web/serverfarms', 'plan'), name: 'plan', type: 'Microsoft.Web/serverfarms' },
    { id: arm('g3', 'Microsoft.Web/serverfarms', 'plan'), name: 'plan', type: 'Microsoft.Web/serverfarms' },
    ...['a', 'b', 'c'].map((p) => ({ id: `${arm('g4', 'Microsoft.Storage/storageAccounts', p)}/blobServices/default`, name: 'default', type: 'Microsoft.Storage/storageAccounts/blobServices' })),
  ];
  const { run, sink } = await load(rig(items));
  const ids = rows(sink).map((r) => r.id);
  assert.equal(ids.length, 6, 'every resource is a row');
  assert.equal(new Set(ids).size, 6, `no two rows share an id: ${ids.join(' | ')}`);
  assert.ok(ids.includes(`azure:${SUB}/plan`) && ids.includes(`azure:${SUB}/plan@microsoft.web/serverfarms@g2`) && ids.includes(`azure:${SUB}/plan@microsoft.web/serverfarms@g3`), 'groups tell the plans apart');
  assert.equal(ids.filter((x) => /default@microsoft\.storage\/storageaccounts\/blobservices@g4~[0-9a-f]{8}$/.test(x)).length, 2, 'a hash tells the same-group pair apart');
  assert.equal(run.errors.length, 0);
});

test('a function list that never answers (the same sick host) is an open item; another network error still fails the read', async () => {
  const listing = (message: string) => rig([site('broken', { kind: 'functionapp' })], (p) => (p.endsWith('/sites/broken') ? {} : p.endsWith('/sites/broken/functions') ? new AzError('network', message) : undefined));
  const slow = (await load(listing('network error on GET management.azure.com/x: timeout'))).run;
  assert.deepEqual(slow.errors, []);
  assert.ok(slow.openItems.some((o) => o.class === 'unverified' && o.subject.endsWith('/broken') && /function list/.test(o.text)));
  const down = (await load(listing('network error on GET management.azure.com/x: getaddrinfo ENOTFOUND'))).run;
  assert.equal(down.errors.length, 1);
});

test('a function app whose function list answers 400 (its host is down) is an open item, not a failed subscription', async () => {
  const r = rig([site('broken', { kind: 'functionapp' })], (p) => (p.endsWith('/sites/broken') ? {} : p.endsWith('/sites/broken/functions') ? new AzError('bad_request', 'host runtime error', 400) : undefined));
  const { run } = await load(r);
  assert.deepEqual(run.errors, []);
  assert.ok(run.openItems.some((o) => o.class === 'unverified' && o.subject.endsWith('/broken') && /function list/.test(o.text)));
});
