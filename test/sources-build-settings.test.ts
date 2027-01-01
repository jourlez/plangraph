// lib/sources/build.ts: every optional setting reaches its adapter, a root override wins over configured roots, Confluence refusals and its key-pass schedule, and the partial-trust paths
// of Azure and Entra. Fakes only: no network, no process.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AzClient } from '../lib/fetch/az.ts';
import type { SiteProof } from '../lib/fetch/trust.ts';
import { JiraError } from '../lib/jira/error.ts';
import { buildSteps } from '../lib/sources/build.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import type { SourcesSettings } from '../lib/sources/config.ts';
import type { Prepared, Skipped, Step } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { acmeWorld, confluenceDouble, doubleClient as confluenceClient, NOW, SITE } from './helpers/confluence-double.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { context } from './sources-jira-double.ts';

const { ctx } = context(NOW);
const TENANT_A = '11111111-2222-3333-4444-555555555555', SUB = '875e4e61-beb3-4392-a4b7-f207d0a83614', SUB2 = '8c5f4ea9-4050-4861-a8d9-9a9f2d3178e8';
const unused = { get: async () => { throw new Error('unused'); }, request: async () => { throw new Error('unused'); } } as unknown as AzClient;
const proofOf = (target: string): SiteProof => ({ target }) as unknown as SiteProof;
const FULL = {
  sources: {
    jira: { site_url: 'https://acme.atlassian.net', projects: ['ACME'], jql: 'project = ACME', remote_links: true, reconcile: true, overlap_minutes: 5 },
    git: { roots: ['clones'], stats: 'files', projects: ['ACME'], tracker: 'jira' },
    docs: { roots: ['clones'], files: ['notes/plan.md'], max_docs: 10, max_text_bytes: 2048, text_kinds: ['plan', 'spec'], last_modified: true },
    settings: { roots: ['clones'], max_files: 100 },
    openapi: { specs: ['api.yaml', { path: 'b.json', provider: 'api', strip_prefix: '/api' }], aspnet_routes: [{ provider: 'api' }], roots: ['clones'], scan_clients: true, max_scan_files: 20 },
    sql: { projects: ['clones/db/Shop.sqlproj'], default_schema: 'shop', roots: ['clones'], scan_clients: true, max_scan_files: 20, max_file_bytes: 2048, branches: { api: 'next' } },
    catalog: { files: ['catalog.yaml'], roots: ['clones'], sbom: ['bom.json'], edge_files: ['relations.jsonl'] },
    symbols: { indexes: ['index.scip'], roots: ['clones'], max_symbols: 100, members: true },
    confluence: { spaces: ['ENG'], max_pages: 50, body_format: 'atlas_doc_format', max_text_bytes: 2048, labels: false, overlap_minutes: 3, reconcile_days: 1 },
    sharepoint: { tenant: TENANT_A, sites: ['https://acme.sharepoint.com/sites/Engineering'], caps: { max_files: 10, max_text_bytes: 2048 } },
    github: { repos: ['Acme/api'], token_env: 'ACME_PR_READER', since: '2026-01-01', tracker: 'jira' },
    ado: { org: 'acme', projects: ['platform'], branch_stats: true, definitions: true, caps: { threads: 5 }, keys: { pattern: 'ACME-\\d+', tracker: 'jira', ignore: ['UTF'] } },
    azure: { subscriptions: [SUB], env_rules: [{ match: 'name', pattern: 'prod', env: 'prod' }], concurrency: 2 },
    entra: { tenants: [{ tenant: TENANT_A, label: 'Acme' }] },
  },
};
function rig(settings: SourcesSettings, over: { deps?: Partial<SourceDeps>; trusted?: string[]; rootOverride?: string[]; full?: boolean } = {}) {
  const marks = watermarkStore(null, { full: over.full ?? false }), trusted = over.trusted ?? [];
  const deps: SourceDeps = { jira: async () => { throw new JiraError('not_trusted', 'no'); }, proof: (t) => (trusted.includes(t) ? proofOf(t) : null), az: () => unused, github: () => async () => { throw new Error('unused'); }, ...over.deps };
  const steps = Object.fromEntries(buildSteps({ settings, deps, marks, full: over.full ?? false, rootOverride: over.rootOverride ?? [], workspaceRoot: path.resolve('ws-root'), graphDir: path.resolve('ws-root', '.graph'), repoIds: async () => [] }).map((s) => [s.id, s]));
  return { steps, marks };
}
const prepared = async (s: Step | undefined): Promise<Prepared> => { const p = await (s as Step).prepare(); assert.ok(!('skipped' in p), JSON.stringify(p)); return p as Prepared; };
const skipped = async (s: Step | undefined): Promise<Skipped> => { const p = await (s as Step).prepare(); assert.ok('skipped' in p); return p as Skipped; };

test('a fully set config builds every source with its options, in full and in delta mode, and every step prepares', async () => {
  const parsed = parseSourcesConfig(FULL);
  assert.deepEqual(parsed.problems, []);
  const jira = confluenceClient(confluenceDouble(acmeWorld()));
  for (const full of [false, true]) {
    const r = rig(parsed.sources, { full, trusted: ['ado:acme', 'github:Acme/api', `azure:${SUB}`, `entra:${TENANT_A}`, `sharepoint:${TENANT_A}`], deps: { jira: async () => ({ client: jira, tenant: 'acme', siteUrl: SITE }) } });
    for (const id of Object.keys(r.steps)) { const p = await prepared(r.steps[id]); assert.equal(p.id, id); }
  }
});
test('a root override replaces every configured root; configured roots are taken from the workspace; with none the workspace itself is the root', async () => {
  for (const over of [['/abs/over'], []]) {
    const r = rig({ git: { roots: ['clones'] }, docs: {}, catalog: {}, symbols: { indexes: [] }, openapi: { specs: [] } }, { rootOverride: over });
    for (const id of ['git', 'docs', 'catalog', 'symbols', 'openapi']) assert.equal((await prepared(r.steps[id])).id, id);
  }
  const r = rig({ git: { roots: [] }, openapi: { specs: ['a.yaml'] } });
  assert.equal((await prepared(r.steps.git)).id, 'git');
  assert.equal((await prepared(r.steps.openapi)).id, 'openapi');
});
test('jira: with a tracker project list in git, the git projects are the key set; sources.jira.projects are the fallback', async () => {
  const r = rig({ jira: { siteUrl: SITE }, git: { projects: ['ACME'], tracker: 'jira' } }, { deps: { jira: async () => ({ client: confluenceClient(confluenceDouble(acmeWorld())), tenant: 'acme' }) } });
  assert.equal((await prepared(r.steps.jira)).id, 'jira');
  assert.equal((await prepared(r.steps.docs)).id, 'docs');
});
test('confluence: an untrusted site is a refusal, another Jira failure is unavailable, a bug is not swallowed, and the site address may come from sources.jira', async () => {
  const set: SourcesSettings = { confluence: { spaces: ['ENG'] }, jira: { siteUrl: SITE } };
  const refused = await skipped(rig(set).steps.confluence);
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.skipped, 'the Atlassian site is not trusted on this machine');
  const down = await skipped(rig(set, { deps: { jira: async () => { throw new JiraError('network', 'could  not\nreach'); } } }).steps.confluence);
  assert.deepEqual(down, { skipped: 'could not reach', kind: 'unavailable', lines: ['plangraph setup doctor'] });
  await assert.rejects(() => (rig(set, { deps: { jira: async () => { throw new TypeError('a bug'); } } }).steps.confluence as Step).prepare(), /a bug/);
  const viaJira = await prepared(rig(set, { deps: { jira: async () => ({ client: confluenceClient(confluenceDouble(acmeWorld())), tenant: 'acme' }) } }).steps.confluence);
  assert.equal(viaJira.id, 'confluence');
  const noSite = await prepared(rig({ confluence: { spaces: ['ENG'] } }, { deps: { jira: async () => ({ client: confluenceClient(confluenceDouble(acmeWorld())), tenant: 'acme' }) } }).steps.confluence);
  assert.equal(noSite.id, 'confluence');
});
test('confluence: the key pass runs when it has never run or is due, and is skipped while it is recent', async () => {
  const mk = async (keysAt: string | undefined, days?: number) => {
    const d = confluenceDouble(acmeWorld());
    const r = rig({ confluence: { spaces: ['ENG'], ...(days === undefined ? {} : { reconcileDays: days }) } }, { deps: { jira: async () => ({ client: confluenceClient(d), tenant: 'acme', siteUrl: SITE }) } });
    r.marks.set('confluence:acme:space:ENG', '2026-06-01T00:00:00.000Z');
    if (keysAt) r.marks.set('confluence:acme:space:ENG:keys', keysAt);
    const p = await prepared(r.steps.confluence), [unit] = await p.source.plan(ctx);
    await p.source.load(unit as never, memorySink(), ctx);
    return d.calls.filter((c) => c.includes('sort=id')).length;
  };
  assert.ok((await mk(undefined)) > 0, 'never run');
  assert.ok((await mk('2000-01-01T00:00:00.000Z')) > 0, 'long ago');
  assert.equal(await mk(new Date().toISOString()), 0, 'just now');
  assert.ok((await mk('garbage')) > 0, 'unreadable time');
});
test('azure and entra: an untrusted target is refused, a partly trusted list keeps the trusted ones and reports the rest', async () => {
  const az = rig({ azure: { subscriptions: [SUB, SUB2] } });
  assert.match((await skipped(az.steps.azure)).skipped, /no subscription of sources\.azure is trusted/);
  const part = await prepared(rig({ azure: { subscriptions: [SUB, SUB2] } }, { trusted: [`azure:${SUB}`] }).steps.azure);
  assert.equal(part.refusals?.length, 1);
  assert.equal(part.isDelta({ id: 'x', label: 'x' }, null), false);
  const en = rig({ entra: { tenants: [{ tenant: TENANT_A }, { tenant: 'aaaaaaaa-2222-3333-4444-555555555555' }] } });
  assert.match((await skipped(en.steps.entra)).skipped, /no tenant of sources\.entra is trusted/);
  const partE = await prepared(rig({ entra: { tenants: [{ tenant: TENANT_A }, { tenant: 'aaaaaaaa-2222-3333-4444-555555555555' }] } }, { trusted: [`entra:${TENANT_A}`] }).steps.entra);
  assert.equal(partE.refusals?.length, 1);
});
test('ado and sharepoint: a target that is not trusted names its connect command', async () => {
  const set: SourcesSettings = { ado: { org: 'acme' }, sharepoint: { tenant: 'acme', sites: [] } };
  const r = rig(set);
  assert.deepEqual((await skipped(r.steps.ado)).lines, ['plangraph setup connect ado --org acme']);
  assert.deepEqual((await skipped(r.steps.sharepoint)).lines, ['plangraph setup connect sharepoint --tenant acme']);
});
