// The Entra source against the RECORDED Graph answers (test/fixtures/history/recorded/entra): the real shapes, including the denied endpoints.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeAzClient } from '../lib/fetch/az.ts';
import type { AzTokenSource } from '../lib/fetch/az.ts';
import { entraSource } from '../lib/sources/entra/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { ctx, endpointOf } from './sources-entra-world.ts';

const DIR = path.join(import.meta.dirname, 'fixtures', 'history', 'recorded', 'entra');
const rec = (n: string): unknown => JSON.parse(fs.readFileSync(path.join(DIR, `${n}.json`), 'utf8'));
const TENANT = '00000000-0000-4000-8000-000000000001';
const tokens: AzTokenSource = { get: async () => 'FAKE-token-0123456789abcdef.aaa.bbb', forget() {} };

function deps(routes: Record<string, [number, unknown]>, seen: string[] = []) {
  const fetchImpl = async (u: string): Promise<Response> => {
    seen.push(u);
    const ep = endpointOf(new URL(u)), [status, body] = routes[ep] ?? [404, { error: { code: 'NotFound', message: 'none' } }];
    return new Response(JSON.stringify(body), { status });
  };
  return { tenants: [{ tenant: TENANT, label: 'Recorded', env: 'nonprod' }], client: () => makeAzClient({ tokens, tenant: TENANT, fetchImpl, sleep: async () => {}, random: () => 0.5 }) };
}

test('recorded shapes: organization, beta applications, flows, conditional access, service principals map to valid drafts', async () => {
  const sink = memorySink(), src = entraSource(deps({
    organization: [200, rec('organization')], applications: [200, rec('applications_detail_beta')], servicePrincipals: [200, rec('servicePrincipals')],
    flows: [200, rec('authenticationEventsFlows')], policies: [200, rec('conditionalAccess_policies')], count: [200, 2], grants: [200, { value: [] }], owners: [200, { value: [] }],
  }));
  const [unit] = await src.plan(ctx);
  const run = await src.load(unit as { id: string; label: string }, sink, ctx);
  assert.deepEqual(run.errors, []);
  // the sanitizer renumbers ids per file, so the flow names one app that the application file does not have: reported as a gap, the link left out
  assert.deepEqual(run.openItems.map((o) => o.class), ['gap']);
  for (const k of ['directory', 'app_registration', 'user_flow', 'access_policy', 'edge']) for (const r of sink.rows(k)) assert.equal(validateRow(k, r, { draft: true }), null, `${k} ${r.id}`);
  const d = sink.rows('directory')[0] as Record<string, any>;
  assert.equal(d.directory_kind, 'customer');
  assert.equal(d.readable, true);
  assert.equal(sink.rows('app_registration').length, 2);
  const app = sink.rows('app_registration')[0] as Record<string, any>;
  assert.equal(app.sign_in_audience, 'AzureADMyOrg');
  assert.deepEqual(app.redirect_uris.map((u: any) => u.host_kind), ['custom-domain', 'custom-domain']); // the recorded uris are synthetic https://acme.example/redirecturis/n
  assert.equal(sink.rows('user_flow').length, 2);
  assert.equal(run.expected, run.fetched);
});

test('recorded errors: B2C user flows 400 and 403 bodies are denied answers, not crashes (an access item per endpoint)', async () => {
  const sink = memorySink(), src = entraSource(deps({
    organization: [200, rec('organization')], applications: [403, rec('beta_b2cUserFlows_403')], servicePrincipals: [200, rec('servicePrincipals')],
    flows: [400, rec('v1_b2cUserFlows_400')], policies: [200, { value: [] }], count: [403, rec('beta_b2cUserFlows_403')], grants: [403, rec('beta_b2cUserFlows_403')],
  }));
  const [unit] = await src.plan(ctx);
  const run = await src.load(unit as { id: string; label: string }, sink, ctx);
  assert.deepEqual(run.openItems.map((o) => o.subject.split('#')[1]).sort(), ['applications', 'flows', 'grants']);
  assert.ok(run.openItems.every((o) => o.class === 'access'));
  assert.deepEqual(run.errors, []);
  assert.equal(sink.rows('app_registration').length, 0);
  assert.equal(sink.rows('directory').length, 1);
  assert.ok(!JSON.stringify(run).includes('correlationId'));
});
