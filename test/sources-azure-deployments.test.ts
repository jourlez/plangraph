// The deployment history of the Azure source (lib/sources/azure): the pure mapper of one record on the shapes the service returns, and loads over
// the acme fixtures (test/fixtures/azure-deployments) with the fake read-only client: rows, the people named, what is asked, and the open items of a history that cannot be read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AzError } from '../lib/fetch/az.ts';
import { validateRow } from '../lib/history/validate.ts';
import { azureResourceId, azureSource } from '../lib/sources/azure/index.ts';
import type { AzureSourceDeps } from '../lib/sources/azure/index.ts';
import { deploymentFact } from '../lib/sources/azure/facts.ts';
import type { HistoryRowDraft, IdentityObservation, SourceContext, SourceRun } from '../lib/sources/port.ts';
import { ACME_ASOF } from './helpers/acme.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import type { FakeArm } from './helpers/azure-arm-fake.ts';
import { memorySink } from './helpers/memory-sink.ts';
import './helpers/account-home.ts';

const PROD = '875e4e61-beb3-4392-a4b7-f207d0a83614';
type Row = HistoryRowDraft & Record<string, any>;
const API = azureResourceId(PROD, 'prod-acme-api'), SITES = `/subscriptions/${PROD}/resourcegroups/rg-acme-prod/providers/microsoft.web/sites`;
function setup(opts: { fake?: FakeArm; deps?: Partial<AzureSourceDeps> } = {}) {
  const fake = opts.fake ?? fakeArm(), sink = memorySink(), seen: IdentityObservation[] = [];
  const ctx: SourceContext = { now: () => new Date(ACME_ASOF), person: (o) => { seen.push(o); return `person:${String(o.name ?? o.email).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`; } };
  const src = azureSource({ subscriptions: async () => [PROD], client: () => fake, ...opts.deps });
  const load = (): Promise<SourceRun> => src.load({ id: PROD, label: PROD }, sink, ctx);
  return { fake, sink, seen, load };
}
const item = (props: Record<string, unknown>, id = '/subscriptions/s/resourceGroups/g/providers/Microsoft.Web/sites/app/deployments/abc123'): unknown => ({ id, properties: props });
const T = '2026-06-01T10:00:00.5Z';

test('deploymentFact: the time, the tool, the state and the active flag of a record; a record without an id or a time is left out', () => {
  assert.deepEqual(deploymentFact(item({ start_time: T, end_time: '2026-06-01T10:00:30Z', deployer: 'OneDeploy', provisioningState: 'Succeeded', active: true, status: 4, author: 'N/A', author_email: 'N/A', message: 'OneDeploy' })),
    { native: 'abc123', at: '2026-06-01T10:00:00.500Z', finished: '2026-06-01T10:00:30.000Z', tool: 'OneDeploy', state: 'Succeeded', active: true, status: 4, message: 'OneDeploy' });
  assert.equal(deploymentFact(item({ received_time: T }))?.at, '2026-06-01T10:00:00.500Z', 'the received time stands in for a missing start');
  assert.equal(deploymentFact(item({ end_time: T }))?.at, '2026-06-01T10:00:00.500Z');
  assert.equal(deploymentFact(item({ start_time: T, end_time: '2026-05-01T00:00:00Z' }))?.finished, undefined, 'an end before the start is not a finish time');
  for (const bad of [item({ deployer: 'x' }), item({ start_time: 'soon' }), item({ start_time: T }, '/subscriptions/s/x/deployments/has space'), { id: 'x' }, { properties: { start_time: T } }, null, 'text', []]) assert.equal(deploymentFact(bad), undefined);
  const odd = deploymentFact(item({ start_time: T, deployer: 'bad\u0007tool', provisioningState: 'x'.repeat(41), active: 'yes', status: '4' }));
  assert.deepEqual(odd, { native: 'abc123', at: '2026-06-01T10:00:00.500Z' }, 'a value that is not plain text of the expected type is not copied');
});

test('deploymentFact: the JSON a pipeline task writes gives the commit, the branch and the build; any other message is kept as text, cut', () => {
  const msg = { type: 'deployment', commitId: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', buildId: '2005', releaseId: '12', buildNumber: '20260514.5', collectionUrl: 'https://dev.azure.com/acme/', teamProjectName: 'platform', branch: 'refs/heads/main', repositoryUrl: '' };
  const f = deploymentFact(item({ start_time: T, deployer: 'VSTS', message: JSON.stringify(msg) }));
  assert.deepEqual(f, { native: 'abc123', at: '2026-06-01T10:00:00.500Z', tool: 'VSTS', commit: 'abcdef0123456789abcdef0123456789abcdef01', branch: 'main', build: { system: 'azure-devops', org: 'acme', project: 'platform', id: '2005', number: '20260514.5', release: '12' } });
  const of = (m: unknown): ReturnType<typeof deploymentFact> => deploymentFact(item({ start_time: T, message: typeof m === 'string' ? m : JSON.stringify(m) }));
  assert.equal(of({ ...msg, collectionUrl: 'https://acme.visualstudio.com/' })?.build?.org, 'acme', 'the older host form names the organization too');
  assert.equal(of({ ...msg, buildId: 2005 })?.build?.id, '2005');
  for (const noBuild of [{ ...msg, buildId: undefined }, { ...msg, buildId: 'x1' }, { ...msg, buildId: -1 }, { ...msg, collectionUrl: 'https://tfs.example/acme/' }, { ...msg, collectionUrl: 'http://dev.azure.com/acme/' }, { ...msg, collectionUrl: 'nope' }, { ...msg, collectionUrl: 'https://dev.azure.com/' }]) {
    const g = of(noBuild);
    assert.equal(g?.build, undefined, JSON.stringify(noBuild).slice(0, 80));
    assert.equal(g?.commit, 'abcdef0123456789abcdef0123456789abcdef01', 'the commit is kept without the build');
  }
  assert.equal(of({ commitId: 'not-a-sha', buildId: '5', collectionUrl: 'https://dev.azure.com/acme/' })?.commit, undefined);
  assert.deepEqual(of({ ...msg, teamProjectName: undefined, buildNumber: undefined, releaseId: undefined })?.build, { system: 'azure-devops', org: 'acme', id: '2005' });
  assert.equal(of('  Created via a\n push   deployment ')?.message, 'Created via a push deployment');
  assert.equal(of('{not json')?.message, '{not json');
  assert.equal(of('x'.repeat(400))?.message?.length, 300);
  assert.equal(of(JSON.stringify(msg))?.message, undefined, 'the JSON itself is not stored as text');
  assert.equal(of('')?.message, undefined);
});

test('deploymentFact: an author is only what the record names: N/A and an empty value name nobody, an email needs an @', () => {
  const a = (author: unknown, author_email: unknown): unknown => deploymentFact(item({ start_time: T, author, author_email }))?.author;
  assert.equal(a('N/A', 'N/A'), undefined);
  assert.equal(a('n/a', ''), undefined);
  assert.equal(a(undefined, undefined), undefined);
  assert.deepEqual(a('Ana Torres', ''), { name: 'Ana Torres' });
  assert.deepEqual(a('Ana Torres', 'ana@acme.example'), { name: 'Ana Torres', email: 'ana@acme.example' });
  assert.deepEqual(a('N/A', 'ana@acme.example'), { email: 'ana@acme.example' });
  assert.deepEqual(a('Ana', 'not-an-address'), { name: 'Ana' });
});

test('a load writes one deployment row per record of every app: when, tool, state, commit, build, message; every draft is valid and none is ever marked gone', async () => {
  const { sink, load, seen } = setup(), run = await load();
  assert.deepEqual(run.errors, []);
  const rows = sink.rows('deployment') as Row[];
  assert.deepEqual(rows.map((r) => r.id), [1, 2, 3, 4, 5].map((n) => `${API}@${String(n).repeat(32)}`).concat(`${azureResourceId(PROD, 'prod-acme-jobs')}@${'7'.repeat(32)}`), 'the record without a time is left out');
  for (const r of rows) assert.equal(validateRow('deployment', r, { draft: true }), null, r.id);
  const [vsts, one, old, zip, sha] = rows as [Row, Row, Row, Row, Row];
  assert.deepEqual({ resource: vsts.resource, at: vsts.at, finished: vsts.finished, tool: vsts.tool, author: vsts.author, state: vsts.state, active: vsts.active, commit: vsts.commit, branch: vsts.branch, build: vsts.build, message: vsts.message, x: vsts.x },
    { resource: API, at: '2026-06-03T09:07:10.123Z', finished: '2026-06-03T09:07:40.500Z', tool: 'VSTS', author: 'person:ana-torres', state: 'Succeeded', active: true, commit: '1751e0db2e5427e5a4d0aa02bbf3f7dcebacfb9a', branch: 'main', build: { system: 'azure-devops', org: 'acme', project: 'platform', id: '2005', number: '20260514.5' }, message: undefined, x: { 'azure.status': 4 } });
  assert.equal(vsts.src.native_id, `/subscriptions/${PROD}/resourceGroups/rg-acme-prod/providers/Microsoft.Web/sites/prod-acme-api/deployments/${'1'.repeat(32)}`);
  assert.deepEqual([one.tool, one.author, one.message, one.build, one.commit, one.active], ['OneDeploy', undefined, 'OneDeploy', undefined, undefined, false]);
  assert.deepEqual([old.tool, old.state, (old.build as Row).id, (old.build as Row).release], ['VSTS_FUNCTIONS_V1', undefined, '777', '12'], 'a record without a state has no state');
  assert.deepEqual([zip.tool, zip.message], ['ZipDeploy', 'Created via a push deployment']);
  assert.deepEqual([sha.commit, sha.build, sha.branch], ['9a4f8be2ab57cec465d27cb11d9cbea25818f46c', undefined, 'main']);
  assert.deepEqual(seen.filter((o) => o.name === 'Ana Torres'), [{ system: 'git', name: 'Ana Torres' }], 'the author goes through the identity pass; N/A names nobody');
  assert.equal(JSON.stringify(rows).includes('scm.azurewebsites'), false, 'the log and site addresses of a record are never copied');
  assert.deepEqual(sink.batches.filter((b) => b.kind === 'deployment').map((b) => [b.count, b.complete]), [[6, false]]);
  assert.deepEqual(sink.gone('deployment'), []);
  await sink.put('deployment', [{ v: 1, kind: 'deployment', id: `${API}@old-one`, src: { system: 'azure' } }], { seen: ACME_ASOF, source: 'azure', unit: PROD, complete: false });
  await load();
  assert.deepEqual(sink.gone('deployment'), [], 'a record the service no longer lists stays');
  assert.equal(run.openItems.some((o) => /deployment history/.test(o.text)), false);
});

test('the history is asked once per app and slot, GET only, under the app; deployments: false asks nothing', async () => {
  const { fake, load } = setup();
  await load();
  const asked = fake.urls.filter((u) => /\/deployments\?/.test(u));
  assert.deepEqual(asked.map((u) => new URL(u).pathname.split('/').at(-2)).sort(), ['prod-acme-api', 'prod-acme-etl', 'prod-acme-jobs', 'prod-acme-notify', 'prod-acme-webhooks']);
  assert.ok(asked.every((u) => new URL(u).searchParams.get('api-version') === '2023-12-01' && new URL(u).pathname.endsWith('/deployments')));
  assert.deepEqual([...new Set(fake.methods)], ['GET']);
  assert.deepEqual(fake.secretRequests, []);
  const off = setup({ deps: { deployments: false } });
  await off.load();
  assert.equal(off.fake.urls.some((u) => u.includes('/deployments')), false);
  assert.deepEqual(off.sink.rows('deployment'), []);
});

test('a slot has its own history, asked under the slot and stored under the slot row', async () => {
  const app = `/subscriptions/${PROD}/resourceGroups/rg-x/providers/Microsoft.Web/sites/shop`, slot = `${app}/slots/staging`;
  const fake = fakeArm({ override: {
    [`/subscriptions/${PROD}/resources`]: { value: [{ id: app, name: 'shop', type: 'Microsoft.Web/sites', kind: 'app' }, { id: slot, name: 'shop/staging', type: 'Microsoft.Web/sites/slots', kind: 'app' }] },
    [app.toLowerCase()]: { properties: { state: 'Running' } },
    [`${slot.toLowerCase()}/deployments`]: { value: [{ id: `${slot}/deployments/s1`, properties: { start_time: T, deployer: 'ZipDeploy', message: 'x' } }] },
  } });
  const { sink, load } = setup({ fake });
  await load();
  assert.deepEqual(fake.urls.filter((u) => u.includes('/deployments')).map((u) => new URL(u).pathname.toLowerCase()).sort(), [`${app.toLowerCase()}/deployments`, `${slot.toLowerCase()}/deployments`]);
  assert.deepEqual((sink.rows('deployment') as Row[]).map((r) => [r.id, r.resource]), [[`${azureResourceId(PROD, 'shop/staging')}@s1`, azureResourceId(PROD, 'shop/staging')]]);
});

test('a history that cannot be read is an open item of that app and never a failed load: 403 asks for Reader, any other failure is a gap, a vanished app (404) is left as listed', async () => {
  const fake = fakeArm({ override: {
    [`${SITES}/prod-acme-etl/deployments`]: new AzError('forbidden', 'the service answered 403', 403),
    [`${SITES}/prod-acme-notify/deployments`]: new AzError('http', 'the service answered 503', 503),
    [`${SITES}/prod-acme-webhooks/deployments`]: new AzError('not_found', 'the service answered 404', 404),
    [`${SITES}/prod-acme-jobs/deployments`]: { value: [{ id: 'x/deployments/j1', properties: { start_time: T } }], nextLink: 'https://evil.example/next' },
  } });
  const { sink, load } = setup({ fake }), run = await load();
  const items = run.openItems.filter((o) => /deployment history/.test(o.text));
  assert.deepEqual([...items].sort((a, b) => (a.subject < b.subject ? -1 : 1)), [
    { class: 'access', subject: azureResourceId(PROD, 'prod-acme-etl'), text: 'deployment history of prod-acme-etl is not readable: AuthorizationFailed, needs Reader', needs: `Reader on subscription ${PROD} for the signed-in Azure CLI identity (Microsoft.Web/sites/deployments/read)` },
    { class: 'gap', subject: azureResourceId(PROD, 'prod-acme-jobs'), text: 'deployment history of prod-acme-jobs could not be read (bad_host)', needs: 'run the load again' },
    { class: 'gap', subject: azureResourceId(PROD, 'prod-acme-notify'), text: 'deployment history of prod-acme-notify could not be read (http)', needs: 'run the load again' },
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(run.errors, [], 'an unreadable history is not an error of the load');
  assert.deepEqual((sink.rows('deployment') as Row[]).map((r) => r.resource), Array(5).fill(API), 'the readable app is stored; a list cut by a bad next link stores nothing of that app');
  assert.equal(sink.rows('resource').length > 5, true);
});
