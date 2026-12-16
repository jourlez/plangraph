// The Entra source against the acme directories served through the real read-only Graph client: every draft validates, the rows are right,
// nothing secret is asked for or kept, loads are deterministic, gone rows are marked only after a complete read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { entraSource } from '../lib/sources/entra/index.ts';
import type { EntraDeps } from '../lib/sources/entra/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { HistoryRowDraft, SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { acmeWorld, ctx, endpointOf } from './sources-entra-world.ts';
import type { World } from './sources-entra-world.ts';

const RETAIL = 'd0c9cb9d-6856-41a0-a2c7-c0fc1c705f9f';
const KINDS = ['directory', 'app_registration', 'user_flow', 'access_policy', 'edge'] as const;

async function loadAll(w: World, deps: EntraDeps = w.deps, sink = memorySink()): Promise<{ sink: ReturnType<typeof memorySink>; runs: SourceRun[] }> {
  const src = entraSource(deps), runs: SourceRun[] = [];
  for (const u of await src.plan(ctx)) runs.push(await src.load(u, sink, ctx));
  return { sink, runs };
}
const row = (sink: ReturnType<typeof memorySink>, kind: string, id: string): HistoryRowDraft => sink.rows(kind).find((r) => r.id === id) as HistoryRowDraft;
const x = (r: HistoryRowDraft): Record<string, any> => r.x as Record<string, any>;

test('plan lists one unit per configured tenant, sorted by id', async () => {
  const w = acmeWorld();
  const units = await entraSource(w.deps).plan(ctx);
  assert.equal(units.length, 5);
  assert.deepEqual(units.map((u) => u.id), [...units.map((u) => u.id)].sort());
  assert.ok(units.some((u) => u.id === RETAIL && u.label === 'Acme Retail'));
  assert.deepEqual(entraSource(w.deps).kinds, KINDS);
});

test('every draft of every kind passes validateRow (draft mode), and ids follow the kind rules', async () => {
  const { sink } = await loadAll(acmeWorld({ owners: true }));
  let n = 0;
  for (const kind of KINDS) for (const r of sink.rows(kind)) { n++; assert.equal(validateRow(kind, r, { draft: true }), null, `${kind} ${r.id}`); }
  assert.ok(n > 60);
  assert.deepEqual(sink.rows('directory').length, 5);
  assert.equal(sink.rows('app_registration').length, 4 + 3 + 4 + 3 + 2);
  assert.equal(sink.rows('user_flow').length, 5);
  assert.equal(sink.rows('access_policy').length, 2 + 2 + 3 + 2 + 2);
});

test('directory: tenant id, name, domains, customer kind from the tenant type, brand and env from the declaration', async () => {
  const { sink } = await loadAll(acmeWorld());
  const d = row(sink, 'directory', `entra:${RETAIL}`);
  assert.deepEqual({ ...d, x: undefined }, { v: 1, kind: 'directory', id: `entra:${RETAIL}`, src: { system: 'entra', tenant: RETAIL, native_id: RETAIL }, tenant_id: RETAIL, name: 'Acme Retail', brand: 'acme-retail', env: 'prod', directory_kind: 'customer', status: 'active', readable: true, x: undefined });
  assert.equal(x(d)['entra.tenant_type'], 'CIAM');
  assert.deepEqual(x(d)['entra.domains'], [{ name: 'acme-retail.example', default: true, initial: true, type: 'Managed' }]);
  assert.equal(row(sink, 'directory', `entra:${acmeWorld().tenantId('sandbox')}`).brand, undefined);
});

test('app registration: client id, audience, redirect URIs with host_kind, derived role, native auth, scopes, service principal, consented permissions', async () => {
  const { sink } = await loadAll(acmeWorld());
  const web = row(sink, 'app_registration', 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed');
  assert.equal(web.display_name, 'Acme Retail Web');
  assert.equal(web.client_id, 'b3f0ee47-2b9f-4719-afa5-c5acc6869eed');
  assert.equal(web.sign_in_audience, 'AzureADandPersonalMicrosoftAccount');
  assert.equal(web.role, 'spa');
  assert.equal(web.client_type, 'spa');
  assert.deepEqual(web.redirect_uris, [{ uri: 'https://app.acme-retail.example/auth/callback', host_kind: 'custom-domain' }]);
  assert.deepEqual(x(web)['entra.redirects'], [{ uri: 'https://app.acme-retail.example/auth/callback', platform: 'spa', env: 'prod' }]);
  assert.equal(web.created, '2026-01-31T09:00:00.000Z');
  assert.equal(web.service_principal_enabled, true);
  assert.equal(web.assignment_required, false);
  assert.deepEqual(web.permissions, ['Acme Retail API:access_as_user']);

  const mobile = row(sink, 'app_registration', 'entra:5fa81dcd-96ef-486c-aef1-acf51df32a4d');
  assert.equal(mobile.role, 'native');
  assert.equal(mobile.client_type, 'public');
  assert.deepEqual(mobile.native_auth, { enabled: true, setting: null });
  assert.deepEqual(mobile.redirect_uris, [{ uri: 'msauth://acme.acme-retail/callback', host_kind: 'other' }]);
  assert.deepEqual(x(mobile)['entra.redirects'], [{ uri: 'msauth://acme.acme-retail/callback', platform: 'publicClient', env: 'other' }]);

  const api = row(sink, 'app_registration', 'entra:b9f29edf-3fce-4b78-a66a-0b2a3645b29f');
  assert.equal(api.role, 'api');
  assert.deepEqual(x(api)['entra.api_scopes'], [{ value: 'access_as_user', type: 'User', enabled: true }]);
  assert.deepEqual(x(api)['entra.identifier_uris'], ['api://b9f29edf-3fce-4b78-a66a-0b2a3645b29f']);
  assert.deepEqual(api.redirect_uris, []);

  const backend = row(sink, 'app_registration', 'entra:3ab0bb8c-4096-46c0-aa8d-3e4a035d07eb');
  assert.equal(backend.role, 'system');
  assert.deepEqual(backend.permissions, ['Acme Retail API:Orders.ReadWrite.All']);
});

test('roles derived from structure match the acme roles, except the declared ones (help-desk) which need a declaration', async () => {
  const w = acmeWorld(), { sink } = await loadAll(w);
  for (const b of w.bundles.values()) for (const a of b.applications) {
    const got = row(sink, 'app_registration', `entra:${a.appId}`).role;
    if (a._role === 'help-desk') assert.equal(got, 'spa'); else assert.equal(got, a._role, a.displayName);
  }
  const help = (w.bundles.get(w.tenantId('help')) as Record<string, any>).applications.find((a: any) => a._role === 'help-desk');
  const declared = { ...w.deps, tenants: w.tenants.map((t) => (t.tenant === w.tenantId('help') ? { ...t, roles: { [help.appId]: 'help-desk' } } : t)) };
  const again = await loadAll(w, declared);
  assert.equal(row(again.sink, 'app_registration', `entra:${help.appId}`).role, 'help-desk');
});

test('owners become person ids through ctx.person; a failed owners read leaves the field out and opens an access item', async () => {
  const { sink } = await loadAll(acmeWorld({ owners: true }));
  assert.deepEqual(x(row(sink, 'app_registration', 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed'))['entra.owners'], ['person:ana-torres']);
  assert.deepEqual(x(row(sink, 'app_registration', 'entra:b9f29edf-3fce-4b78-a66a-0b2a3645b29f'))['entra.owners'], []);
  const w = acmeWorld({ owners: true }); w.deny.set('*:owners', 403);
  const r = await loadAll(w);
  assert.equal(x(row(r.sink, 'app_registration', 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed'))['entra.owners'], undefined);
  assert.ok(r.runs.every((run) => run.openItems.some((o) => o.class === 'access' && o.subject.endsWith('#owners'))));
});

test('user flow: name, type without the odata prefix, the apps it lists as ids; edges attached_to run from the app to the flow', async () => {
  const { sink } = await loadAll(acmeWorld());
  const f = sink.rows('user_flow').find((r) => r.name === 'Acme Retail sign-up and sign-in') as HistoryRowDraft;
  assert.equal(f.type, 'externalUsersSelfServiceSignUpEventsFlow');
  assert.deepEqual(f.app_registrations, ['entra:5fa81dcd-96ef-486c-aef1-acf51df32a4d', 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed']);
  assert.deepEqual(x(f)['entra.identity_providers'], ['EmailPassword-OAUTH']);
  assert.deepEqual(x(f)['entra.attributes'], ['displayName', 'email']);
  const edge = row(sink, 'edge', `attached_to|entra:5fa81dcd-96ef-486c-aef1-acf51df32a4d|${f.id}`);
  assert.equal(edge.confidence, 'declared');
  assert.equal(edge.type, 'attached_to');
});

test('a flow list answer without the application condition is completed by reading each flow alone', async () => {
  const w = acmeWorld(); w.stripFlowConditions = true;
  const { sink } = await loadAll(w);
  const f = sink.rows('user_flow').find((r) => r.name === 'Acme Retail sign-up and sign-in') as HistoryRowDraft;
  assert.equal((f.app_registrations as string[]).length, 2);
  assert.ok(w.requests.some((u) => /authenticationEventsFlows\/48256e7b/.test(u)));
});

test('a flow that names an app the tenant does not list keeps only known apps and opens a gap item', async () => {
  const w = acmeWorld(), b = w.bundles.get(RETAIL) as Record<string, any>;
  b.userFlows[0].conditions.applications.includeApplications.push({ appId: '99999999-0000-4000-8000-000000000009' });
  const { sink, runs } = await loadAll(w);
  assert.equal(((sink.rows('user_flow').find((r) => r.name === 'Acme Retail sign-up and sign-in') as HistoryRowDraft).app_registrations as string[]).length, 2);
  const run = runs.find((r) => r.unit === RETAIL) as SourceRun;
  assert.ok(run.openItems.some((o) => o.class === 'gap' && /not in the application list/.test(o.text)));
});

test('access policy: name, state, a target summary, conditions and grant controls; user ids are counted, not stored', async () => {
  const { sink } = await loadAll(acmeWorld());
  const p = sink.rows('access_policy').find((r) => r.name === 'Require MFA for staff') as HistoryRowDraft;
  assert.equal(p.state, 'enabled');
  assert.equal(p.target, 'users: All except 1 user; apps: All');
  assert.deepEqual(x(p)['entra.grant_controls'], { operator: 'OR', built_in: ['mfa'] });
  assert.deepEqual(x(p)['entra.conditions'].client_app_types, ['all']);
  assert.equal(x(p)['entra.conditions'].users.exclude_users, 1);
  assert.ok(!JSON.stringify(p).includes('8c11cc7e-3a19-48a0-a754-311bd0932e28'));
  const blocked = sink.rows('access_policy').find((r) => r.name === 'Block classic authentication') as HistoryRowDraft;
  assert.deepEqual(x(blocked)['entra.grant_controls'].built_in, ['block']);
});

test('edges: every app, flow and policy is `in` its directory; the edge ids are type|from|to', async () => {
  const { sink } = await loadAll(acmeWorld());
  const e = row(sink, 'edge', `in|entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed|entra:${RETAIL}`);
  assert.deepEqual({ type: e.type, confidence: e.confidence, history: e.confidence_history }, { type: 'in', confidence: 'declared', history: [] });
  assert.equal(sink.rows('edge').filter((r) => r.type === 'in').length, 16 + 5 + 11);
  assert.equal(sink.rows('edge').filter((r) => r.type === 'attached_to').length, sink.rows('user_flow').reduce((n, f) => n + (f.app_registrations as string[]).length, 0));
  assert.equal(sink.rows('edge').filter((r) => r.type === 'attached_to').length, 8);
});

test('app to repo: a redirect host in the host map is deterministic; an exact name match to one repo is inferred; a name shared by two repos links nothing', async () => {
  const w = acmeWorld();
  const deps: EntraDeps = { ...w.deps, repoHints: { hosts: { 'app.acme-retail.example': 'azure-devops/acme/web/retail-portal' }, repos: ['azure-devops/acme/web/acme-wholesale-web', 'azure-devops/acme/a/acme-help-web', 'azure-devops/acme/b/acme-help-web'] } };
  const { sink } = await loadAll(w, deps);
  const uses = sink.rows('edge').filter((r) => r.type === 'uses');
  assert.equal(uses.length, 2);
  const det = uses.find((r) => r.confidence === 'deterministic') as HistoryRowDraft;
  assert.equal(det.from, 'azure-devops/acme/web/retail-portal');
  assert.equal(det.to, 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed');
  assert.deepEqual((det.evidence as any[]).map((e) => e.kind), ['declared']);
  const inf = uses.find((r) => r.confidence === 'inferred') as HistoryRowDraft;
  assert.equal(inf.to, 'entra:16764db0-88bf-4886-a564-9a2e603197a7');
  assert.equal((inf.evidence as any[])[0].kind, 'name_match');
  for (const r of uses) assert.equal(validateRow('edge', r, { draft: true }), null);
  // no hints, no uses edge
  assert.equal((await loadAll(acmeWorld())).sink.rows('edge').filter((r) => r.type === 'uses').length, 0);
  // localhost redirects never map to a repo by host
  const local = await loadAll(acmeWorld(), { ...w.deps, repoHints: { hosts: { 'localhost': 'azure-devops/acme/x/dev' } } });
  assert.equal(local.sink.rows('edge').filter((r) => r.type === 'uses').length, 0);
});

test('no credential is asked for or kept: every request is a GET to graph.microsoft.com, the select lists carry no credential field, no row holds one', async () => {
  const w = acmeWorld({ owners: true });
  const { sink } = await loadAll(w);
  assert.ok(w.requests.length === 40);
  for (const u of w.requests) {
    const url = new URL(u);
    assert.equal(url.host, 'graph.microsoft.com');
    assert.ok(!/credential|secret|password|keyid/i.test(decodeURIComponent(url.search)), u);
    if (/\/(applications|serviceprincipals)$/i.test(url.pathname)) assert.ok(url.searchParams.get('$select'), u);
  }
  const all = JSON.stringify(KINDS.flatMap((k) => sink.rows(k)));
  assert.ok(!/passwordCredentials|keyCredentials|clientSecret|secretText|thumbprint/i.test(all));
});

test('reconcile: expected is the directory plus the applications $count plus the flows and policies listed; matches what was written', async () => {
  const { runs } = await loadAll(acmeWorld());
  for (const run of runs) assert.equal(run.expected, run.fetched, run.unit);
  const retail = runs.find((r) => r.unit === RETAIL) as SourceRun;
  assert.equal(retail.fetched, 1 + 4 + 1 + 2);
  assert.deepEqual(retail.errors, []);
  assert.deepEqual(retail.openItems, []);
  assert.equal(retail.source, 'entra');
});

test('reconcile catches a short application list (paging that lost an app): expected stays at the source $count', async () => {
  const w = acmeWorld();
  const real = w.deps.client;
  const deps: EntraDeps = { ...w.deps, client: (t) => { const c = real(t); return { get: async (url, o) => { const r = await c.get(url, o); if (/\/beta\/applications\?/.test(url)) { (r.json as { value: unknown[] }).value.pop(); } return r; } }; } };
  const { runs } = await loadAll(w, deps);
  const retail = runs.find((r) => r.unit === RETAIL) as SourceRun;
  assert.equal(retail.expected, 1 + 4 + 1 + 2);
  assert.equal(retail.fetched, 1 + 3 + 1 + 2);
});

test('paging: the same rows come out when every list is served in pages of two', async () => {
  const one = (await loadAll(acmeWorld())).sink, w = acmeWorld(); w.pageSize = 2;
  const paged = (await loadAll(w)).sink;
  for (const k of KINDS) assert.deepEqual(paged.rows(k), one.rows(k), k);
});

test('determinism: two loads give identical drafts, the second reports every row as the same', async () => {
  const w = acmeWorld({ owners: true }), sink = memorySink();
  const first = await loadAll(w, w.deps, sink), second = await loadAll(w, w.deps, sink);
  assert.ok(first.runs.every((r) => r.written.added > 0));
  for (const run of second.runs) assert.deepEqual({ a: run.written.added, c: run.written.changed }, { a: 0, c: 0 }, run.unit);
  const fresh = (await loadAll(w)).sink;
  for (const k of KINDS) assert.deepEqual(sink.rows(k), fresh.rows(k));
});

test('writes: each kind is one batch per unit, complete when the list was read completely', async () => {
  const { sink } = await loadAll(acmeWorld());
  assert.equal(sink.batches.length, 5 * 5);
  assert.ok(sink.batches.every((b) => b.complete));
});

test('gone: an app, flow and policy the tenant no longer returns are marked gone with their edges; other tenants are untouched', async () => {
  const w = acmeWorld(), sink = memorySink();
  await loadAll(w, w.deps, sink);
  const b = w.bundles.get(RETAIL) as Record<string, any>;
  const dropApp = b.applications.find((a: any) => a.displayName === 'Acme Retail Backend').appId as string;
  b.applications = b.applications.filter((a: any) => a.appId !== dropApp);
  const dropFlow = b.userFlows[0].id as string, dropPolicy = b.conditionalAccessPolicies[1].id as string;
  b.userFlows = []; b.conditionalAccessPolicies = b.conditionalAccessPolicies.slice(0, 1);
  await loadAll(w, w.deps, sink);
  assert.deepEqual(sink.gone('app_registration'), [`entra:${dropApp}`]);
  assert.deepEqual(sink.gone('user_flow'), [`entra:${dropFlow}`]);
  assert.deepEqual(sink.gone('access_policy'), [`entra:${dropPolicy}`]);
  assert.ok(sink.gone('edge').includes(`in|entra:${dropApp}|entra:${RETAIL}`));
  assert.ok(sink.gone('edge').some((i) => i.startsWith('attached_to|') && i.includes(dropFlow)));
  assert.ok(sink.gone('edge').includes(`in|entra:${dropFlow}|entra:${RETAIL}`));
});

test('partial never deletes: when the application list is denied nothing is marked gone, no app row is written, and an access item names the access needed', async () => {
  const w = acmeWorld(), sink = memorySink();
  await loadAll(w, w.deps, sink);
  w.deny.set('*:applications', 403);
  const { runs } = await loadAll(w, w.deps, sink);
  assert.deepEqual(sink.gone('app_registration'), []);
  assert.deepEqual(sink.gone('edge'), []);
  assert.equal(sink.rows('app_registration').length, 16);
  const run = runs.find((r) => r.unit === RETAIL) as SourceRun;
  const item = run.openItems.find((o) => o.subject === `entra:${RETAIL}#applications`) as SourceRun['openItems'][number];
  assert.equal(item.class, 'access');
  assert.match(item.needs ?? '', /Application\.Read\.All/);
  assert.equal(run.expected, undefined);
  const last = sink.batches.filter((b) => b.kind === 'app_registration').slice(-5);
  assert.ok(last.every((b) => b.count === 0 && !b.complete));
});

test('denied endpoints are open items of class access, not crashes: organization, flows, policies, grants, service principals', async () => {
  const w = acmeWorld();
  for (const ep of ['organization', 'flows', 'policies', 'grants', 'servicePrincipals']) w.deny.set(`${RETAIL}:${ep}`, ep === 'organization' ? 400 : 403);
  const { sink, runs } = await loadAll(w);
  const run = runs.find((r) => r.unit === RETAIL) as SourceRun;
  assert.deepEqual(run.openItems.map((o) => o.subject).sort(), ['flows', 'grants', 'organization', 'policies', 'servicePrincipals'].map((e) => `entra:${RETAIL}#${e}`).sort());
  assert.ok(run.openItems.every((o) => o.class === 'access' && (o.needs ?? '') !== ''));
  assert.deepEqual(run.errors, []);
  const d = row(sink, 'directory', `entra:${RETAIL}`);
  assert.equal(d.readable, false);
  assert.equal(d.name, 'Acme Retail');
  assert.equal(validateRow('directory', d, { draft: true }), null);
  const web = row(sink, 'app_registration', 'entra:b3f0ee47-2b9f-4719-afa5-c5acc6869eed');
  assert.equal(web.permissions, undefined);
  assert.equal(web.service_principal_enabled, undefined);
  assert.equal(validateRow('app_registration', web, { draft: true }), null);
  assert.equal(sink.rows('user_flow').filter((f) => (f.id as string) === 'entra:48256e7b-fcb6-479f-a4e8-607b957b6842').length, 0);
  assert.equal(run.expected, undefined);
});

test('a network or rate-limit failure is reported in errors (not an access item) and also blocks gone for that kind', async () => {
  const w = acmeWorld(), sink = memorySink();
  await loadAll(w, w.deps, sink);
  const real = w.deps.client;
  const deps: EntraDeps = { ...w.deps, client: (t) => { const c = real(t); return { get: async (url, o) => { if (endpointOf(new URL(url)) === 'policies') throw new (await import('../lib/fetch/az.ts')).AzError('network', 'network error on GET'); return c.get(url, o); } }; } };
  const { runs } = await loadAll(w, deps, sink);
  const run = runs.find((r) => r.unit === RETAIL) as SourceRun;
  assert.ok(run.errors.some((e) => e.startsWith('policies:')));
  assert.ok(!run.openItems.some((o) => o.subject.endsWith('#policies')));
  assert.deepEqual(sink.gone('access_policy'), []);
});

test('a bug (an error that is not an AzError) is not swallowed', async () => {
  const w = acmeWorld();
  const deps: EntraDeps = { ...w.deps, client: () => ({ get: async () => { throw new TypeError('boom'); } }) };
  await assert.rejects(() => loadAll(w, deps), /boom/);
});

test('load refuses a unit that is not a configured tenant', async () => {
  const w = acmeWorld();
  await assert.rejects(() => entraSource(w.deps).load({ id: '00000000-0000-4000-8000-0000000000ff', label: 'x' }, memorySink(), ctx), /not a configured tenant/);
});

test('a directory without a tenant type is customer when it has flows and workforce when it has none, unless the declaration says', async () => {
  const w = acmeWorld();
  const real = w.deps.client;
  const strip = (extra: (u: string, j: any) => void): EntraDeps => ({ ...w.deps, client: (t) => { const c = real(t); return { get: async (url, o) => { const r = await c.get(url, o); if (/\/v1\.0\/organization$/.test(url)) delete (r.json as any).value[0].tenantType; extra(url, r.json); return r; } }; } });
  assert.equal(row((await loadAll(w, strip(() => {}))).sink, 'directory', `entra:${RETAIL}`).directory_kind, 'customer');
  const noFlows = strip((u, j) => { if (/authenticationEventsFlows/.test(u)) j.value = []; });
  assert.equal(row((await loadAll(w, noFlows)).sink, 'directory', `entra:${RETAIL}`).directory_kind, 'workforce');
  const declared = { ...noFlows, tenants: w.tenants.map((t) => ({ ...t, kind: 'customer' as const })) };
  assert.equal(row((await loadAll(w, declared)).sink, 'directory', `entra:${RETAIL}`).directory_kind, 'customer');
});
