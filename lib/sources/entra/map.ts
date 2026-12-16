// Pure mappers from Microsoft Graph answers to history row drafts (directory, app_registration, user_flow, access_policy, edge). No I/O, no clock.
// Graph answers are untrusted data: every field is read defensively and anything of the wrong type is treated as missing.
// What is never read: client secrets, certificates, key credentials (the Graph client refuses a $select that names them), so no row can hold one.
import type { HistoryRowDraft } from '../port.ts';
import { hostEnv, hostKind } from './classify.ts';

export type Json = Record<string, unknown>;
export const SYSTEM = 'entra';

const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strs = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === 'string' && x !== '');
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const time = (v: unknown): string | undefined => (typeof v === 'string' && TIME.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined);
const by = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const uniq = (l: string[]): string[] => [...new Set(l)].sort(by);

/** Drops every key whose value is undefined, so a draft never carries a field the source did not give. */
function clean<T extends Json>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

export const dirId = (tenant: string): string => `${SYSTEM}:${tenant}`;
const appId = (clientId: string): string => `${SYSTEM}:${clientId}`;
const flowId = (id: string): string => `${SYSTEM}:${id}`;
const policyId = (id: string): string => `${SYSTEM}:${id}`;

/** The tenant's own settings the caller declares: nothing here is read from a source. */
export interface EntraTenant {
  /** the tenant (directory) id, a GUID */
  tenant: string;
  /** shown name when the directory cannot be read */
  label?: string;
  brand?: string;
  /** for example `prod` or `nonprod` */
  env?: string;
  status?: 'active' | 'retired';
  /** `workforce` or `customer`, used only when the organization answer does not say */
  kind?: 'workforce' | 'customer';
  /** declared roles by client id (spa, api, native, help-desk, wholesale, system, ...), which win over the derived role */
  roles?: Readonly<Record<string, string>>;
}

const src = (tenant: string, native: string): HistoryRowDraft['src'] => ({ system: SYSTEM, tenant, native_id: native });

// ---------------------------------------------------------------- directory
export function mapDirectory(tenant: EntraTenant, org: unknown, domains: unknown, flowsExist: boolean): HistoryRowDraft {
  const o = isObj(org) ? org : null;
  const tenantType = str(o?.tenantType);
  const verified = arr(o?.verifiedDomains).filter(isObj).map((d) => clean({ name: str(d.name), default: bool(d.isDefault), initial: bool(d.isInitial), type: str(d.type) }));
  const fromList = arr(isObj(domains) ? domains.value : domains).filter(isObj).map((d) => clean({ name: str(d.id), default: bool(d.isDefault), initial: undefined, type: undefined }));
  const doms = (verified.length > 0 ? verified : fromList).filter((d) => d.name !== undefined).sort((a, b) => by(String(a.name), String(b.name)));
  const kind: 'workforce' | 'customer' = tenantType !== undefined ? (/ciam|b2c/i.test(tenantType) ? 'customer' : 'workforce') : (tenant.kind ?? (flowsExist ? 'customer' : 'workforce'));
  return clean({
    v: 1, kind: 'directory', id: dirId(tenant.tenant), src: src(tenant.tenant, tenant.tenant),
    tenant_id: tenant.tenant, name: str(o?.displayName) ?? tenant.label ?? tenant.tenant, brand: tenant.brand, env: tenant.env,
    directory_kind: kind, status: tenant.status ?? 'active', readable: o !== null,
    x: clean({ 'entra.tenant_type': tenantType, 'entra.created': time(o?.createdDateTime), 'entra.domains': doms }),
  }) as unknown as HistoryRowDraft;
}

// ---------------------------------------------------------------- app registration
export interface AppExtras {
  /** service principal of the app, when read */
  sp?: Json | undefined;
  /** owner display names with their ids, when read */
  owners?: ReadonlyArray<{ id?: string | undefined; name?: string | undefined }> | undefined;
  /** consented permissions as `<resource>:<scope>` strings; undefined when the grants were not read */
  permissions?: string[] | undefined;
  /** the person-id function of the source context */
  person: (o: { id?: string | undefined; name?: string | undefined }) => string;
}

interface Redirect { uri: string; platform: 'spa' | 'web' | 'publicClient' }
function redirectsOf(app: Json): Redirect[] {
  const out: Redirect[] = [];
  for (const platform of ['spa', 'web', 'publicClient'] as const) {
    const p = app[platform];
    for (const uri of strs(isObj(p) ? p.redirectUris : undefined)) out.push({ uri, platform });
  }
  return out;
}

function nativeAuthOf(app: Json): { enabled: boolean; setting: string | null } | undefined {
  const raw = app.nativeAuthenticationApisEnabled;
  if (typeof raw === 'string') return { enabled: raw !== 'none', setting: raw };
  const n = app.nativeAuth;
  if (isObj(n) && typeof n.enabled === 'boolean') return { enabled: n.enabled, setting: null };
  return undefined;
}

interface Scope { value: string; type: string | null; enabled: boolean | null }
function scopesOf(app: Json): Scope[] {
  const api = isObj(app.api) ? app.api : {};
  return arr(api.oauth2PermissionScopes).filter(isObj).flatMap((s) => (str(s.value) === undefined ? [] : [{ value: String(s.value), type: str(s.type) ?? null, enabled: bool(s.isEnabled) ?? null }])).sort((a, b) => by(a.value, b.value));
}

/** The role of an app: the declared one, else derived from what it exposes and where it signs in. null when nothing says. */
function deriveRole(app: Json, declared?: string): string | null {
  if (declared !== undefined) return declared;
  const redirects = redirectsOf(app), na = nativeAuthOf(app);
  if (scopesOf(app).some((s) => s.enabled !== false)) return 'api';
  if (na?.enabled === true || redirects.some((r) => r.platform === 'publicClient')) return 'native';
  if (redirects.some((r) => r.platform === 'spa')) return 'spa';
  if (redirects.some((r) => r.platform === 'web')) return 'web';
  if (redirects.length === 0 && arr(app.requiredResourceAccess).length > 0) return 'system';
  return null;
}

function clientTypeOf(app: Json): string | undefined {
  const r = redirectsOf(app);
  if (app.isFallbackPublicClient === true || r.some((x) => x.platform === 'publicClient')) return 'public';
  if (r.some((x) => x.platform === 'spa')) return 'spa';
  if (r.some((x) => x.platform === 'web')) return 'web';
  return undefined;
}

export function mapApp(tenant: EntraTenant, app: Json, ex: AppExtras): HistoryRowDraft | null {
  const client = str(app.appId), name = str(app.displayName);
  if (client === undefined || name === undefined) return null;
  const redirects = redirectsOf(app).sort((a, b) => by(a.uri, b.uri) || by(a.platform, b.platform));
  const uris = uniq(redirects.map((r) => r.uri)).map((uri) => ({ uri, host_kind: hostKind(uri) }));
  const na = nativeAuthOf(app), scopes = scopesOf(app);
  const required = arr(app.requiredResourceAccess).filter(isObj).map((r) => ({ resource_app_id: str(r.resourceAppId), permissions: arr(r.resourceAccess).length })).filter((r) => r.resource_app_id !== undefined).sort((a, b) => by(String(a.resource_app_id), String(b.resource_app_id)));
  const owners = uniq((ex.owners ?? []).map((o) => ex.person({ id: o.id, name: o.name }))).filter((p) => p !== '');
  const sp = ex.sp;
  return clean({
    v: 1, kind: 'app_registration', id: appId(client), src: src(tenant.tenant, str(app.id) ?? client),
    client_id: client, display_name: name, role: deriveRole(app, tenant.roles?.[client]) ?? undefined, client_type: clientTypeOf(app), sign_in_audience: str(app.signInAudience),
    redirect_uris: uris, native_auth: na, permissions: ex.permissions === undefined ? undefined : uniq(ex.permissions),
    service_principal_enabled: sp === undefined ? undefined : bool(sp.accountEnabled), assignment_required: sp === undefined ? undefined : bool(sp.appRoleAssignmentRequired),
    created: time(app.createdDateTime),
    x: clean({
      'entra.redirects': redirects.map((r) => ({ uri: r.uri, platform: r.platform, env: hostEnv(r.uri) })),
      'entra.api_scopes': scopes.length > 0 ? scopes : undefined,
      'entra.identifier_uris': strs(app.identifierUris).length > 0 ? uniq(strs(app.identifierUris)) : undefined,
      'entra.requested_resources': required.length > 0 ? required : undefined,
      'entra.owners': ex.owners === undefined ? undefined : owners,
      'entra.object_id': str(app.id),
    }),
  }) as unknown as HistoryRowDraft;
}

// ---------------------------------------------------------------- user flow
/** `#microsoft.graph.externalUsersSelfServiceSignUpEventsFlow` -> `externalUsersSelfServiceSignUpEventsFlow`. */
const flowType = (flow: Json): string => (str(flow['@odata.type']) ?? 'unknown').replace(/^#?(?:microsoft\.graph\.)?/, '') || 'unknown';

/** The app client ids a flow lists, and whether it lists every app instead. null when the answer has no application condition at all. */
export function flowApps(flow: Json): { ids: string[]; all: boolean } | null {
  const c = isObj(flow.conditions) ? flow.conditions : null, a = c !== null && isObj(c.applications) ? c.applications : null;
  if (a === null || (!('includeApplications' in a) && !('includeAllApplications' in a))) return null;
  return { ids: uniq(arr(a.includeApplications).filter(isObj).map((x) => str(x.appId)).filter((x): x is string => x !== undefined)), all: a.includeAllApplications === true };
}

export function mapFlow(tenant: EntraTenant, flow: Json, knownClients: ReadonlySet<string>): { row: HistoryRowDraft; unmatched: number } | null {
  const id = str(flow.id), name = str(flow.displayName);
  if (id === undefined || name === undefined) return null;
  const fa = flowApps(flow) ?? { ids: [], all: false };
  const known = fa.ids.filter((c) => knownClients.has(c));
  const idps = arr(isObj(flow.onAuthenticationMethodLoadStart) ? (flow.onAuthenticationMethodLoadStart as Json).identityProviders : undefined).filter(isObj).map((p) => str(p.id) ?? str(p.identityProviderType) ?? str(p.displayName)).filter((x): x is string => x !== undefined);
  const attrs = arr(isObj(flow.onAttributeCollection) ? (flow.onAttributeCollection as Json).attributes : undefined).filter(isObj).map((a) => str(a.id)).filter((x): x is string => x !== undefined);
  return {
    unmatched: fa.ids.length - known.length,
    row: clean({
      v: 1, kind: 'user_flow', id: flowId(id), src: src(tenant.tenant, id), name, type: flowType(flow), app_registrations: known.map(appId),
      x: clean({
        'entra.include_all_applications': fa.all ? true : undefined,
        'entra.identity_providers': idps.length > 0 ? uniq(idps) : undefined,
        'entra.attributes': attrs.length > 0 ? uniq(attrs) : undefined,
        'entra.priority': typeof flow.priority === 'number' ? flow.priority : undefined,
      }),
    }) as unknown as HistoryRowDraft,
  };
}

// ---------------------------------------------------------------- conditional access
const countText = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;
function side(o: Json | null, include: string, exclude: string, what: string): string {
  const inc = o === null ? [] : strs(o[include]), exc = o === null ? [] : strs(o[exclude]);
  const named = (l: string[]): string => (l.length > 0 && l.every((x) => /^(All|None|GuestsOrExternalUsers|Office365|MicrosoftAdminPortals)$/.test(x)) ? l.join(', ') : countText(l.length, what));
  return `${inc.length === 0 ? 'none' : named(inc)}${exc.length > 0 ? ` except ${named(exc)}` : ''}`;
}

export function mapPolicy(tenant: EntraTenant, p: Json): HistoryRowDraft | null {
  const id = str(p.id), name = str(p.displayName), state = str(p.state);
  if (id === undefined || name === undefined || state === undefined) return null;
  const c = isObj(p.conditions) ? p.conditions : {}, users = isObj(c.users) ? c.users : null, apps = isObj(c.applications) ? c.applications : null;
  const groups = users === null ? [] : strs(users.includeGroups), roles = users === null ? [] : strs(users.includeRoles);
  const parts = [`users: ${side(users, 'includeUsers', 'excludeUsers', 'user')}`];
  if (groups.length > 0) parts.push(`groups: ${countText(groups.length, 'group')}${strs(users?.excludeGroups).length > 0 ? ` except ${countText(strs(users?.excludeGroups).length, 'group')}` : ''}`);
  if (roles.length > 0) parts.push(`roles: ${countText(roles.length, 'role')}`);
  parts.push(`apps: ${side(apps, 'includeApplications', 'excludeApplications', 'app')}`);
  const g = isObj(p.grantControls) ? p.grantControls : null;
  const strength = g !== null && isObj(g.authenticationStrength) ? str(g.authenticationStrength.displayName) : undefined;
  return clean({
    v: 1, kind: 'access_policy', id: policyId(id), src: src(tenant.tenant, id), name, state, target: parts.join('; '),
    x: clean({
      'entra.conditions': clean({
        client_app_types: strs(c.clientAppTypes).length > 0 ? uniq(strs(c.clientAppTypes)) : undefined,
        applications: apps === null ? undefined : { include: uniq(strs(apps.includeApplications)), exclude: uniq(strs(apps.excludeApplications)) },
        users: users === null ? undefined : { include: uniq(strs(users.includeUsers).filter((x) => !/^[0-9a-f]{8}-/i.test(x))), include_users: strs(users.includeUsers).filter((x) => /^[0-9a-f]{8}-/i.test(x)).length, exclude_users: strs(users.excludeUsers).length, include_groups: groups.length, exclude_groups: strs(users.excludeGroups).length, include_roles: roles.length, exclude_roles: strs(users.excludeRoles).length },
      }),
      'entra.grant_controls': g === null ? undefined : clean({ operator: str(g.operator), built_in: strs(g.builtInControls).length > 0 ? uniq(strs(g.builtInControls)) : undefined, authentication_strength: strength }),
      'entra.created': time(p.createdDateTime), 'entra.modified': time(p.modifiedDateTime),
    }),
  }) as unknown as HistoryRowDraft;
}

// ---------------------------------------------------------------- edges
export interface Evidence { kind: string; ref: string; weight: number }
export function edge(tenant: string, type: 'in' | 'attached_to' | 'uses', from: string, to: string, confidence: 'declared' | 'deterministic' | 'inferred', evidence: Evidence[]): HistoryRowDraft {
  return { v: 1, kind: 'edge', id: `${type}|${from}|${to}`, src: { system: SYSTEM, tenant }, type, from, to, evidence, confidence, confidence_history: [] } as HistoryRowDraft;
}
