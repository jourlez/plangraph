// The Entra source: reads one Microsoft Entra tenant (a directory) through an injected, read-only Graph client and hands row drafts to a sink.
// Unit = one tenant. Rows: directory, app_registration, user_flow, access_policy, and the edges `in` (app, flow and policy in the directory),
// `attached_to` (app attached to a user flow) and `uses` (repo uses app, only when a redirect host or name maps to a repo).
// Read-only by construction: the client is lib/fetch/az.ts `azRunner` (GET only; applications and service principals only with a $select that leaves
// credentials out). Never read: client secrets, certificates, key credentials, tokens. An endpoint that is denied becomes an `access` open item,
// never a crash; a unit that was not read completely never marks anything gone.
import type { AzClient } from '../../fetch/az.ts';
import { AzError, azPages } from '../../fetch/az.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { displayHost, hostKind } from './classify.ts';
import type { EntraTenant, Json } from './map.ts';
import { SYSTEM, dirId, edge, flowApps, mapApp, mapDirectory, mapFlow, mapPolicy, str } from './map.ts';

export type { EntraTenant } from './map.ts';

/** What the caller knows about repositories, so an app can be tied to one. Both are optional; nothing is guessed beyond them. */
interface RepoHints {
  /** host name (lower-case, as in a redirect URI) -> repo id: a deterministic link, `uses`, from the repo to every app that redirects to it */
  hosts?: Readonly<Record<string, string>>;
  /** repo ids; an app whose display name equals exactly one repo's name (case, spaces, dashes and dots ignored) gets an inferred `uses` link */
  repos?: readonly string[];
}

export interface EntraDeps {
  /** the tenants to read; plan() lists them, load() reads one */
  tenants: readonly EntraTenant[];
  /** the read-only Graph client of one tenant (azRunner bound to an `entra:TENANT` proof). Only `get` is used. */
  client: (tenant: string) => Pick<AzClient, 'get'>;
  repoHints?: RepoHints;
}

const GRAPH = 'https://graph.microsoft.com';
// No credential field is selected: a $select that names one is refused by the client.
const APP_SELECT = 'id,appId,displayName,signInAudience,createdDateTime,identifierUris,tags,spa,web,publicClient,isFallbackPublicClient,nativeAuthenticationApisEnabled,api,requiredResourceAccess';
const SP_SELECT = 'id,appId,displayName,accountEnabled,servicePrincipalType,appRoleAssignmentRequired';

const E = {
  organization: { url: `${GRAPH}/v1.0/organization`, needs: 'Microsoft Graph Organization.Read.All (Global Reader or Directory Readers) for the signed-in account in this tenant' },
  domains: { url: `${GRAPH}/v1.0/domains`, needs: 'Microsoft Graph Domain.Read.All (Directory Readers)' },
  applications: { url: `${GRAPH}/beta/applications?$select=${APP_SELECT}&$top=999`, needs: 'Microsoft Graph Application.Read.All (Application Administrator, Cloud Application Administrator or Global Reader)' },
  owners: { url: `${GRAPH}/v1.0/applications?$select=id&$expand=owners($select=id,displayName)&$top=100`, needs: 'Microsoft Graph Application.Read.All with directory read of the owners (Directory Readers)' },
  servicePrincipals: { url: `${GRAPH}/v1.0/servicePrincipals?$select=${SP_SELECT}&$top=999`, needs: 'Microsoft Graph Application.Read.All (Directory Readers)' },
  grants: { url: `${GRAPH}/v1.0/oauth2PermissionGrants?$top=999`, needs: 'Microsoft Graph DelegatedPermissionGrant.Read.All (Global Reader)' },
  flows: { url: `${GRAPH}/v1.0/identity/authenticationEventsFlows`, needs: 'Microsoft Graph EventListener.Read.All (External ID Administrator or Global Reader)' },
  policies: { url: `${GRAPH}/v1.0/identity/conditionalAccess/policies`, needs: 'Microsoft Graph Policy.Read.All (Conditional Access Administrator, Security Reader or Global Reader)' },
} as const;
type Endpoint = keyof typeof E;
const ACCESS_CODES = new Set(['forbidden', 'bad_request', 'not_found', 'auth']);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const by = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const norm = (s: string): string => s.toLowerCase().replace(/[\s._-]+/g, '');
const lastSeg = (repo: string): string => repo.split(/[/#:]/).filter(Boolean).pop() ?? repo;

class Read {
  readonly openItems: OpenItemDraft[] = [];
  readonly errors: string[] = [];
  /** endpoints that did not answer completely */
  readonly partial = new Set<Endpoint>();
  private readonly tenant: string;
  private readonly get: AzClient['get'];
  constructor(tenant: string, get: AzClient['get']) { this.tenant = tenant; this.get = get; }
  private fail(ep: Endpoint, e: unknown): void {
    if (!(e instanceof AzError)) throw e;
    this.partial.add(ep);
    if (ACCESS_CODES.has(e.code)) this.openItems.push({ class: 'access', subject: `${SYSTEM}:${this.tenant}#${ep}`, text: `Entra tenant ${this.tenant}: ${e.status ?? e.code} on ${ep}; nothing was read from it.`, needs: E[ep].needs });
    else this.errors.push(`${ep}: ${e.message}`);
  }
  /** Every item of a list, or null when the list could not be read completely (items read before a failure are discarded: a partial list is never trusted). */
  async list(ep: Endpoint): Promise<Json[] | null> {
    try {
      const out: Json[] = [];
      for await (const page of azPages(this.get, E[ep].url, 'graph')) for (const i of page.items) if (isObj(i)) out.push(i);
      return out;
    } catch (e) { this.fail(ep, e); return null; }
  }
  async one(ep: Endpoint, url: string = E[ep].url): Promise<unknown> {
    try { return (await this.get(url)).json; } catch (e) { this.fail(ep, e); return undefined; }
  }
  /** The $count of applications: a number or undefined. Not recorded as an open item (it only feeds reconciliation). */
  async count(): Promise<number | undefined> {
    try { const j = (await this.get(`${GRAPH}/v1.0/applications/$count`, { consistencyLevel: 'eventual' })).json; /* Graph answers a $count only with ConsistencyLevel: eventual */ return typeof j === 'number' && Number.isInteger(j) && j >= 0 ? j : undefined; } catch (e) { if (!(e instanceof AzError)) throw e; return undefined; }
  }
}

interface EntraSource extends Source { readonly id: 'entra' }

export function entraSource(deps: EntraDeps): EntraSource {
  const tenants = new Map(deps.tenants.map((t) => [t.tenant.toLowerCase(), t]));
  return {
    id: 'entra',
    kinds: ['directory', 'app_registration', 'user_flow', 'access_policy', 'edge'],
    async plan(): Promise<SourceUnit[]> {
      return [...tenants.values()].map((t) => ({ id: t.tenant.toLowerCase(), label: t.label ?? t.tenant })).sort((a, b) => by(a.id, b.id));
    },
    async load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
      const tenant = tenants.get(unit.id.toLowerCase());
      if (tenant === undefined || !GUID.test(tenant.tenant)) throw new RangeError(`entra: unit ${JSON.stringify(unit.id)} is not a configured tenant`);
      return loadTenant(tenant, deps, sink, ctx, unit.id);
    },
  };
}

async function loadTenant(tenant: EntraTenant, deps: EntraDeps, sink: HistorySink, ctx: SourceContext, unitId: string): Promise<SourceRun> {
  const t = tenant.tenant, r = new Read(t, deps.client(t).get), seen = ctx.now().toISOString();
  const org = await r.one('organization');
  const orgRow = isObj(org) && Array.isArray(org.value) ? org.value.find(isObj) : undefined;
  const orgOk = orgRow !== undefined;
  const hasDomains = orgOk && Array.isArray((orgRow as Json).verifiedDomains) && ((orgRow as Json).verifiedDomains as unknown[]).length > 0;
  const domains = orgOk && !hasDomains ? await r.one('domains') : undefined;
  const apps = await r.list('applications');
  const sps = await r.list('servicePrincipals');
  const grants = await r.list('grants');
  const flowList = await r.list('flows');
  const policies = await r.list('policies');
  const ownerRows = apps === null ? null : await r.list('owners');
  const expectedApps = await r.count();

  // flows whose list answer has no application condition are read one by one
  const flows: Json[] = [];
  for (const f of flowList ?? []) {
    const id = str(f.id);
    if (flowApps(f) === null && id !== undefined) {
      const one = await r.one('flows', `${GRAPH}/beta/identity/authenticationEventsFlows/${encodeURIComponent(id)}`);
      flows.push(isObj(one) ? one : f);
    } else flows.push(f);
  }

  const spByApp = new Map<string, Json>(), spToApp = new Map<string, string>(), nameById = new Map<string, string>();
  for (const sp of sps ?? []) { const a = str(sp.appId); if (a !== undefined) { spByApp.set(a, sp); const id = str(sp.id); if (id !== undefined) spToApp.set(id, a); } }
  for (const a of apps ?? []) { const c = str(a.appId), n = str(a.displayName); if (c !== undefined && n !== undefined) nameById.set(c, n); }
  const ownersByObject = new Map<string, Array<{ id?: string; name?: string }>>();
  for (const o of ownerRows ?? []) {
    const oid = str(o.id);
    if (oid !== undefined) ownersByObject.set(oid, (Array.isArray(o.owners) ? o.owners : []).filter(isObj).map((w) => ({ ...(str(w.id) !== undefined ? { id: str(w.id) as string } : {}), ...(str(w.displayName) !== undefined ? { name: str(w.displayName) as string } : {}) })));
  }
  const permsByApp = new Map<string, string[]>();
  if (grants !== null) {
    for (const g of grants) {
      const client = str(g.clientAppId) ?? spToApp.get(str(g.clientId) ?? ''), res = str(g.resourceAppId);
      if (client === undefined) continue;
      const resName = res === undefined ? 'unknown' : nameById.get(res) ?? res;
      const l = permsByApp.get(client) ?? [];
      for (const s of (str(g.scope) ?? '').split(/\s+/).filter(Boolean)) l.push(`${resName}:${s}`);
      permsByApp.set(client, l);
    }
  }

  const rows: Record<string, HistoryRowDraft[]> = { directory: [mapDirectory(tenant, orgRow, domains, flowList !== null && flowList.length > 0)], app_registration: [], user_flow: [], access_policy: [], edge: [] };
  const dir = dirId(t), clientIds = new Set<string>();
  const personFor = (o: { id?: string | undefined; name?: string | undefined }): string => ctx.person({ system: 'directory', ...(o.id !== undefined ? { id: o.id } : {}), ...(o.name !== undefined ? { name: o.name } : {}) });
  const appRows: Array<{ row: HistoryRowDraft; app: Json }> = [];
  for (const a of apps ?? []) {
    const client = str(a.appId);
    const row = mapApp(tenant, a, { sp: client === undefined ? undefined : spByApp.get(client), owners: ownerRows === null ? undefined : ownersByObject.get(str(a.id) ?? '') ?? [], permissions: grants === null || client === undefined ? undefined : permsByApp.get(client) ?? [], person: personFor });
    if (row !== null) { rows.app_registration?.push(row); appRows.push({ row, app: a }); clientIds.add(String(client)); }
  }
  const unmatchedFlowApps: string[] = [];
  for (const f of flows) {
    const m = mapFlow(tenant, f, clientIds);
    if (m === null) continue;
    rows.user_flow?.push(m.row);
    if (m.unmatched > 0 && apps !== null) unmatchedFlowApps.push(`${m.row.name as string} (${m.unmatched})`);
  }
  for (const p of policies ?? []) { const m = mapPolicy(tenant, p); if (m !== null) rows.access_policy?.push(m); }
  if (unmatchedFlowApps.length > 0) r.openItems.push({ class: 'gap', subject: `${SYSTEM}:${t}#flow-apps`, text: `Entra tenant ${t}: user flow(s) name applications that are not in the application list: ${unmatchedFlowApps.sort().join(', ')}.`, needs: 'Check that the applications exist in this tenant; the link to them was left out.' });

  // edges
  const edges = rows.edge as HistoryRowDraft[];
  for (const kind of ['app_registration', 'user_flow', 'access_policy'] as const) for (const row of rows[kind] ?? []) edges.push(edge(t, 'in', row.id, dir, 'declared', [{ kind: 'declared', ref: `listed by the ${kind === 'app_registration' ? 'applications' : kind === 'user_flow' ? 'authentication events flows' : 'conditional access policies'} endpoint of the tenant`, weight: 1 }]));
  for (const f of rows.user_flow ?? []) for (const a of (f.app_registrations as string[])) edges.push(edge(t, 'attached_to', a, f.id, 'declared', [{ kind: 'declared', ref: 'the flow lists the app in its application condition', weight: 1 }]));
  edges.push(...repoEdges(t, appRows, deps.repoHints));

  // write
  const written: PutResult = { added: 0, changed: 0, same: 0 };
  const add = (p: PutResult): void => { written.added += p.added; written.changed += p.changed; written.same += p.same; };
  const complete: Record<string, boolean> = { directory: true, app_registration: apps !== null, user_flow: flowList !== null && !r.partial.has('flows'), access_policy: policies !== null, edge: apps !== null && flowList !== null && policies !== null && !r.partial.has('flows') };
  for (const kind of ['directory', 'app_registration', 'user_flow', 'access_policy', 'edge'] as const) add(await sink.put(kind, (rows[kind] ?? []).sort((a, b) => by(a.id, b.id)), { seen, source: SYSTEM, unit: unitId, complete: complete[kind] as boolean }));

  // gone: only for a kind that was read completely; the members of this tenant are those with an `in` edge to its directory
  const suffix = `|${dir}`, inEdges = (await sink.existingIds('edge', 'in|')).filter((i) => i.endsWith(suffix));
  const members = new Set(inEdges.map((i) => i.slice(3, i.length - suffix.length)));
  const have = new Set<string>(); for (const kind of ['app_registration', 'user_flow', 'access_policy'] as const) for (const row of rows[kind] ?? []) have.add(row.id);
  for (const kind of ['app_registration', 'user_flow', 'access_policy'] as const) {
    if (!complete[kind]) continue;
    const missing = (await sink.existingIds(kind, `${SYSTEM}:`)).filter((i) => members.has(i) && !have.has(i));
    if (missing.length > 0) await sink.markGone(kind, missing, seen);
  }
  if (complete.edge) {
    const current = new Set(edges.map((e) => e.id)), stale = new Set<string>();
    for (const i of inEdges) if (!current.has(i)) stale.add(i);
    for (const i of await sink.existingIds('edge', 'attached_to|')) { const [, from, to] = i.split('|'); if (!current.has(i) && ((from !== undefined && members.has(from)) || (to !== undefined && members.has(to)))) stale.add(i); }
    if (deps.repoHints !== undefined) for (const i of await sink.existingIds('edge', 'uses|')) { const to = i.split('|')[2]; if (!current.has(i) && to !== undefined && members.has(to)) stale.add(i); }
    if (stale.size > 0) await sink.markGone('edge', [...stale].sort(), seen);
  }

  const counts = (rows.app_registration?.length ?? 0) + (rows.user_flow?.length ?? 0) + (rows.access_policy?.length ?? 0) + 1;
  const expected = expectedApps === undefined || apps === null || flowList === null || policies === null ? undefined : 1 + expectedApps + (rows.user_flow?.length ?? 0) + (rows.access_policy?.length ?? 0);
  return { source: SYSTEM, unit: unitId, fetched: counts, written, ...(expected !== undefined ? { expected } : {}), excluded: [], openItems: r.openItems.sort((a, b) => by(a.subject, b.subject)), errors: r.errors };
}

/** `uses` links from repos to apps: a redirect host in the caller's host map is deterministic; an exact name match to one repo is inferred. */
function repoEdges(tenant: string, apps: ReadonlyArray<{ row: HistoryRowDraft; app: Json }>, hints: RepoHints | undefined): HistoryRowDraft[] {
  if (hints === undefined) return [];
  const out = new Map<string, HistoryRowDraft>();
  const hosts = new Map(Object.entries(hints.hosts ?? {}).map(([h, repo]) => [h.toLowerCase(), repo]));
  const byName = new Map<string, string[]>();
  for (const repo of hints.repos ?? []) { const k = norm(lastSeg(repo)); if (k !== '') byName.set(k, [...(byName.get(k) ?? []), repo]); }
  for (const { row, app } of apps) {
    const redirects = ((row.x as Json | undefined)?.['entra.redirects'] as Array<{ uri: string }> | undefined) ?? [];
    for (const { uri } of redirects) {
      const host = displayHost(uri).replace(/:\d+$/, '').toLowerCase(), repo = hosts.get(host);
      if (repo !== undefined && hostKind(uri) !== 'other') out.set(`${repo}|${row.id}`, edge(tenant, 'uses', repo, row.id, 'deterministic', [{ kind: 'declared', ref: `redirect host ${host} is the host of ${repo} (host map given by the caller)`, weight: 1 }]));
    }
    const name = str(app.displayName), candidates = name === undefined ? [] : byName.get(norm(name)) ?? [];
    const only = candidates.length === 1 ? candidates[0] : undefined;
    if (only !== undefined && !out.has(`${only}|${row.id}`)) out.set(`${only}|${row.id}`, edge(tenant, 'uses', only, row.id, 'inferred', [{ kind: 'name_match', ref: `app name "${name as string}" equals repo name "${lastSeg(only)}"`, weight: 0.5 }]));
  }
  return [...out.values()];
}
