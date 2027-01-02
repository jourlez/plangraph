// The Azure source (lib/sources/azure/index.ts) over the recorded acme fixtures with injected read-only clients: what rows and edges a load emits,
// the open items, what is never requested, reconciliation (gone, partial), determinism and a run through the real azRunner rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AzError, azRunner } from '../lib/fetch/az.ts';
import type { AzClient, AzExec } from '../lib/fetch/az.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import { validateRow } from '../lib/history/validate.ts';
import { azureAccountId, azureResourceId, azureSource } from '../lib/sources/azure/index.ts';
import { repoIdOf } from '../lib/sources/ado/map.ts';
import { repoIdentity } from '../lib/sources/git/remote.ts';
import type { AzureSourceDeps } from '../lib/sources/azure/index.ts';
import type { HistoryRowDraft, SourceContext, SourceRun } from '../lib/sources/port.ts';
import { ACME_ASOF } from './helpers/acme.ts';
import { fakeArm, readFixture } from './helpers/azure-arm-fake.ts';
import type { FakeArm } from './helpers/azure-arm-fake.ts';
import { memorySink } from './helpers/memory-sink.ts';
import './helpers/account-home.ts';

const PROD = '875e4e61-beb3-4392-a4b7-f207d0a83614', NONPROD = '8c5f4ea9-4050-4861-a8d9-9a9f2d3178e8', CLASSIC = 'e6a859a0-c15a-4d32-a739-030dfc71b1e2';
const ctx: SourceContext = { now: () => new Date(ACME_ASOF), person: () => 'person:x' };
const RES = (sub: string, name: string): string => azureResourceId(sub, name);
type Row = HistoryRowDraft & Record<string, any>;
const SITES = `/subscriptions/${PROD}/resourcegroups/rg-acme-prod/providers/microsoft.web/sites`;

function setup(opts: { fake?: FakeArm; deps?: Partial<AzureSourceDeps> } = {}) {
  const fake = opts.fake ?? fakeArm(), sink = memorySink();
  const src = azureSource({ subscriptions: async () => [PROD, NONPROD, CLASSIC], client: () => fake, resolveRepo: (h) => ({ 'acme-api': 'azure-devops/acme/platform/acme-api', 'acme-batch': 'azure-devops/acme/platform/acme-batch' })[h] ?? null, ...opts.deps });
  const load = (sub: string): Promise<SourceRun> => src.load({ id: sub, label: sub }, sink, ctx);
  return { fake, sink, src, load };
}
const row = (sink: ReturnType<typeof memorySink>, kind: string, id: string): Row => sink.rows(kind).find((r) => r.id === id) as Row;
const sum30 = (name: string): number => (readFixture(`metrics/${name}-30d.json`).value[0].timeseries[0].data as Array<{ total: number }>).reduce((a, p) => a + p.total, 0);
const seedResource = (sink: ReturnType<typeof memorySink>, id: string, unit: string) => sink.put('resource', [{ v: 1, kind: 'resource', id, src: { system: 'azure' } }], { seen: ACME_ASOF, source: 'azure', unit, complete: true });

test('plan: subscriptions come from the trusted targets, lower-cased, de-duplicated, sorted; anything that is not a GUID is ignored', async () => {
  const { src } = setup({ deps: { subscriptions: async () => [PROD.toUpperCase(), NONPROD, PROD, 'not-a-guid', ''] } });
  assert.deepEqual(await src.plan(ctx), [{ id: NONPROD, label: NONPROD }, { id: PROD, label: PROD }].sort((a, b) => (a.id < b.id ? -1 : 1)));
  assert.equal(src.id, 'azure');
  assert.deepEqual([...src.kinds], ['account', 'resource', 'deployment', 'edge']);
});

test('a readable subscription: the account row and one resource row per listed resource, every draft valid, counts reconcile', async () => {
  const { sink, load } = setup(), run = await load(PROD);
  const listed = readFixture('resources/prod.json').value.length;
  assert.equal(run.fetched, listed);
  assert.equal(run.expected, listed);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.excluded, []);
  assert.deepEqual(sink.rows('account').map((r) => r.id), [azureAccountId(PROD)]);
  const acc = row(sink, 'account', azureAccountId(PROD));
  assert.deepEqual({ provider: acc.provider, name: acc.name, account_kind: acc.account_kind, readable: acc.readable, last_attempt: acc.last_attempt }, { provider: 'azure', name: 'acme-prod', account_kind: 'subscription', readable: true, last_attempt: ACME_ASOF });
  assert.equal(acc.reason, undefined);
  assert.equal(acc.src.tenant, '6b904e01-f8b2-4b6d-a2e2-8ad9e57935d4');
  assert.equal(sink.rows('resource').length, listed);
  for (const kind of ['account', 'resource', 'edge']) for (const r of sink.rows(kind)) assert.equal(validateRow(kind, r, { draft: true }), null, `${kind} ${r.id}`);
  assert.equal(run.written.added, 1 + listed + sink.rows('deployment').length + sink.rows('edge').length);
  assert.ok(sink.batches.filter((b) => b.kind !== 'edge' && b.kind !== 'deployment').every((b) => b.complete && b.unit === PROD));
});

test('generic resources carry type, kind, location, sku, tags, group and state; plans, databases and vaults keep names and tiers only', async () => {
  const { sink, load } = setup();
  await load(PROD);
  const plan = row(sink, 'resource', RES(PROD, 'acme-prod-plan'));
  assert.deepEqual({ type: plan.type, kind: plan.resource_kind, location: plan.location, sku: plan.sku, group: plan.group, env: plan.env, account: plan.account, provider: plan.provider }, { type: 'Microsoft.Web/serverfarms', kind: 'linux', location: 'eastus2', sku: 'P1v3', group: 'rg-acme-prod', env: 'prod', account: PROD, provider: 'azure' });
  assert.equal(plan.x['azure.sku_tier'], 'PremiumV3');
  assert.deepEqual(plan.tags, { env: 'prod' });
  const db = row(sink, 'resource', RES(PROD, 'acme-prod-sql/acme_orders'));
  assert.equal(db.type, 'Microsoft.Sql/servers/databases'); assert.equal(db.sku, 'S1');
  const vault = row(sink, 'resource', RES(PROD, 'acme-prod-kv'));
  assert.equal(vault.type, 'Microsoft.KeyVault/vaults');
  assert.deepEqual(Object.keys(vault).filter((k) => !['v', 'kind', 'id', 'src', 'provider', 'account', 'group', 'type', 'name', 'location', 'env', 'env_rule', 'tags', 'access', 'x'].includes(k)), [], 'a vault row holds names only');
  assert.equal(row(sink, 'resource', RES(PROD, 'acmeprodstore001')).resource_kind, 'StorageV2');
});

test('App Service facts: state, hostnames, plan, runtime, non-secret configuration, 30-day executions and function names', async () => {
  const { sink, load } = setup();
  await load(PROD);
  const api = row(sink, 'resource', RES(PROD, 'prod-acme-api'));
  assert.equal(api.state, 'Running');
  assert.deepEqual(api.hostnames, ['prod-acme-api.azurewebsites.example']);
  assert.equal(api.service_plan, 'acme-prod-plan');
  assert.deepEqual(api.runtime, { stack: 'dotnet', version: '6.0' });
  assert.deepEqual(api.config, { always_on: true, ftps_state: 'Disabled', https_only: true, linux_fx_version: 'DOTNETCORE|6.0', min_tls_version: '1.2', net_framework_version: 'v6.0' });
  assert.equal(api.last_modified, '2026-06-03T09:00:00.000Z');
  assert.deepEqual(api.access, { readable: true });
  assert.equal(api.functions, undefined, 'a web app has no functions list');
  assert.equal(api.metrics, undefined, 'metrics are read for function apps only');
  assert.deepEqual(api.tags, { env: 'prod', owner: 'platform', repo: 'acme-api' });
  const jobs = row(sink, 'resource', RES(PROD, 'prod-acme-jobs'));
  assert.deepEqual(jobs.functions, ['CacheWarm', 'InvoiceSync', 'NightlyExport']);
  assert.equal(jobs.metrics.source, 'azure-monitor'); assert.equal(jobs.metrics.window_days, 30); assert.equal(jobs.metrics.executions_30d, sum30('prod-acme-jobs'));
  assert.ok(jobs.metrics.executions_30d > 100_000);
  assert.equal(jobs.metrics.executions_90d, undefined, 'only about 31 days exist: no 90-day count');
  assert.equal(jobs.metrics.last_active, '2026-06-14');
  assert.deepEqual(jobs.runtime, { stack: 'dotnet', version: '6.0' }, 'the worker model is unknown without app settings');
  assert.equal(row(sink, 'resource', RES(PROD, 'prod-acme-notify')).runtime.version, '8.0');
  assert.deepEqual(row(sink, 'resource', RES(PROD, 'prod-acme-webhooks')).runtime, { stack: 'node', version: '18' });
  const etl = row(sink, 'resource', RES(PROD, 'prod-acme-etl'));
  assert.equal(etl.metrics.executions_30d, sum30('prod-acme-etl'));
  assert.deepEqual(etl.functions, ['LoadStaging']);
});

test('environments from tags, names and resource groups, with the rule and the finer word', async () => {
  const { sink, load } = setup();
  await load(PROD); await load(NONPROD);
  const a = row(sink, 'resource', RES(PROD, 'prod-acme-api')), q = row(sink, 'resource', RES(NONPROD, 'qa-acme-api'));
  assert.deepEqual([a.env, a.env_rule, a.x['azure.env_detail']], ['prod', 'deterministic:tag:env', 'prod']);
  assert.deepEqual([q.env, q.env_rule, q.x['azure.env_detail']], ['nonprod', 'deterministic:tag:env', 'qa']);
  assert.ok(sink.rows('resource').every((r) => ['prod', 'nonprod'].includes(r.env as string)));
  const s2 = setup({ deps: { envRules: [{ match: 'group', pattern: '^rg-acme-qa$', env: 'uat' }] } });
  await s2.load(NONPROD);
  assert.equal(row(s2.sink, 'resource', RES(NONPROD, 'qa-acme-api')).x['azure.env_detail'], 'uat', 'an organization rule decides first');
});

test('app settings are never requested or stored: one limit item per app type, no settings field, no value anywhere in the output', async () => {
  const { sink, fake, load } = setup();
  const run = await load(PROD);
  assert.deepEqual(fake.secretRequests, []);
  assert.ok(fake.urls.every((u) => !/appsettings|connectionstrings|listkeys|\/secrets|authsettings|publishingcredentials/i.test(u)));
  assert.ok(fake.methods.every((m) => m === 'GET'));
  const limits = run.openItems.filter((o) => o.class === 'limit' && o.text.startsWith('app setting names not collectable by read-only GET'));
  assert.equal(limits.length, 2, 'one for function apps, one for web apps');
  assert.ok(limits.some((l) => l.text.includes('function apps')) && limits.some((l) => l.text.includes('web apps')));
  assert.ok(sink.rows('resource').every((r) => (r as Row).settings === undefined));
  const out = JSON.stringify([...sink.rows('resource'), ...sink.rows('edge'), ...sink.rows('account'), run.openItems]);
  for (const leak of ['AzureAd__', 'Encryption__', 'dual-write', 'SecretUri', 'storage-conn', 'orders-conn', 'd0c9cb9d', 'b9f29edf', 'FUNCTIONS_WORKER_RUNTIME=']) assert.equal(out.includes(leak), false, leak);
  assert.equal(run.openItems.filter((o) => o.class === 'limit' && /31 days/.test(o.text)).length, 1, 'the 31-day Monitor limit is stated once');
});

test('metrics are requested only for function apps, only the 30-day FunctionExecutionCount', async () => {
  const { fake, load } = setup();
  await load(PROD);
  const m = fake.urls.filter((u) => u.includes('/metrics'));
  assert.equal(m.length, 4, 'jobs, etl, notify, webhooks');
  assert.ok(m.every((u) => /metricnames=FunctionExecutionCount/.test(u) && u.includes(`timespan=2026-05-16T00:00:00.000Z/${ACME_ASOF}`)));
  assert.ok(m.every((u) => !/prod-acme-api\//.test(u)));
});

test('worker model not determinable: an unverified open item per dotnet function app, none where the functions language says', async () => {
  const s = setup(), run = await s.load(PROD);
  const subjects = run.openItems.filter((o) => o.class === 'unverified' && /worker model/.test(o.text)).map((o) => o.subject).sort();
  assert.deepEqual(subjects, ['prod-acme-etl', 'prod-acme-jobs', 'prod-acme-notify'].map((n) => RES(PROD, n)));
  const fns = readFixture('sites/prod-acme-jobs.json').functions.value.map((f: any) => ({ ...f, properties: { ...f.properties, language: 'DotNetAssembly' } }));
  const s2 = setup({ fake: fakeArm({ override: { [`${SITES}/prod-acme-jobs/functions`]: { value: fns } } }) }), r2 = await s2.load(PROD);
  const jobs = row(s2.sink, 'resource', RES(PROD, 'prod-acme-jobs'));
  assert.deepEqual(jobs.runtime, { stack: 'dotnet', version: '6.0', model: 'in-process' });
  assert.equal(jobs.x['azure.runtime_model_source'], 'functions-language');
  assert.equal(r2.openItems.some((o) => o.subject === RES(PROD, 'prod-acme-jobs') && /worker model/.test(o.text)), false);
});

test('an unreadable subscription is still an account row with an access open item; nothing else is written and nothing is marked gone', async () => {
  const { sink, load } = setup();
  await seedResource(sink, RES(CLASSIC, 'old-thing'), CLASSIC);
  const run = await load(CLASSIC);
  const acc = row(sink, 'account', azureAccountId(CLASSIC));
  assert.deepEqual({ readable: acc.readable, reason: acc.reason, name: acc.name }, { readable: false, reason: 'AuthorizationFailed, needs Reader', name: CLASSIC });
  assert.equal(validateRow('account', acc, { draft: true }), null);
  assert.deepEqual(run.openItems.map((o) => [o.class, o.subject]), [['access', azureAccountId(CLASSIC)]]);
  assert.match(run.openItems[0]?.text ?? '', /AuthorizationFailed, needs Reader/);
  assert.match(run.openItems[0]?.needs ?? '', /Reader on subscription e6a859a0/);
  assert.equal(run.fetched, 0);
  assert.deepEqual(sink.gone('resource'), [], 'an unreadable list says nothing about what exists');
  assert.deepEqual(run.errors, []);
});

test('a list that fails is a partial load: no resource is written, none is marked gone, the failure is reported', async () => {
  const fake = fakeArm({ override: { [`/subscriptions/${PROD}/resources`]: new AzError('network', 'network error on GET management.azure.com/subscriptions/x/resources: timeout') } });
  const { sink, load } = setup({ fake });
  await seedResource(sink, RES(PROD, 'kept'), PROD);
  const run = await load(PROD);
  assert.equal(run.fetched, 0);
  assert.equal(run.errors.length, 1); assert.match(run.errors[0] ?? '', /timeout/);
  assert.deepEqual(sink.gone('resource'), []);
  assert.equal(sink.rows('resource').length, 1);
  assert.deepEqual(run.openItems.map((o) => o.class), ['gap']);
  assert.equal(row(sink, 'account', azureAccountId(PROD)).readable, false);
});

test('edges: an app is in its plan, a database in its server, each deterministic with ARM evidence', async () => {
  const { sink, load } = setup();
  await load(PROD);
  const e = (id: string): Row => sink.rows('edge').find((r) => r.id === id) as Row;
  const e1 = e(`in|${RES(PROD, 'prod-acme-api')}|${RES(PROD, 'acme-prod-plan')}`);
  assert.equal(e1.confidence, 'deterministic'); assert.equal(e1.type, 'in');
  assert.equal(e1.evidence[0].kind, 'serverFarmId');
  assert.equal(e(`in|${RES(PROD, 'prod-acme-etl')}|${RES(PROD, 'acme-prod-func-plan')}`).from, RES(PROD, 'prod-acme-etl'));
  const dbe = e(`in|${RES(PROD, 'acme-prod-sql/acme_orders')}|${RES(PROD, 'acme-prod-sql')}`);
  assert.equal(dbe.evidence[0].kind, 'arm_id');
  assert.deepEqual(dbe.confidence_history.map((h: any) => [h.at, h.to]), [[ACME_ASOF, 'deterministic']]);
  assert.equal(sink.rows('edge').filter((r) => r.type === 'in').length, 5 + 1, 'five apps in plans and one database in its server');
});

test('repo links only from a declaration: a repo tag is declared (resolved through the caller), an unknown tag is an open item', async () => {
  const { sink, load } = setup();
  const run = await load(PROD);
  const dep = sink.rows('edge').filter((r) => r.type === 'deployed_as') as Row[];
  assert.deepEqual(dep.map((r) => r.id).sort(), [`deployed_as|azure-devops/acme/platform/acme-api|${RES(PROD, 'prod-acme-api')}`, `deployed_as|azure-devops/acme/platform/acme-batch|${RES(PROD, 'prod-acme-jobs')}`]);
  assert.ok(dep.every((r) => r.confidence === 'declared' && r.evidence[0].kind === 'tag'));
  assert.equal(dep[0]?.evidence[0].ref, 'repo=acme-api');
  assert.equal(run.openItems.some((o) => /tag repo/.test(o.text)), false);
  const s2 = setup({ deps: { resolveRepo: () => null } }), r2 = await s2.load(PROD);
  assert.equal(s2.sink.rows('edge').filter((r) => r.type === 'deployed_as').length, 0);
  assert.equal(r2.openItems.filter((o) => o.class === 'unverified' && /tag repo/.test(o.text)).length, 2);
});

test('deployment source URL: Azure DevOps and GitHub become deterministic edges, credentials in the URL are never stored, other hosts are an open item', async () => {
  const sc = (url: string) => ({ properties: { repoUrl: url, branch: 'main', isManualIntegration: false } });
  const fake = fakeArm({ override: {
    [`${SITES}/prod-acme-api/sourcecontrols/web`]: sc('https://acme:PATTOKEN123@dev.azure.com/acme/Platform/_git/acme-api'),
    [`${SITES}/prod-acme-jobs/sourcecontrols/web`]: sc('https://github.com/Acme/batch.git'),
    [`${SITES}/prod-acme-notify/sourcecontrols/web`]: sc('https://git.example.org/x/y.git'),
  } });
  const { sink, load } = setup({ fake });
  const run = await load(PROD);
  const dep = sink.rows('edge').filter((r) => r.type === 'deployed_as') as Row[];
  const api = dep.find((r) => r.to === RES(PROD, 'prod-acme-api')) as Row;
  assert.equal(api.from, 'azure-devops/acme/platform/acme-api');
  assert.equal(api.confidence, 'deterministic');
  assert.deepEqual(api.evidence.map((x: any) => x.kind), ['sourcecontrol', 'tag'], 'both declarations are evidence on one edge');
  assert.equal(api.evidence[0].ref, 'https://dev.azure.com/acme/Platform/_git/acme-api');
  assert.equal((dep.find((r) => r.to === RES(PROD, 'prod-acme-jobs') && r.from === 'github/acme/batch') as Row).confidence, 'deterministic');
  assert.ok(run.openItems.some((o) => o.subject === RES(PROD, 'prod-acme-notify') && /does not map/.test(o.text)));
  const out = JSON.stringify([sink.rows('edge'), run.openItems, sink.rows('resource')]);
  assert.equal(out.includes('PATTOKEN123'), false);
  assert.equal(out.includes('acme:'), false);
});

test('a repo tag holding a URL is resolved without the caller', async () => {
  const list = readFixture('resources/prod.json');
  const patched = { value: list.value.map((r: any) => (r.name === 'prod-acme-api' ? { ...r, tags: { ...r.tags, repo: 'https://dev.azure.com/acme/Platform/_git/acme-api' } } : r)) };
  const { sink, load } = setup({ fake: fakeArm({ override: { [`/subscriptions/${PROD}/resources`]: patched } }), deps: { resolveRepo: () => null } });
  await load(PROD);
  assert.ok(sink.rows('edge').some((r) => r.id === `deployed_as|azure-devops/acme/platform/acme-api|${RES(PROD, 'prod-acme-api')}`));
});

test('slots: the list gives the slot rows and the app its slot names; a slot takes the environment of its app; same-name resources get distinct ids', async () => {
  const app = `/subscriptions/${PROD}/resourceGroups/rg-x/providers/Microsoft.Web/sites/shop`;
  const list = { value: [
    { id: app, name: 'shop', type: 'Microsoft.Web/sites', kind: 'app', location: 'eastus2', tags: { env: 'prod' } },
    { id: `${app}/slots/staging`, name: 'shop/staging', type: 'Microsoft.Web/sites/slots', kind: 'app', location: 'eastus2' },
    { id: `/subscriptions/${PROD}/resourceGroups/rg-x/providers/microsoft.insights/components/shop`, name: 'shop', type: 'microsoft.insights/components', kind: 'web', location: 'eastus2' },
    { id: `/subscriptions/${PROD}/resourceGroups/rg-x/providers/Microsoft.Insights/components/Shop2`, name: 'Shop2', type: 'Microsoft.Insights/components', location: 'eastus2' },
  ] };
  const fake = fakeArm({ override: {
    [`/subscriptions/${PROD}/resources`]: list,
    [app.toLowerCase()]: { properties: { state: 'Running', hostNames: ['shop.example', 'shop-staging.example'] } },
    [`${app.toLowerCase()}/config/web`]: { properties: { alwaysOn: true } },
  } });
  const s = setup({ fake }), run = await s.load(PROD), sink = s.sink;
  assert.deepEqual(run.errors, []);
  assert.deepEqual(row(sink, 'resource', RES(PROD, 'shop')).deploy_slots, ['staging']);
  assert.equal(row(sink, 'resource', RES(PROD, 'shop')).type, 'Microsoft.Web/sites');
  const slot = row(sink, 'resource', RES(PROD, 'shop/staging'));
  assert.deepEqual([slot.env, slot.env_rule], ['prod', 'deterministic:parent:tag:env'], 'a slot named staging of a prod app is prod');
  assert.ok(sink.rows('edge').some((r) => r.id === `in|${RES(PROD, 'shop/staging')}|${RES(PROD, 'shop')}`));
  assert.equal(row(sink, 'resource', RES(PROD, 'shop@microsoft.insights/components')).type, 'Microsoft.Insights/components', 'both spellings of the type are one type');
  assert.equal(row(sink, 'resource', RES(PROD, 'Shop2')).type, 'Microsoft.Insights/components');
  assert.equal(sink.rows('resource').length, 4);
  assert.equal(run.openItems.filter((o) => o.class === 'limit' && /app setting names/.test(o.text)).length, 1);
});

test('a resource list read in several pages is read whole (nextLink); duplicates and unusable entries are excluded and counted', async () => {
  const vault = (n: string): Record<string, string> => ({ id: `/subscriptions/${PROD}/resourceGroups/g/providers/Microsoft.KeyVault/vaults/${n}`, name: n, type: 'Microsoft.KeyVault/vaults' });
  const p1 = { value: [vault('v1'), { name: 'no-id', type: 'x/y' }], nextLink: `https://management.azure.com/subscriptions/${PROD}/resources?api-version=2021-04-01&$skiptoken=2` };
  const p2 = { value: [vault('V1'), vault('v2')] };
  const client: AzClient = { request: async () => { throw new Error('unused'); }, get: async (u: string) => (/subscriptions\/[^/?]+\?/.test(u) ? { status: 200, headers: {}, json: { displayName: 'one' } } : { status: 200, headers: {}, json: u.includes('skiptoken') ? p2 : p1 }) };
  const { sink, load } = setup({ deps: { client: () => client } });
  const run = await load(PROD);
  assert.deepEqual(sink.rows('resource').map((r) => r.id), [RES(PROD, 'v1'), RES(PROD, 'v2')]);
  assert.equal(run.expected, 2);
  assert.equal(run.excluded.length, 2);
});

test('reconcile: a resource the complete list no longer returns is marked gone with the edges that pointed at it; the rest is untouched', async () => {
  const { sink, load } = setup();
  await load(PROD);
  const list = readFixture('resources/prod.json');
  const without = { value: list.value.filter((r: any) => r.name !== 'prod-acme-etl' && r.name !== 'acme-prod-sql/acme_orders') };
  const src2 = azureSource({ subscriptions: async () => [PROD], client: () => fakeArm({ override: { [`/subscriptions/${PROD}/resources`]: without } }), resolveRepo: () => null });
  const run = await src2.load({ id: PROD, label: PROD }, sink, ctx);
  assert.deepEqual(sink.gone('resource'), [RES(PROD, 'acme-prod-sql/acme_orders'), RES(PROD, 'prod-acme-etl')].sort());
  assert.deepEqual(sink.gone('edge'), [`in|${RES(PROD, 'acme-prod-sql/acme_orders')}|${RES(PROD, 'acme-prod-sql')}`, `in|${RES(PROD, 'prod-acme-etl')}|${RES(PROD, 'acme-prod-func-plan')}`].sort());
  assert.equal(run.fetched, list.value.length - 2);
});

test('a repo edge to a resource that went gone is marked gone too', async () => {
  const { sink, load } = setup();
  await load(PROD);
  const list = readFixture('resources/prod.json');
  const without = { value: list.value.filter((r: any) => r.name !== 'prod-acme-jobs') };
  const src2 = azureSource({ subscriptions: async () => [PROD], client: () => fakeArm({ override: { [`/subscriptions/${PROD}/resources`]: without } }), resolveRepo: () => null });
  await src2.load({ id: PROD, label: PROD }, sink, ctx);
  assert.ok(sink.gone('edge').includes(`deployed_as|azure-devops/acme/platform/acme-batch|${RES(PROD, 'prod-acme-jobs')}`));
});

test('deterministic: two loads at the same time give the same rows byte for byte, and a repeat load changes nothing', async () => {
  const a = setup(), b = setup();
  await a.load(PROD); await b.load(PROD);
  for (const k of ['account', 'resource', 'deployment', 'edge']) assert.equal(JSON.stringify(a.sink.rows(k)), JSON.stringify(b.sink.rows(k)), k);
  const again = await a.load(PROD);
  assert.deepEqual(again.written, { added: 0, changed: 0, same: a.sink.rows('account').length + a.sink.rows('resource').length + a.sink.rows('deployment').length + a.sink.rows('edge').length });
});

test('an app that cannot be read is a resource row with access readable false and an access open item; one that vanished (404) is left as listed', async () => {
  const fake = fakeArm({ override: { [`${SITES}/prod-acme-api`]: new AzError('forbidden', 'denied', 403), [`${SITES}/prod-acme-etl`]: new AzError('not_found', 'gone', 404) } });
  const { sink, load } = setup({ fake });
  const run = await load(PROD);
  const api = row(sink, 'resource', RES(PROD, 'prod-acme-api'));
  assert.deepEqual(api.access, { readable: false, reason: 'AuthorizationFailed, needs Reader' });
  assert.equal(api.runtime, undefined);
  assert.ok(run.openItems.some((o) => o.class === 'access' && o.subject === RES(PROD, 'prod-acme-api')));
  assert.deepEqual(row(sink, 'resource', RES(PROD, 'prod-acme-etl')).access, { readable: true });
  assert.equal(validateRow('resource', api, { draft: true }), null);
});

test('through the real azRunner rules (trust binding, GET only, secret paths refused, scope = the subscription) nothing the source asks for is refused', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-src-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    trust(`azure:${PROD}`, env);
    const fake = fakeArm(), seen: string[] = [];
    const exec: AzExec = async () => ({ stdout: 'FAKE-client-token-0123456789abcdef.aaa.bbb', stderr: '' });
    const fetchImpl = async (u: string): Promise<Response> => {
      seen.push(u);
      try { return new Response(JSON.stringify((await fake.get(u)).json), { status: 200 }); } catch (e) { return new Response(JSON.stringify({ error: { message: 'x' } }), { status: (e as AzError).status ?? 500 }); }
    };
    const runner = azRunner(proveTrusted(`azure:${PROD}`, env), { exec, env, fetchImpl, sleep: async () => {} });
    const { sink, load } = setup({ deps: { client: () => runner } });
    const run = await load(PROD);
    assert.deepEqual(run.errors, []);
    assert.equal(sink.rows('resource').length, readFixture('resources/prod.json').value.length);
    assert.ok(seen.length > 20 && seen.every((u) => u.startsWith(`https://management.azure.com/subscriptions/${PROD}`)));
    assert.equal(row(sink, 'resource', RES(PROD, 'prod-acme-jobs')).metrics.executions_30d, sum30('prod-acme-jobs'));
    // a subscription the runner is not bound to is refused by the runner: a failed list, never read
    const other = setup({ deps: { client: () => runner } }), r = await other.load(NONPROD);
    assert.equal(other.sink.rows('resource').length, 0);
    assert.equal(r.openItems.length, 1); assert.equal(r.errors.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a project with spaces in its name: the edge names the repository as git and ado do, and the edge written with dashes is marked gone', async () => {
  const sc = { properties: { repoUrl: 'https://dev.azure.com/Acme/Platform%20Apis/_git/Acme-API', branch: 'main' } };
  const { sink, load } = setup({ fake: fakeArm({ override: { [`${SITES}/prod-acme-api/sourcecontrols/web`]: sc } }), deps: { resolveRepo: () => null } });
  const app = RES(PROD, 'prod-acme-api'), old = `deployed_as|azure-devops/acme/platform-apis/acme-api|${app}`;
  const seed = (id: string, to: string) => sink.put('edge', [{ v: 1, kind: 'edge', id, src: { system: 'azure' }, type: 'deployed_as', from: id.split('|')[1], to }], { seen: ACME_ASOF, source: 'azure', unit: PROD, complete: false });
  const other = `deployed_as|azure-devops/acme/platform-apis/other|${app}`;
  await seed(old, app);
  await seed(other, app);
  await load(PROD);
  const from = repoIdentity('https://dev.azure.com/Acme/Platform%20Apis/_git/Acme-API', 'x').id;
  assert.equal(from, repoIdOf('Acme', 'Platform Apis', 'Acme-API'), 'git and ado agree');
  assert.ok(sink.rows('edge').some((r) => r.id === `deployed_as|${from}|${app}`), 'azure agrees with them');
  assert.deepEqual(sink.gone('edge'), [old], 'only the dashed form of an edge written now goes');
});
