// Test world for the Entra source: the acme directories (test/fixtures/acme/entra) served as Microsoft Graph answers through the REAL read-only
// client (lib/fetch/az.ts makeAzClient) with a fake fetch, so every request the adapter makes passes the host, path and credential-field rules.
import fs from 'node:fs';
import path from 'node:path';
import { makeAzClient } from '../lib/fetch/az.ts';
import type { AzTokenSource } from '../lib/fetch/az.ts';
import type { EntraDeps, EntraTenant } from '../lib/sources/entra/index.ts';
import type { SourceContext } from '../lib/sources/port.ts';

type Json = Record<string, any>;
const FIX = path.join(import.meta.dirname, 'fixtures', 'acme', 'entra');
export const NOW = new Date('2026-12-15T12:00:00.000Z');
export const KEYS = ['retail', 'wholesale', 'help', 'retail-test', 'sandbox'] as const;
const PROD = new Set(['retail', 'wholesale', 'help']);

export interface World {
  tenants: EntraTenant[];
  bundles: Map<string, Json>;
  deps: EntraDeps;
  requests: string[];
  /** endpoint name -> HTTP status to answer instead of the data, per tenant id or for all (`*`) */
  deny: Map<string, number>;
  /** page size for list endpoints; 0 = one page */
  pageSize: number;
  /** when true the flow LIST answers without the application condition (the adapter must read each flow alone) */
  stripFlowConditions: boolean;
  tenantId(key: string): string;
}

const tokens: AzTokenSource = { get: async () => 'FAKE-token-0123456789abcdef.aaa.bbb', forget() {} };
export const ctx: SourceContext = { now: () => NOW, person: (o) => `person:${String(o.name ?? o.id ?? 'x').toLowerCase().replace(/[^a-z0-9]+/g, '-')}` };

export function loadBundle(key: string): Json { return JSON.parse(fs.readFileSync(path.join(FIX, `${key}.json`), 'utf8')); }

/** The endpoint a Graph URL is (the names the adapter's open items use). */
export function endpointOf(url: URL): string {
  const p = url.pathname.toLowerCase();
  if (p.endsWith('/organization')) return 'organization';
  if (p.endsWith('/domains')) return 'domains';
  if (p.endsWith('/applications/$count')) return 'count';
  if (p.endsWith('/applications')) return url.searchParams.get('$expand') ? 'owners' : 'applications';
  if (p.endsWith('/serviceprincipals')) return 'servicePrincipals';
  if (p.endsWith('/oauth2permissiongrants')) return 'grants';
  if (p.includes('/authenticationeventsflows')) return 'flows';
  if (p.endsWith('/conditionalaccess/policies')) return 'policies';
  return 'unknown';
}

export function acmeWorld(opts: { owners?: boolean } = {}): World {
  const bundles = new Map<string, Json>(), requests: string[] = [], deny = new Map<string, number>();
  const tenants: EntraTenant[] = [];
  const byKey = new Map<string, string>();
  for (const key of KEYS) {
    const b = loadBundle(key);
    bundles.set(b.directory.id, b);
    byKey.set(key, b.directory.id);
    tenants.push({ tenant: b.directory.id, label: b.directory.displayName, ...(b.directory._brand ? { brand: b.directory._brand } : {}), env: PROD.has(key) ? 'prod' : 'nonprod' });
  }
  const world = { tenants, bundles, requests, deny, pageSize: 0, stripFlowConditions: false, tenantId: (k: string) => byKey.get(k) as string } as World;

  const page = (url: URL, items: unknown[]): unknown => {
    if (world.pageSize <= 0) return { value: items };
    const at = Number(url.searchParams.get('$skiptoken') ?? 0), slice = items.slice(at, at + world.pageSize);
    const next = new URL(url); next.searchParams.set('$skiptoken', String(at + world.pageSize));
    return at + world.pageSize < items.length ? { value: slice, '@odata.nextLink': next.href } : { value: slice };
  };
  const answer = (tenant: string, url: URL): { status: number; body: unknown } => {
    const b = bundles.get(tenant) as Json, ep = endpointOf(url);
    const status = deny.get(`${tenant}:${ep}`) ?? deny.get(`*:${ep}`);
    if (status !== undefined) return { status, body: { error: { code: 'Authorization_RequestDenied', message: 'denied for the test' } } };
    switch (ep) {
      case 'organization': return { status: 200, body: { value: [{ id: tenant, displayName: b.directory.displayName, tenantType: 'CIAM', createdDateTime: '2026-05-20T02:13:25Z', verifiedDomains: b.directory.verifiedDomains.map((d: Json) => ({ ...d, isInitial: d.isDefault, type: 'Managed' })) }] } };
      case 'applications': return { status: 200, body: page(url, b.applications) };
      case 'owners': return { status: 200, body: page(url, b.applications.map((a: Json, i: number) => ({ id: a.id, owners: opts.owners && i === 0 ? [{ id: `00000000-0000-4000-8000-00000000000${i + 1}`, displayName: 'Ana Torres' }] : [] }))) };
      case 'count': return { status: 200, body: b.applications.length };
      case 'servicePrincipals': return { status: 200, body: page(url, b.servicePrincipals) };
      case 'grants': return { status: 200, body: page(url, b.oauth2PermissionGrants ?? []) };
      case 'flows': {
        const id = url.pathname.split('/').pop() as string, one = b.userFlows.find((f: Json) => f.id === id);
        if (one) return { status: 200, body: one };
        return { status: 200, body: page(url, world.stripFlowConditions ? b.userFlows.map(({ conditions, ...rest }: Json) => rest) : b.userFlows) };
      }
      case 'policies': return { status: 200, body: page(url, b.conditionalAccessPolicies) };
      default: return { status: 404, body: { error: { code: 'NotFound', message: 'no such endpoint in the test world' } } };
    }
  };
  const deps: EntraDeps = {
    tenants,
    client: (tenant) => {
      const fetchImpl = async (u: string): Promise<Response> => { requests.push(u); const url = new URL(u), r = answer(tenant, url); return new Response(JSON.stringify(r.body), { status: r.status }); };
      return makeAzClient({ tokens, tenant, fetchImpl, sleep: async () => {}, random: () => 0.5 });
    },
  };
  world.deps = deps;
  return world;
}
