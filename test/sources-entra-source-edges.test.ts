// Tests for lib/sources/entra/source.ts over a scripted Graph client: partial reads, grants without a client id, owners and flows read one by one,
// repo hints, and the rule that only a completely read kind may mark rows gone; plus renderSignin on odd rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AzError } from '../lib/fetch/az.ts';
import { entraSource, renderSignin } from '../lib/sources/entra/index.ts';
import type { EntraDeps, EntraTenant } from '../lib/sources/entra/index.ts';
import { memorySink } from './helpers/memory-sink.ts';

type O = Record<string, any>;
const TENANT = '00000000-0000-4000-8000-0000000000aa';
const NOW = new Date('2026-06-15T00:00:00.000Z');
const ctx = { now: () => NOW, person: (o: { id?: string; name?: string }) => ((o.name ?? o.id) === undefined ? '' : `person:${o.name ?? o.id}`) };
class Thrown { value: unknown; constructor(value: unknown) { this.value = value; } }

interface World { org?: unknown; domains?: unknown; apps?: O[]; owners?: O[]; sps?: O[]; grants?: O[]; flows?: O[]; flowOne?: Record<string, unknown>; policies?: O[]; count?: unknown; deny?: Record<string, unknown> }
function rig(w: World, extra: Partial<EntraDeps> = {}, tenant: Partial<EntraTenant> = {}) {
  const urls: string[] = [];
  const get = async (url: string) => {
    urls.push(url);
    const u = new URL(url), p = u.pathname.toLowerCase();
    const key = p.endsWith('/organization') ? 'organization' : p.endsWith('/domains') ? 'domains' : p.endsWith('/applications/$count') ? 'count' : p.includes('/beta/applications') ? 'applications' : p.endsWith('/v1.0/applications') ? 'owners' : p.endsWith('/serviceprincipals') ? 'servicePrincipals' : p.endsWith('/oauth2permissiongrants') ? 'grants' : p.includes('/authenticationeventsflows/') ? 'flowOne' : p.endsWith('/authenticationeventsflows') ? 'flows' : 'policies';
    const denied = w.deny?.[key];
    if (denied instanceof Thrown) throw denied.value;
    if (denied !== undefined) throw denied;
    const json = key === 'organization' ? (w.org === undefined ? { value: [{ displayName: 'Org', verifiedDomains: [{ name: 'a.example.test' }] }] } : w.org)
      : key === 'domains' ? (w.domains ?? { value: [{ id: 'listed.example.test' }] }) : key === 'count' ? (w.count === undefined ? (w.apps ?? []).length : w.count)
      : key === 'flowOne' ? (w.flowOne ?? {})[decodeURIComponent(p.split('/').pop() as string)]
      : { value: ({ applications: w.apps, owners: w.owners, servicePrincipals: w.sps, grants: w.grants, flows: w.flows, policies: w.policies } as O)[key] ?? [] };
    return { status: 200, headers: {}, json };
  };
  const deps: EntraDeps = { tenants: [{ tenant: TENANT, ...tenant }], client: () => ({ get } as never), ...extra };
  const src = entraSource(deps);
  const load = (sink = memorySink()) => src.load({ id: TENANT, label: 'x' }, sink, ctx).then((run) => ({ run, sink }));
  return { src, load, urls };
}
const app = (n: number, over: O = {}): O => ({ id: `obj-${n}`, appId: `client-${n}`, displayName: `App ${n}`, spa: { redirectUris: [`https://app${n}.example.test/cb`] }, ...over });

test('plan labels a tenant by its label or its id, and a unit that is not configured, or not a GUID, is refused', async () => {
  const r = rig({}, { tenants: [{ tenant: TENANT }, { tenant: 'not-a-guid' }, { tenant: '00000000-0000-4000-8000-0000000000ab', label: 'Named' }] });
  assert.deepEqual((await r.src.plan(ctx)).map((u) => u.label), [TENANT, 'Named', 'not-a-guid']);
  await assert.rejects(r.src.load({ id: 'other', label: 'x' }, memorySink(), ctx), /not a configured tenant/);
  await assert.rejects(r.src.load({ id: 'not-a-guid', label: 'x' }, memorySink(), ctx), /not a configured tenant/);
});

test('an organization without domains falls back to the domain list, and a failed single flow read keeps the flow from the list', async () => {
  const flowNoCondition = { id: 'f1', displayName: 'Flow One' };
  const r = rig({ org: { value: [{ displayName: 'Org' }] }, flows: [flowNoCondition, { id: 'f2', displayName: 'Flow Two', conditions: { applications: { includeAllApplications: true } } }, { displayName: 'no id' }], flowOne: {}, apps: [app(1)] });
  const { run, sink } = await r.load();
  assert.deepEqual(run.errors, []);
  assert.equal((sink.rows('directory')[0] as O).x['entra.domains'][0].name, 'listed.example.test');
  assert.ok(r.urls.some((u) => /\/beta\/identity\/authenticationEventsFlows\/f1$/.test(u)));
  assert.equal(r.urls.some((u) => /authenticationEventsFlows\/f2$/.test(u)), false);
  assert.deepEqual(sink.rows('user_flow').map((x) => x.id), ['entra:f1', 'entra:f2']);
  const single = rig({ flows: [flowNoCondition], flowOne: { f1: { id: 'f1', displayName: 'Flow One', conditions: { applications: { includeApplications: [{ appId: 'client-1' }] } } } }, apps: [app(1)] });
  const s = await single.load();
  assert.deepEqual((s.sink.rows('user_flow')[0] as O).app_registrations, ['entra:client-1']);
  const failing = rig({ flows: [flowNoCondition], deny: { flowOne: new AzError('http', 'trouble', 500) }, apps: [app(1)] });
  const f = await failing.load();
  assert.equal(f.sink.rows('user_flow').length, 1);
  assert.ok(f.run.errors.some((e) => e.startsWith('flows: ')));
});

test('grants map to apps by client id or by service principal, keep resource names, skip unknown clients and tolerate missing scopes', async () => {
  const r = rig({
    apps: [app(1, { id: 'obj-1' }), app(2, { id: undefined }), app(3), { id: 'obj-4', displayName: 'No client id' }], sps: [{ id: 'sp-1', appId: 'client-1' }, { appId: 'client-2' }, { id: 'sp-x' }],
    grants: [{ clientAppId: 'client-3', resourceAppId: 'client-1', scope: 'read  write' }, { clientId: 'sp-1', resourceAppId: 'external-res', scope: 'a' }, { clientId: 'sp-1' }, { clientId: 'sp-unknown', scope: 'x' }, { resourceAppId: 'client-1', scope: 'orphan' }, { clientAppId: 'client-1', resourceAppId: 'client-2', scope: '' }],
    owners: [{ id: 'obj-1', owners: [{ id: 'u1', displayName: 'Amy' }, { id: 'u2' }, { displayName: 'Only Name' }, {}, 'junk'] }, { displayName: 'no id' }, { id: 'obj-9', owners: 'no' }],
  });
  const { run, sink } = await r.load();
  assert.deepEqual(run.errors, []);
  const by = Object.fromEntries(sink.rows('app_registration').map((x) => [String(x.display_name), x as O]));
  assert.deepEqual(by['App 3']?.permissions, ['App 1:read', 'App 1:write']);
  assert.deepEqual(by['App 1']?.permissions, ['external-res:a']);
  assert.deepEqual(by['App 2']?.permissions, []);
  assert.equal(by['App 1']?.x['entra.owners'].length, 3);
  assert.deepEqual(by['App 2']?.x['entra.owners'], []);
});

test('an unreadable endpoint becomes an access item with its needs, a non-access failure an error, other exceptions escape, and nothing is marked gone for what was not read', async () => {
  const sink = memorySink();
  const seed = (kind: string, id: string) => sink.put(kind, [{ id } as never], { seen: 'x', source: 'entra', unit: TENANT, complete: true });
  await seed('app_registration', 'entra:old-app');
  await seed('edge', `in|entra:old-app|entra:${TENANT}`);
  const denied = rig({ apps: [app(1)], deny: { applications: new AzError('forbidden', 'nope', 403), policies: new AzError('auth', 'no status'), domains: new AzError('http', 'server broke', 500), organization: new AzError('not_found', 'x', 404) } });
  const { run } = await denied.load(sink);
  assert.ok(run.openItems.some((o) => o.subject.endsWith('#applications') && /403 on applications/.test(o.text) && o.needs !== undefined));
  assert.ok(run.openItems.some((o) => o.subject.endsWith('#policies') && /auth on policies/.test(o.text)));
  assert.deepEqual(sink.gone('app_registration'), []);
  assert.equal(run.expected, undefined);
  assert.equal((sink.rows('directory')[0] as O).readable, false);
  const server = rig({ org: { value: [{ displayName: 'Org' }] }, deny: { domains: new AzError('http', 'server broke', 500) } });
  assert.ok((await server.load()).run.errors.some((e) => e.startsWith('domains: ')));
  const boom = rig({ deny: { organization: new Thrown(new TypeError('programming error')) } });
  await assert.rejects(boom.load(), /programming error/);
});

test('the application count only feeds reconciliation: a bad number is ignored, a failure is ignored, and other exceptions escape', async () => {
  for (const count of [-1, 1.5, 'many', null]) assert.equal((await rig({ apps: [app(1)], count }).load()).run.expected, undefined, String(count));
  assert.equal((await rig({ apps: [app(1)], deny: { count: new AzError('forbidden', 'x', 403) } }).load()).run.expected, undefined);
  await assert.rejects(rig({ deny: { count: new Thrown(new RangeError('bug')) } }).load(), /bug/);
  const ok = await rig({ apps: [app(1)], flows: [{ id: 'f', displayName: 'F', conditions: { applications: { includeAllApplications: true } } }], policies: [{ id: 'p', displayName: 'P', state: 's' }] }).load();
  assert.equal(ok.run.expected, 4);
  assert.equal(ok.run.fetched, 4);
});

test('flows that name unknown apps are a gap, flows without a name are skipped, and a stale flow row is marked gone only after a complete read', async () => {
  const sink = memorySink();
  const seed = (kind: string, id: string) => sink.put(kind, [{ id } as never], { seen: 'x', source: 'entra', unit: TENANT, complete: true });
  await seed('user_flow', 'entra:old-flow');
  await seed('edge', `in|entra:old-flow|entra:${TENANT}`);
  await seed('edge', 'attached_to|entra:old-app|entra:old-flow');
  await seed('edge', 'uses|repo/old|entra:old-flow');
  await seed('edge', 'uses|repo/other|entra:not-ours');
  const r = rig({ apps: [app(1)], flows: [{ id: 'f1', displayName: 'Flow', conditions: { applications: { includeApplications: [{ appId: 'client-1' }, { appId: 'client-gone' }] } } }, { id: 'f2' }] }, { repoHints: { hosts: { 'APP1.EXAMPLE.TEST': 'repo/app1' } } });
  const { run } = await r.load(sink);
  assert.ok(run.openItems.some((o) => o.class === 'gap' && /Flow \(1\)/.test(o.text)));
  assert.deepEqual(sink.gone('user_flow'), ['entra:old-flow']);
  assert.deepEqual(sink.gone('edge').sort(), ['attached_to|entra:old-app|entra:old-flow', `in|entra:old-flow|entra:${TENANT}`, 'uses|repo/old|entra:old-flow']);
});

test('repo hints link a redirect host or an exact app name to a repo; local and numeric hosts and ambiguous names are never linked', async () => {
  const apps = [
    app(1, { displayName: 'Shop Front', spa: { redirectUris: ['https://shop.example.test/cb', 'http://localhost:3000/cb'] } }), app(2, { displayName: 'Ambiguous', spa: { redirectUris: ['https://10.0.0.1/cb'] } }), app(3, { displayName: 'no-match', spa: { redirectUris: ['not a uri'] } }),
    app(4, { displayName: 'Shop Front Again', spa: { redirectUris: [] } }),
  ];
  const hints = { hosts: { 'shop.example.test': 'repo/shop', localhost: 'repo/local', '10.0.0.1': 'repo/ip' }, repos: ['org/shop-front', 'org/ambiguous', 'other/ambiguous', '///', 'a/b.c', 'z/shopfrontagain'] };
  const { sink } = await rig({ apps }, { repoHints: hints }).load();
  const uses = sink.rows('edge').filter((e) => e.type === 'uses').map((e) => `${e.from}>${e.to}:${e.confidence}`).sort();
  assert.deepEqual(uses, ['org/shop-front>entra:client-1:inferred', 'repo/shop>entra:client-1:deterministic', 'z/shopfrontagain>entra:client-4:inferred']);
  const onlyRepos = await rig({ apps: [app(1, { displayName: 'Plain' })] }, { repoHints: { repos: ['x/plain'] } }).load();
  assert.equal(onlyRepos.sink.rows('edge').filter((e) => e.type === 'uses').length, 1);
  const onlyHosts = await rig({ apps: [app(1)] }, { repoHints: {} }).load();
  assert.equal(onlyHosts.sink.rows('edge').filter((e) => e.type === 'uses').length, 0);
});

const dir = (over: O = {}): O => ({ id: 'd1', kind: 'directory', name: 'Dir', tenant_id: 't1', directory_kind: 'customer', env: 'prod', ...over });
const sApp = (over: O = {}): O => ({ id: 'a1', display_name: 'App', client_id: 'c1', redirect_uris: [{ uri: 'https://x.example.test/cb', host_kind: 'custom-domain' }], ...over });
const inEdge = (app: string, d = 'd1'): O => ({ id: `in|${app}|${d}`, type: 'in', from: app, to: d });

test('renderSignin: duplicates sort by id, apps without redirect hosts or flows show dashes, retired and gone rows are hidden, and the env filter can be off', () => {
  const rows = {
    directory: [dir({ id: 'd2', name: 'Same Name', env: 'nonprod' }), dir({ id: 'd1', name: 'Same Name', brand: 'Brand', readable: false }), dir({ id: 'd3', name: 'Old', status: 'retired' }), dir({ id: 'd4', gone: '2026-01-01' })],
    app_registration: [sApp({ id: 'a2', display_name: 'Same', client_id: 'c2', redirect_uris: undefined, native_auth: { enabled: true } }), sApp({ id: 'a1', display_name: 'Same' }), sApp({ id: 'a3', display_name: 'Api only', redirect_uris: [], native_auth: 'x' }), sApp({ id: 'a4', gone: 'y' }), sApp({ id: 'a5', display_name: 'Pipes | here', redirect_uris: [{ uri: 'not a uri', host_kind: 'other' }, 5, { uri: 'https://x.example.test/cb', host_kind: 'custom-domain' }] })],
    user_flow: [{ id: 'f1', name: 'Flow B', app_registrations: ['a1', 5] }, { id: 'f2', name: 'Flow A', app_registrations: ['a1', 'a1'] }, { id: 'f3', name: 'Gone', gone: 'x', app_registrations: ['a1'] }, { id: 'f4', name: 'Odd', app_registrations: 'no' }],
    edge: [inEdge('a2'), inEdge('a1'), inEdge('a3'), inEdge('a4'), inEdge('a5'), inEdge('missing'), { id: 'x', type: 'attached_to', from: 'a1', to: 'd1' }, { ...inEdge('a1', 'd2'), gone: 'z' }],
  };
  const md = renderSignin(rows as never, { env: null, title: 'Clients' });
  assert.match(md, /^## Clients\n/);
  assert.ok(md.indexOf('Tenant `t1`, customer, brand Brand, not read.') > 0);
  assert.equal(md.includes('Old'), false);
  assert.equal(md.includes('Api only'), false);
  assert.match(md, /\| Same \| `c1` \| `x\.example\.test` \(custom-domain\) \| Flow A, Flow B \|/);
  assert.match(md, /\| Same \| `c2` \| - \| - \|/);
  assert.match(md, /\| Pipes \\\| here \| `c1` \| `not a uri` \(other\)<br>`x\.example\.test` \(custom-domain\) \| - \|/);
  assert.ok(md.indexOf('### Same Name') < md.lastIndexOf('### Same Name'));
  assert.match(md, /_No sign-in clients\._/);
  assert.equal(md.endsWith('\n') && !md.endsWith('\n\n'), true);
  assert.match(renderSignin({ directory: [], app_registration: [], user_flow: [], edge: [] }), /_No directories with env prod\._/);
  assert.match(renderSignin({ directory: [], app_registration: [], user_flow: [], edge: [] }, { env: null }), /_No directories\._/);
  assert.match(renderSignin({ directory: [dir({ name: undefined })], app_registration: [], user_flow: [], edge: [] } as never), /### \n/);
});
