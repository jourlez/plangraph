// Tests for lib/sources/entra/map.ts on partial and odd Graph answers: each reads defensively, derives roles and kinds in a fixed order and drops what cannot stand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { edge, flowApps, mapApp, mapDirectory, mapFlow, mapPolicy } from '../lib/sources/entra/map.ts';
import type { EntraTenant } from '../lib/sources/entra/map.ts';

type O = Record<string, any>;
const T: EntraTenant = { tenant: '00000000-0000-4000-8000-0000000000aa' };
const person = (o: { id?: string | undefined; name?: string | undefined }) => ((o.name ?? o.id) === undefined ? '' : `person:${o.name ?? o.id}`);
const app = (over: O = {}): O => ({ id: 'obj-1', appId: 'client-1', displayName: 'App One', ...over });
const mapped = (a: O, ex: O = {}, t: EntraTenant = T) => mapApp(t, a, { person, ...ex }) as O;

test('a directory takes its domains from the organization, else from the domain list in either shape, and its kind from the tenant type, the declaration or the flows', () => {
  const org = { displayName: 'Org', tenantType: 'AAD B2C', verifiedDomains: [{ name: 'b.example.test', isDefault: true, isInitial: false, type: 'Managed' }, { name: 'a.example.test' }, { isDefault: true }], createdDateTime: '2026-01-01T00:00:00Z' };
  const a = mapDirectory(T, org, undefined, false) as O;
  assert.deepEqual(a.x['entra.domains'].map((d: O) => d.name), ['a.example.test', 'b.example.test']);
  assert.equal(a.directory_kind, 'customer');
  assert.equal(a.name, 'Org');
  assert.equal(a.readable, true);
  assert.equal(a.x['entra.created'], '2026-01-01T00:00:00Z');
  const listed = mapDirectory(T, { tenantType: 'AAD' }, { value: [{ id: 'z.example.test', isDefault: true }, { id: 'y.example.test' }, {}] }, true) as O;
  assert.deepEqual(listed.x['entra.domains'], [{ name: 'y.example.test' }, { name: 'z.example.test', default: true }]);
  assert.equal(listed.directory_kind, 'workforce');
  const bare = mapDirectory({ ...T, label: 'Shown', kind: 'customer' }, { createdDateTime: 'not a time' }, [{ id: 'q.example.test' }], false) as O;
  assert.equal(bare.directory_kind, 'customer');
  assert.equal(bare.name, 'Shown');
  assert.equal(bare.x['entra.created'], undefined);
  assert.equal((mapDirectory(T, null, null, true) as O).directory_kind, 'customer');
  const unread = mapDirectory(T, 'nope', undefined, false) as O;
  assert.deepEqual([unread.readable, unread.name, unread.directory_kind, unread.status, unread.x], [false, T.tenant, 'workforce', 'active', { 'entra.domains': [] }]);
});

test('an app needs a client id and a name, and its role is declared, then derived from scopes, native sign-in, redirects and requested resources', () => {
  assert.equal(mapApp(T, { displayName: 'x' }, { person }), null);
  assert.equal(mapApp(T, { appId: 'c' }, { person }), null);
  const role = (a: O, declared?: string) => mapped(app(a), {}, declared === undefined ? T : { ...T, roles: { 'client-1': declared } }).role;
  assert.equal(role({ spa: { redirectUris: ['https://a.example.test'] } }, 'custom'), 'custom');
  assert.equal(role({ api: { oauth2PermissionScopes: [{ value: 'read', isEnabled: true }] } }), 'api');
  assert.equal(role({ api: { oauth2PermissionScopes: [{ value: 'read', isEnabled: false }] }, spa: { redirectUris: ['https://a.example.test'] } }), 'spa');
  assert.equal(role({ nativeAuthenticationApisEnabled: 'emailAndPassword' }), 'native');
  assert.equal(role({ nativeAuth: { enabled: true } }), 'native');
  assert.equal(role({ publicClient: { redirectUris: ['msal://x'] } }), 'native');
  assert.equal(role({ web: { redirectUris: ['https://w.example.test'] } }), 'web');
  assert.equal(role({ requiredResourceAccess: [{ resourceAppId: 'r', resourceAccess: [] }] }), 'system');
  assert.equal(role({ requiredResourceAccess: [{ resourceAppId: 'r' }], web: { redirectUris: ['https://w.example.test'] } }), 'web');
  assert.equal('role' in mapped(app()), false);
  assert.equal(role({ nativeAuthenticationApisEnabled: 'none', nativeAuth: { enabled: 'yes' } }), undefined);
});

test('client type, redirects, scopes, owners, permissions and the service principal are read defensively and sorted', () => {
  const a = mapped(app({
    id: undefined, isFallbackPublicClient: false, signInAudience: 'AzureADMyOrg', createdDateTime: '2026-02-03T04:05:06.789Z', identifierUris: ['api://b', 'api://a', '', 5],
    spa: { redirectUris: ['https://b.example.test/x', 'https://a.example.test/x', 7] }, web: 'not an object', publicClient: { redirectUris: [] },
    api: { oauth2PermissionScopes: [{ value: 'write', type: 'Admin' }, { value: 'read', isEnabled: true }, { type: 'User' }] },
    requiredResourceAccess: [{ resourceAppId: 'r2', resourceAccess: [1, 2] }, { resourceAppId: 'r1' }, { resourceAccess: [] }],
  }), { sp: { accountEnabled: false, appRoleAssignmentRequired: 'x' }, owners: [{ id: 'o1', name: 'Zed' }, { name: 'Amy' }, { name: 'Amy' }, {}], permissions: ['b:s', 'a:s'] });
  assert.equal(a.client_type, 'spa');
  assert.equal(a.src.native_id, 'client-1');
  assert.deepEqual(a.redirect_uris.map((r: O) => r.uri), ['https://a.example.test/x', 'https://b.example.test/x']);
  assert.deepEqual(a.x['entra.api_scopes'], [{ value: 'read', type: null, enabled: true }, { value: 'write', type: 'Admin', enabled: null }]);
  assert.deepEqual(a.x['entra.identifier_uris'], ['api://a', 'api://b']);
  assert.deepEqual(a.x['entra.requested_resources'], [{ resource_app_id: 'r1', permissions: 0 }, { resource_app_id: 'r2', permissions: 2 }]);
  assert.deepEqual(a.x['entra.owners'], ['person:Amy', 'person:Zed']);
  assert.deepEqual(a.permissions, ['a:s', 'b:s']);
  assert.deepEqual([a.service_principal_enabled, a.assignment_required], [false, undefined]);
  assert.equal(a.created, '2026-02-03T04:05:06.789Z');
  assert.equal('entra.object_id' in a.x, false);
  assert.equal(mapped(app({ isFallbackPublicClient: true })).client_type, 'public');
  assert.equal(mapped(app({ publicClient: { redirectUris: ['msal://x'] } })).client_type, 'public');
  assert.equal(mapped(app({ web: { redirectUris: ['https://w.example.test'] } })).client_type, 'web');
  assert.equal('client_type' in mapped(app()), false);
  const same = mapped(app({ spa: { redirectUris: ['https://a.example.test'] }, web: { redirectUris: ['https://a.example.test'] } }));
  assert.deepEqual(same.x['entra.redirects'].map((r: O) => r.platform), ['spa', 'web']);
  assert.equal(same.redirect_uris.length, 1);
  assert.equal('permissions' in mapped(app()), false);
  assert.equal(mapped(app(), { owners: [] }).x['entra.owners'].length, 0);
});

test('flows: the application condition is found in either list, a flow needs an id and name, and types, providers and attributes are cleaned', () => {
  assert.equal(flowApps({}), null);
  assert.equal(flowApps({ conditions: { applications: {} } }), null);
  assert.deepEqual(flowApps({ conditions: { applications: { includeAllApplications: true } } }), { ids: [], all: true });
  assert.deepEqual(flowApps({ conditions: { applications: { includeApplications: [{ appId: 'b' }, { appId: 'a' }, {}, 'x'] } } }), { ids: ['a', 'b'], all: false });
  const known = new Set(['a']);
  assert.equal(mapFlow(T, { displayName: 'x' }, known), null);
  assert.equal(mapFlow(T, { id: 'f' }, known), null);
  const bare = mapFlow(T, { id: 'f1', displayName: 'Flow' }, known) as O;
  assert.deepEqual([bare.row.type, bare.row.app_registrations, bare.unmatched, bare.row.x], ['unknown', [], 0, {}]);
  const typed = mapFlow(T, { id: 'f2', displayName: 'Flow', '@odata.type': '#microsoft.graph.externalUsersSelfServiceSignUpEventsFlow', priority: 3, conditions: { applications: { includeAllApplications: true, includeApplications: [{ appId: 'a' }, { appId: 'zz' }] } }, onAuthenticationMethodLoadStart: { identityProviders: [{ id: 'idp2' }, { identityProviderType: 'Google' }, { displayName: 'Named' }, {}] }, onAttributeCollection: { attributes: [{ id: 'city' }, { id: 'age' }, {}] } }, known) as O;
  assert.equal(typed.row.type, 'externalUsersSelfServiceSignUpEventsFlow');
  assert.equal(typed.unmatched, 1);
  assert.deepEqual(typed.row.app_registrations, ['entra:a']);
  assert.deepEqual(typed.row.x, { 'entra.include_all_applications': true, 'entra.identity_providers': ['Google', 'Named', 'idp2'], 'entra.attributes': ['age', 'city'], 'entra.priority': 3 });
  assert.equal((mapFlow(T, { id: 'f3', displayName: 'F', '@odata.type': '#' }, known) as O).row.type, 'unknown');
  assert.equal((mapFlow(T, { id: 'f4', displayName: 'F', onAuthenticationMethodLoadStart: 'x', onAttributeCollection: 5 }, known) as O).row.x['entra.identity_providers'], undefined);
});

test('policies need an id, name and state, and describe who and which apps they cover in words and counts', () => {
  assert.equal(mapPolicy(T, { displayName: 'p', state: 's' }), null);
  assert.equal(mapPolicy(T, { id: 'p', state: 's' }), null);
  assert.equal(mapPolicy(T, { id: 'p', displayName: 'p' }), null);
  const bare = mapPolicy(T, { id: 'p1', displayName: 'Bare', state: 'enabled' }) as O;
  assert.equal(bare.target, 'users: none; apps: none');
  assert.deepEqual(bare.x, { 'entra.conditions': {} });
  const full = mapPolicy(T, {
    id: 'p2', displayName: 'Full', state: 'enabledForReportingButNotEnforced', createdDateTime: '2026-01-01T00:00:00Z', modifiedDateTime: 'bad',
    conditions: { clientAppTypes: ['browser', 'all', 'browser'], users: { includeUsers: ['All', '11111111-aaaa-bbbb-cccc-000000000000', 'x'], excludeUsers: ['GuestsOrExternalUsers'], includeGroups: ['g1', 'g2'], excludeGroups: ['g3'], includeRoles: ['r1'], excludeRoles: ['r2', 'r3'] }, applications: { includeApplications: ['Office365'], excludeApplications: ['a1', 'a2'] } },
    grantControls: { operator: 'OR', builtInControls: ['mfa', 'block', 'mfa'], authenticationStrength: { displayName: 'Strong' } },
  }) as O;
  assert.equal(full.target, 'users: 3 users except GuestsOrExternalUsers; groups: 2 groups except 1 group; roles: 1 role; apps: Office365 except 2 apps');
  const c = full.x['entra.conditions'];
  assert.deepEqual(c.client_app_types, ['all', 'browser']);
  assert.deepEqual(c.users, { include: ['All', 'x'], include_users: 1, exclude_users: 1, include_groups: 2, exclude_groups: 1, include_roles: 1, exclude_roles: 2 });
  assert.deepEqual(c.applications, { include: ['Office365'], exclude: ['a1', 'a2'] });
  assert.deepEqual(full.x['entra.grant_controls'], { operator: 'OR', built_in: ['block', 'mfa'], authentication_strength: 'Strong' });
  assert.equal(full.x['entra.created'], '2026-01-01T00:00:00Z');
  assert.equal('entra.modified' in full.x, false);
  const groupsOnly = mapPolicy(T, { id: 'p3', displayName: 'G', state: 's', conditions: { users: { includeGroups: ['g'] } }, grantControls: { authenticationStrength: {} } }) as O;
  assert.equal(groupsOnly.target, 'users: none; groups: 1 group; apps: none');
  assert.deepEqual(groupsOnly.x['entra.grant_controls'], {});
  assert.equal((mapPolicy(T, { id: 'p4', displayName: 'G', state: 's', conditions: 'x', grantControls: { authenticationStrength: 'x' } }) as O).x['entra.grant_controls'].authentication_strength, undefined);
});

test('an edge carries its type, ends, class and evidence in a stable id', () => {
  const e = edge(T.tenant, 'uses', 'repo/x', 'entra:c', 'inferred', [{ kind: 'name_match', ref: 'r', weight: 0.5 }]) as O;
  assert.equal(e.id, 'uses|repo/x|entra:c');
  assert.deepEqual([e.src, e.confidence, e.confidence_history], [{ system: 'entra', tenant: T.tenant }, 'inferred', []]);
});
