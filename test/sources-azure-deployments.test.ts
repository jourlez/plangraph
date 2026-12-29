// The deployment history of the Azure source (lib/sources/azure): the pure mapper of one record on the shapes the service returns, and loads over
// the acme fixtures (test/fixtures/azure-deployments) with the fake read-only client: rows, the people named, what is asked, and the open items of a history that cannot be read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AzError } from '../lib/fetch/az.ts';
import { readHistory } from '../lib/history/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import { azureResourceId, azureSource } from '../lib/sources/azure/index.ts';
import type { AzureSourceDeps } from '../lib/sources/azure/index.ts';
import { deploymentFact } from '../lib/sources/azure/facts.ts';
import { historySink } from '../lib/sources/history-sink.ts';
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
  for (const cut of ['{not json', '{"commitId":"abc","author":"Ana","tok', '[{"author":"Ana"}]', '[not json']) assert.equal(of(cut)?.message, undefined, 'a cut or unexpected structure is dropped, never stored as text');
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
  assert.equal(run.complete, false, 'the people its records name may not have been seen');
  assert.deepEqual((sink.rows('deployment') as Row[]).map((r) => r.resource), Array(5).fill(API), 'the readable app is stored; a list cut by a bad next link stores nothing of that app');
  assert.equal(sink.rows('resource').length > 5, true);
});

test('a message keeps no credential and no address: URL user info and query, e-mail addresses, named secrets and token-like text go before the cut; ordinary text stays', () => {
  const of = (message: string): string | undefined => deploymentFact(item({ start_time: T, message }))?.message;
  const mixed = 'a1B2c3D4e5F6g7H8i9J0k1L2'; // synthetic
  for (const [raw, want] of [
    ['Fetching from https://bob:hunter-two@git.example/a/b.git', 'Fetching from https://git.example/a/b.git'],
    ['Fetching from https://bob:hun/ter?two@git.example/a/b.git now', 'Fetching from https://git.example/a/b.git now'],
    ['pkg https://store.example:8443/c/a.zip?sv=1&sig=SECRETSIG#frag end', 'pkg https://store.example:8443/c/a.zip end'],
    ['by ana.torres@acme.example', 'by [email omitted]'],
    ['by Ana <ana%40acme.example>, for bob@acme.example.', 'by Ana <[email omitted]>, for [email omitted].'],
    [`deployed with ${mixed}`, 'deployed with [redacted]'],
    [`key ${'aB1/cD2+'.repeat(6)}== used`, 'key [redacted] used'],
    [`hook https://hooks.example/services/${mixed}`, 'hook https://hooks.example/services/[redacted]'],
    ['Server=x;Password=hunter-two;Timeout=5', 'Server=x;Password=[redacted];Timeout=5'],
    ['run --password hunter-two --slot qa', 'run --password [redacted] --slot qa'],
    ['API_KEY: "two words" set', 'API_KEY: [redacted] set'],
    ['Authorization: Bearer abcdefghijkl', 'Authorization: [redacted]'],
  ] as const) assert.equal(of(raw), want, raw);
  for (const kept of ['OneDeploy', 'Created via a push deployment', 'ACME-123 add the new checkout page (#45)', 'Merge branch feature/ACME-123-add-the-new-checkout-page', 'Release-20260514 of 9a4f8be to https://git.example/pkg@1.2.3', 'AzureWebApp@1']) assert.equal(of(kept), kept);
  const long = of(`${'word '.repeat(57)}https://bob:hunter-two@git.example/a ${mixed}`) as string;
  assert.equal(long.length <= 300 && !long.includes('hunter') && !long.includes('bob'), true, 'masked before the cut, so the cut never leaves half of a secret');
  assert.equal(of(`${'word '.repeat(5000)}`)?.length, 300);
});

test('a message keeps no secret of a name and value pair: arrows, JSON pairs in either order, escaped JSON, XML attributes and elements', () => {
  const of = (message: string): string | undefined => deploymentFact(item({ start_time: T, message }))?.message;
  for (const [raw, want] of [
    ['set password => hunter-two done', 'set password => [redacted] done'],
    ['set "api_key" => "hunter two" done', 'set "api_key" => [redacted] done'],
    ['token := hunter-two', 'token := [redacted]'],
    ['settings {"name":"DB_PASSWORD","slotSetting":false,"value":"hunter two"}', 'settings {"name":"DB_PASSWORD","slotSetting":false,"value":[redacted]}'],
    ['settings {"value": "hunter two", "name": "ApiKey"}', 'settings {"value": [redacted], "name": "ApiKey"}'],
    ['settings [{"name":"COLOR","value":"blue"},{"name":"DB_PASSWORD","value":"hunter"}]', 'settings [{"name":"COLOR","value":"blue"},{"name":"DB_PASSWORD","value":[redacted]}]'],
    ['settings {"password":"hun\\"ter two","color":"blue"}', 'settings {"password":[redacted],"color":"blue"}'],
    ['settings {\\"password\\":\\"hunter two\\",\\"color\\":\\"blue\\"}', 'settings {\\"password\\":[redacted],\\"color\\":\\"blue\\"}'],
    ['settings {\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"hunter two\\"}', 'settings {\\"name\\":\\"DB_PASSWORD\\",\\"value\\":[redacted]}'],
    ['conf <add key="DbPassword" value="hunter two"/><add key="Color" value="blue"/>', 'conf <add key="DbPassword" value=[redacted]/><add key="Color" value="blue"/>'],
    ["conf <add value='hunter two' name='client-secret'/>", "conf <add value=[redacted] name='client-secret'/>"],
    ['conf <user password="hunter two" color="blue"/>', 'conf <user password=[redacted] color="blue"/>'],
    ['conf <dbPassword>hunter two</dbPassword> end', 'conf <dbPassword>[redacted]</dbPassword> end'],
    ['conf <setting name="Password" serializeAs="String"><value>hunter two</value></setting>', 'conf <setting name="Password" serializeAs="String"><value>[redacted]</value></setting>'],
    ['- name: COLOR value: blue - name: DB_PASSWORD value: hunter-two', '- name: COLOR value: blue - name: DB_PASSWORD value: [redacted]'],
    ['password="hunter two never closed', 'password=[redacted]'],
  ] as const) assert.equal(of(raw), want, raw);
  for (const kept of ['set name => shop, value => 5', 'key: ACME-12 value: high', 'use <token> here and there', 'if a => b then c']) assert.equal(of(kept), kept);
});

test('a message that starts with a bracket is dropped only when it is a JSON list', () => {
  const of = (message: string): string | undefined => deploymentFact(item({ start_time: T, message }))?.message;
  for (const kept of ['[ACME-1] fix the cart', '[skip ci] docs only', '[1234] fix', '[main 9a4f8be] fix']) assert.equal(of(kept), kept);
  for (const list of ['[]', '[1, 2]', '[{"password":"x"}]', '["a"]', '[ {"a":1', '["a', '[', '[1, 2', '{"a":1}', '{"a']) assert.equal(of(list), undefined, list);
  assert.equal(of('[ACME-1] password => hunter-two'), '[ACME-1] password => [redacted]');
});

test('a hostile message costs a bounded time, whatever it repeats', () => {
  const parts = ['a', '-', '"', '\\"', "'", '<', '[', ' ', ':', '=', '@', 'a@', 'a.', 'a:', 'password', 'password=', '--password ', 'name=', 'value=', 'value="', 'name="password" ', 'value=a name=', '<a', '<password', '<password>', '="password', 'https://', 'https://a:', 'http://a@', 'key', 'access', '\n'];
  for (const p of [...parts, ...parts.map((x) => `[ACME-1] ${x}`)]) for (const end of ['', '!', '<', '"', '@']) {
    const raw = p.repeat(Math.ceil(200_000 / p.length)) + end, t0 = performance.now();
    deploymentFact(item({ start_time: T, message: raw }));
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${JSON.stringify(p)} then ${JSON.stringify(end)}: ${Math.round(ms)} ms`);
  }
});

const JOBS_LIST = `${SITES}/prod-acme-jobs/deployments`, ETL_LIST = `${SITES}/prod-acme-etl/deployments`;
const rec = (n: string, props: Record<string, unknown> = {}): unknown => ({ id: `x/deployments/${n}`, properties: { start_time: T, ...props } });

test('a record listed twice (a page that moved) is stored once and does not stop the load', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azure-dep-'));
  try {
    const { load } = setupWith(historySink(dir), { [JOBS_LIST]: { value: [rec('j1', { deployer: 'ZipDeploy' }), rec('j2'), rec('j1', { deployer: 'ZipDeploy' })] } });
    const run = await load();
    assert.deepEqual(run.errors, []);
    assert.deepEqual(readHistory(dir, 'deployment').filter((r) => String(r.resource).endsWith('/prod-acme-jobs')).map((r) => String(r.id).split('@').pop()), ['j1', 'j2']);
    assert.ok(readHistory(dir, 'edge').length > 0, 'the rows written after the deployments are there');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function setupWith(sink: ReturnType<typeof historySink>, override: Record<string, unknown>, now: string = ACME_ASOF) {
  const src = azureSource({ subscriptions: async () => [PROD], client: () => fakeArm({ override: override as never }) });
  return { load: (): Promise<SourceRun> => src.load({ id: PROD, label: PROD }, sink, { now: () => new Date(now), person: () => 'person:x' }) };
}

test('one record of an app is active: a load clears the flag of a record that left the list, and a repeated load changes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azure-dep-'));
  try {
    const sink = historySink(dir), mine = () => readHistory(dir, 'deployment').filter((r) => String(r.resource).endsWith('/prod-acme-jobs'));
    const active = (): unknown[] => mine().map((r) => [String(r.id).split('@').pop(), r.active]);
    await setupWith(sink, { [JOBS_LIST]: { value: [rec('old', { active: true, deployer: 'ZipDeploy', message: 'first', status: 4 })] } }).load();
    const before = mine()[0] as Record<string, unknown>;
    await setupWith(sink, { [JOBS_LIST]: new AzError('http', 'the service answered 503', 503) }, '2026-06-19T00:00:00.000Z').load();
    assert.deepEqual(active(), [['old', true]], 'a list that could not be read says nothing');
    await setupWith(sink, { [JOBS_LIST]: { value: [{ id: 'x/deployments/bad name', properties: {} }] } }, '2026-06-19T01:00:00.000Z').load();
    assert.deepEqual(active(), [['old', true]], 'neither does a list without one usable record');
    const next = { [JOBS_LIST]: { value: [rec('new', { start_time: '2026-06-10T10:00:00Z', active: true })] } };
    await setupWith(sink, next, '2026-06-20T00:00:00.000Z').load();
    assert.deepEqual(active(), [['new', true], ['old', false]]);
    const after = mine()[1] as Record<string, unknown>, facts = ({ h: _h, seen: _s, active: _a, ...rest }: Record<string, unknown>) => rest;
    assert.deepEqual(facts(after), facts(before), 'nothing else of the record changes, and it is not gone');
    const files = JSON.stringify(readHistory(dir, 'deployment')), again = await setupWith(sink, next, '2026-06-21T00:00:00.000Z').load();
    assert.deepEqual([again.written.added, JSON.stringify(readHistory(dir, 'deployment')) === files], [0, true], 'the second load writes no deployment row');
    await setupWith(sink, { [JOBS_LIST]: { value: [] } }, '2026-06-22T00:00:00.000Z').load();
    assert.deepEqual(active(), [['new', false], ['old', false]], 'an empty list was read: none of the stored records is live');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a list that marks two records active keeps the flag of the newest', async () => {
  const fake = fakeArm({ override: { [JOBS_LIST]: { value: [rec('a', { active: true }), rec('b', { active: true, start_time: '2026-06-02T10:00:00Z' }), rec('c', { active: true, start_time: '2026-05-02T10:00:00Z' })] } } });
  const { sink, load } = setup({ fake });
  await load();
  assert.deepEqual((sink.rows('deployment') as Row[]).filter((r) => r.resource.endsWith('/prod-acme-jobs')).map((r) => r.active), [false, true, false]);
});

test('an app whose records are all unusable gets a gap item, an app with an empty list none', async () => {
  const fake = fakeArm({ override: { [ETL_LIST]: { value: [{ id: 'x/deployments/a b', properties: { start_time: T } }, { id: 'x/deployments/q', properties: {} }] }, [JOBS_LIST]: { value: [] } } });
  const { load } = setup({ fake }), run = await load();
  assert.deepEqual(run.openItems.filter((o) => /deployment history/.test(o.text)), [{ class: 'gap', subject: azureResourceId(PROD, 'prod-acme-etl'), text: 'deployment history of prod-acme-etl could not be used: none of its 2 records has a usable id and time' }]);
  assert.equal(run.complete, false);
  assert.notEqual((await setup().load()).complete, false, 'every history read: whole');
});
