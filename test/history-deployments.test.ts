// The deployment history of an app (lib/history/query-deploy.ts) and the lines `trace` prints for it: the rule that says whether a pipeline run explains a
// record, on plain facts and at each edge of its time windows, then end to end on the acme graph, where the Azure and the Azure DevOps fixtures are
// loaded through the real sources, the real sink and the real index (test/helpers/history-acme-graph.ts).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import type { HistoryRowDraft } from '../lib/sources/port.ts';
import { readHistory, writeHistoryRows } from '../lib/history/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import { KINDS } from '../lib/history/kinds.ts';
import { DEPLOY_MATCH, deployOrigin, deployments } from '../lib/history/query-deploy.ts';
import type { RunFact } from '../lib/history/query-deploy.ts';
import { find } from '../lib/history/query-find.ts';
import { acmeIndexFile, loadAcmeGraph } from './helpers/history-acme-graph.ts';
import type { AcmeGraph } from './helpers/history-acme-graph.ts';
import { SAMPLES } from './helpers/history-gen.ts';

const PROD = '875e4e61-beb3-4392-a4b7-f207d0a83614', API = `azure:${PROD}/prod-acme-api`, JOBS = `azure:${PROD}/prod-acme-jobs`, ETL = `azure:${PROD}/prod-acme-etl`;
const run = (over: Partial<RunFact> = {}): RunFact => ({ id: 'azure-devops:acme/p/run/10', pipeline: 'azure-devops:acme/p/pipeline/1', org: 'acme', build: '10', number: '10.1', result: 'succeeded', started: '2026-06-01T10:00:00.000Z', finished: '2026-06-01T10:10:00.000Z', commit: 'a'.repeat(40), requested_for: 'person:ana', ...over });
const NONE = { byBuild: [], byCommit: [], ofApp: [] };
const at = (base: string, ms: number): string => new Date(Date.parse(base) + ms).toISOString();
const MIN = 60_000, HOUR = 3_600_000;

test('the numbers of the rule: 5 minutes of clock skew, 24 hours from a run to the deployment of the commit it built', () => {
  assert.deepEqual({ ...DEPLOY_MATCH }, { skewMs: 5 * MIN, commitWindowMs: 24 * HOUR });
});

test('rule 1, a record that names a build: pipeline when that build of that organization is stored and did not start later; unknown when it is not stored, never manual', () => {
  const d = { at: '2026-06-01T10:08:00.000Z', commit: 'b'.repeat(40), build: { org: 'Acme', id: '10' } };
  const hit = deployOrigin(d, { ...NONE, byBuild: [run()] });
  assert.deepEqual([hit.origin, hit.run?.id, hit.basis], ['pipeline', 'azure-devops:acme/p/run/10', 'build id'], 'the organization is compared without case; the commit is not asked when the build id matches');
  assert.equal(deployOrigin({ ...d, at: '2026-08-01T00:00:00.000Z' }, { ...NONE, byBuild: [run()] }).origin, 'pipeline', 'a release may deploy a build long after it finished');
  assert.equal(deployOrigin({ ...d, at: at('2026-06-01T10:00:00.000Z', -5 * MIN) }, { ...NONE, byBuild: [run()] }).origin, 'pipeline', 'up to 5 minutes before the run started');
  assert.equal(deployOrigin({ ...d, at: at('2026-06-01T10:00:00.000Z', -5 * MIN - 1) }, { ...NONE, byBuild: [run()] }).origin, 'unknown', 'a deployment before the run started was not made by it');
  for (const other of [run({ org: 'other' }), run({ build: '11' }), run({ org: null })]) assert.equal(deployOrigin(d, { ...NONE, byBuild: [other] }).origin, 'unknown');
  const miss = deployOrigin(d, { byBuild: [], byCommit: [run({ commit: 'b'.repeat(40) })], ofApp: [run()] });
  assert.deepEqual([miss.origin, miss.run, miss.basis], ['unknown', null, 'names build 10, which the graph does not hold'], 'a named build is never replaced by a commit or a time match');
  assert.equal(deployOrigin({ ...d, at: '2026-06-01T09:00:00.000Z' }, { ...NONE, byBuild: [run()] }).basis, 'names build 10, whose stored run started after it', 'the graph holds the run: the reason says why it is no match');
  assert.equal(deployOrigin({ ...d, build: { org: null, id: '10' } }, { ...NONE, byBuild: [run({ org: null })] }).origin, 'pipeline');
  assert.equal(deployOrigin(d, { ...NONE, byBuild: [run({ started: null })] }).origin, 'pipeline', 'a run without a start time is taken from its finish time');
});

test('rule 2, a record that names a commit and no build: pipeline when a run built that commit from 5 minutes before its start to 24 hours after its end; else manual', () => {
  const d = (t: string) => ({ at: t, commit: 'A'.repeat(40), build: null });
  const c = { ...NONE, byCommit: [run()] };
  assert.deepEqual([deployOrigin(d('2026-06-01T10:30:00.000Z'), c).origin, deployOrigin(d('2026-06-01T10:30:00.000Z'), c).basis], ['pipeline', 'commit']);
  assert.equal(deployOrigin(d(at('2026-06-01T10:10:00.000Z', 24 * HOUR)), c).origin, 'pipeline');
  assert.equal(deployOrigin(d(at('2026-06-01T10:10:00.000Z', 24 * HOUR + 1)), c).origin, 'manual');
  assert.equal(deployOrigin(d(at('2026-06-01T10:00:00.000Z', -5 * MIN)), c).origin, 'pipeline');
  assert.equal(deployOrigin(d(at('2026-06-01T10:00:00.000Z', -5 * MIN - 1)), c).origin, 'manual');
  assert.equal(deployOrigin(d('2026-06-01T10:30:00.000Z'), { ...NONE, byCommit: [run({ commit: 'c'.repeat(40) })], ofApp: [run()] }).origin, 'manual', 'another commit is no match, and a named commit is not replaced by a time match');
  assert.match(deployOrigin(d('2026-06-01T10:30:00.000Z'), NONE).basis, /no pipeline run built its commit/);
  const two = deployOrigin(d('2026-06-01T10:30:00.000Z'), { ...NONE, byCommit: [run(), run({ id: 'azure-devops:acme/p/run/11', build: '11', finished: '2026-06-01T10:20:00.000Z' })] });
  assert.equal(two.run?.build, '11', 'of several runs the newest is named');
});

test('rule 3, a record that names neither: pipeline when a run of a pipeline of the app was running then (5 minutes either side); else manual', () => {
  const d = (t: string) => ({ at: t, commit: null, build: null }), c = { ...NONE, ofApp: [run()] };
  assert.deepEqual([deployOrigin(d('2026-06-01T10:05:00.000Z'), c).origin, deployOrigin(d('2026-06-01T10:05:00.000Z'), c).basis], ['pipeline', 'a pipeline of this app was running']);
  assert.equal(deployOrigin(d(at('2026-06-01T10:10:00.000Z', 5 * MIN)), c).origin, 'pipeline');
  assert.equal(deployOrigin(d(at('2026-06-01T10:10:00.000Z', 5 * MIN + 1)), c).origin, 'manual');
  assert.equal(deployOrigin(d(at('2026-06-01T10:00:00.000Z', -5 * MIN)), c).origin, 'pipeline');
  assert.equal(deployOrigin(d(at('2026-06-01T10:00:00.000Z', -5 * MIN - 1)), c).origin, 'manual');
  const none = deployOrigin(d('2026-06-01T10:05:00.000Z'), { byBuild: [run()], byCommit: [run()], ofApp: [] });
  assert.deepEqual([none.origin, none.run, none.basis], ['manual', null, 'no build id, no commit, and no pipeline of this app was running']);
});

test('the two kinds: a deployment id is its resource and the native id, all records of an app share one shard, a run is sharded by project and month', () => {
  const dep = KINDS.get('deployment'), runK = KINDS.get('pipeline_run'), s = SAMPLES.deployment as Record<string, unknown>;
  assert.equal(validateRow('deployment', s, { draft: true }), null);
  assert.match(String(validateRow('deployment', { ...s, id: 'azure:sub1/OTHER@5f2c9d0e' }, { draft: true })), /id must be "<resource>@<native deployment id>"/);
  assert.match(String(validateRow('deployment', { ...s, id: 'azure:sub1/APP-1@' }, { draft: true })), /id must be/);
  assert.match(String(validateRow('deployment', { ...s, build: { id: '1' } }, { draft: true })), /system/);
  assert.match(String(validateRow('deployment', { ...s, deployer: 'x' }, { draft: true })), /unknown field/);
  assert.equal(dep?.shard(s), dep?.shard({ ...s, id: 'azure:sub1/APP-1@zzz', at: '2030-01-01T00:00:00.000Z' }), 'a later record of the same app is in the same file');
  assert.match(String(dep?.shard(s)), /^azure_sub1~[0-9a-f]{8}\/[0-9a-f]{2}$/);
  assert.match(String(runK?.shard(SAMPLES.pipeline_run as Record<string, unknown>)), /^proj1\/2026-11-[0-9a-f]$/);
  assert.match(String(validateRow('pipeline_run', { ...(SAMPLES.pipeline_run as object), finished: undefined }, { draft: true })), /finished/);
});

let g: AcmeGraph;
before(async () => { g = await loadAcmeGraph(); });
after(() => g?.cleanup());
async function cli(...argv: string[]): Promise<{ code: number; out: string[]; data: Record<string, any> }> {
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: () => {}, raw: (s: string) => out.push(...String(s).split('\n')) };
  const code = await main([...argv, '--dir', g.dir], { io, env: { ...process.env }, cwd: g.dir } as never);
  return { code, out: out.flatMap((l) => l.split('\n')), data: argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, any> }).data : {} };
}

test('AC-1 and AC-2 on the acme graph: every record of an app with when, tool and who, and whether a stored run explains it', () => {
  using db = openIndex(acmeIndexFile(g.dir));
  const v = deployments(db, API);
  assert.deepEqual([v.found, v.resource, v.name, v.app, v.total, v.candidates], [true, API, 'prod-acme-api', true, 5, []]);
  assert.deepEqual(v.byOrigin, { pipeline: 3, manual: 1, unknown: 1 });
  assert.deepEqual(v.items.map((i) => [i.at.slice(0, 16), i.tool, i.origin, i.run?.build ?? null, i.basis, i.who, i.whoFrom]), [
    ['2026-06-08T18:30', 'OneDeploy', 'manual', null, 'no build id, no commit, and no pipeline of this app was running', null, null],
    ['2026-06-03T09:07', 'VSTS', 'pipeline', '2005', 'build id', 'person:ana-torres', 'record'],
    ['2026-05-23T09:05', 'ZipDeploy', 'pipeline', '1004', 'a pipeline of this app was running', 'person:ana-torres', 'run'],
    ['2026-04-28T10:00', 'VSTS', 'pipeline', '2002', 'commit', 'person:ana-torres', 'run'],
    ['2026-02-01T10:00', 'VSTS_FUNCTIONS_V1', 'unknown', null, 'names build 777, which the graph does not hold', null, null],
  ]);
  assert.deepEqual(v.items[1]?.run, { id: 'azure-devops:acme/platform/run/2005', build: '2005', number: '20260514.5', result: 'succeeded', pipeline: 'azure-devops:acme/platform/pipeline/2', pipelineName: 'acme-api-deploy' });
  assert.deepEqual([v.items[1]?.state, v.items[1]?.active, v.items[4]?.state, v.items[0]?.message], ['Succeeded', true, null, 'OneDeploy']);
  assert.equal(deployments(db, API, { limit: 2 }).items.length, 2);
  assert.deepEqual(deployments(db, API, { limit: 2 }).total, 5);
  const jobs = deployments(db, 'prod-acme-jobs');
  assert.deepEqual([jobs.resource, jobs.items.map((i) => [i.tool, i.origin, i.run?.pipelineName, i.who, i.whoFrom])], [JOBS, [['az_cli_functions', 'pipeline', 'acme-batch-deploy', 'person:ana-torres', 'run']]], 'found by name; the pipeline of the app is the one whose definition names it');
  const etl = deployments(db, ETL);
  assert.deepEqual([etl.found, etl.app, etl.total, etl.items, etl.unreadable], [true, true, 0, [], []]);
  assert.deepEqual([deployments(db, 'no-such-app').found, deployments(db, `azure:${PROD}`).found], [false, false]);
  assert.throws(() => deployments(db, API, { limit: -1 }), /limit must be/);
});

test('AC-1: trace of an app prints its deployments after its edges, and --json carries them; a resource that is not an app prints none', async () => {
  const r = await cli('trace', API);
  assert.equal(r.code, 0);
  const at = r.out.findIndex((l) => l.startsWith('deployments of '));
  assert.deepEqual(r.out.slice(at), [
    'deployments of prod-acme-api: 5 recorded: 3 pipeline, 1 manual, 1 unknown',
    '  2026-06-08T18:30Z OneDeploy by nobody named: manual (no build id, no commit, and no pipeline of this app was running) [Succeeded]',
    '  2026-06-03T09:07Z VSTS by person:ana-torres: pipeline acme-api-deploy run 20260514.5 (build id) [Succeeded] active',
    '  2026-05-23T09:05Z ZipDeploy by person:ana-torres (run): pipeline acme-api-ci run 20260513.4 (a pipeline of this app was running) [Succeeded]',
    '  2026-04-28T10:00Z VSTS by person:ana-torres (run): pipeline acme-api-deploy run 20260411.2 (commit) [Succeeded]',
    '  2026-02-01T10:00Z VSTS_FUNCTIONS_V1 by nobody named: unknown (names build 777, which the graph does not hold)',
  ]);
  assert.ok(at > 0 && r.out.slice(1, at).every((l) => /\[(declared|deterministic|inferred)\]/.test(l)), 'the edges come first, unchanged');
  const j = await cli('trace', API, '--json');
  assert.deepEqual([j.data.deployments.total, j.data.deployments.byOrigin, j.data.deployments.items.length, j.data.deployments.items[0].origin], [5, { pipeline: 3, manual: 1, unknown: 1 }, 5, 'manual']);
  assert.deepEqual((await cli('trace', ETL)).out.filter((l) => l.startsWith('deployment')), ['deployments of prod-acme-etl: none recorded']);
  const plan = await cli('trace', `azure:${PROD}/plan-acme-prod`);
  assert.equal(plan.out.some((l) => l.startsWith('deployment')), false, plan.out.join('\n'));
  assert.equal((await cli('trace', `azure:${PROD}/plan-acme-prod`, '--json')).data.deployments, undefined);
  assert.equal((await cli('trace', 'jira:ACME-5', '--json')).data.deployments, undefined);
});

test('find reaches a deployment and a run by the commit they name, and a deployment by its message', () => {
  using db = openIndex(acmeIndexFile(g.dir));
  const sha = '1751e0db2e5427e5a4d0aa02bbf3f7dcebacfb9a';
  assert.deepEqual(find(db, sha, { kinds: ['deployment', 'pipeline_run'] }).hits.map((h) => [h.kind, h.rank, h.label, h.state]), [['deployment', 'id', 'VSTS', 'Succeeded'], ['pipeline_run', 'id', '20260514.5', 'succeeded']]);
  assert.deepEqual(find(db, 'push deployment', { kinds: ['deployment'] }).hits.map((h) => [h.rank, h.label]), [['text', 'ZipDeploy'], ['text', 'az_cli_functions']]);
});

test('AC-3: an app whose history could not be read is listed as a gap in its trace, with what it needs', async () => {
  const open = (id: string, cls: string, subject: string, text: string, needs: string) => ({ v: 1, kind: 'open_item', id, src: { system: 'plangraph' }, class: cls, text, needs, subject, opened: '2026-06-15T00:00:00.000Z', status: 'open' });
  writeHistoryRows(g.dir, 'open_item', [
    open('open:dep-etl', 'access', ETL, 'deployment history of prod-acme-etl is not readable: AuthorizationFailed, needs Reader', 'Reader on subscription x (Microsoft.Web/sites/deployments/read)'),
    open('open:other-etl', 'unverified', ETL, 'worker model of prod-acme-etl is not determinable', ''.padEnd(1, 'x')),
    { ...open('open:dep-closed', 'gap', ETL, 'deployment history of prod-acme-etl could not be read (http)', 'run the load again'), status: 'closed' },
  ], { seen: '2026-06-15T00:00:00.000Z' });
  buildIndex({ dir: g.dir });
  const r = await cli('trace', ETL);
  assert.deepEqual(r.out.filter((l) => l.startsWith('deployment')), [
    'deployments of prod-acme-etl: none recorded',
    'deployment history gap [access]: deployment history of prod-acme-etl is not readable: AuthorizationFailed, needs Reader; needs Reader on subscription x (Microsoft.Web/sites/deployments/read)',
  ]);
  const j = await cli('trace', ETL, '--json');
  assert.deepEqual(j.data.deployments.unreadable, [{ class: 'access', text: 'deployment history of prod-acme-etl is not readable: AuthorizationFailed, needs Reader', needs: 'Reader on subscription x (Microsoft.Web/sites/deployments/read)' }]);
});

test('AC-3: an app that could not be read at all shows its app-level open item in trace, so "none recorded" never stands alone', async () => {
  const NOTIFY = `azure:${PROD}/prod-acme-notify`, base = { v: 1, kind: 'open_item', src: { system: 'plangraph' }, subject: NOTIFY, opened: '2026-06-15T00:00:00.000Z', status: 'open' };
  writeHistoryRows(g.dir, 'open_item', [
    { ...base, id: 'open:app-notify', class: 'access', text: 'app prod-acme-notify could not be read: AuthorizationFailed, needs Reader', needs: 'Reader on subscription x' },
    { ...base, id: 'open:fn-notify', class: 'unverified', text: 'the function list of prod-acme-notify could not be read, so its functions are not recorded' },
  ], { seen: '2026-06-15T00:00:00.000Z' });
  buildIndex({ dir: g.dir });
  assert.deepEqual((await cli('trace', NOTIFY)).out.filter((l) => l.startsWith('deployment')), [
    'deployments of prod-acme-notify: none recorded',
    'deployment history gap [access]: app prod-acme-notify could not be read: AuthorizationFailed, needs Reader; needs Reader on subscription x',
  ]);
});

test('rule 3, which pipelines are of the app: a live deployed_as edge or its name in the definition in any letter case; an edge marked gone links nothing', () => {
  const look = (app: string): unknown[] => { buildIndex({ dir: g.dir }); using db = openIndex(acmeIndexFile(g.dir)); return deployments(db, app).items.map((i) => [i.origin, i.run?.pipelineName ?? null]); };
  const src = { system: 'azure' }, seen = '2026-06-16T00:00:00.000Z', app = `azure:${PROD}/prod-acme-webhooks`, repo = 'azure-devops/acme/platform/acme-api', edge = `deployed_as|${repo}|${app}`;
  writeHistoryRows(g.dir, 'deployment', [{ v: 1, src, kind: 'deployment', id: `${app}@z`, resource: app, at: '2026-05-23T09:05:00.000Z' }], { seen });
  assert.deepEqual(look(app), [['manual', null]]);
  writeHistoryRows(g.dir, 'edge', [{ v: 1, src, kind: 'edge', id: edge, type: 'deployed_as', from: repo, to: app, evidence: [{ kind: 'tag' }], confidence: 'declared', confidence_history: [{ at: seen, to: 'declared', reason: 'x', by: 'azure' }] }], { seen });
  assert.deepEqual(look(app), [['pipeline', 'acme-api-ci']]);
  writeHistoryRows(g.dir, 'edge', [], { seen, gone: [edge] });
  assert.deepEqual(look(app), [['manual', null]]);
  // the jobs app is linked only by its name in the text of acme-batch-deploy: the same record under a resource whose name differs in case
  const upper = `azure:${PROD}/PROD-Acme-Jobs-X`, jobs = readHistory(g.dir, 'deployment').find((r) => r.resource === JOBS) as Record<string, unknown>;
  const res = readHistory(g.dir, 'resource').find((r) => r.id === JOBS) as Record<string, unknown>;
  const bare = ({ h: _h, seen: _s, first_seen: _f, ...r }: Record<string, unknown>) => r;
  writeHistoryRows(g.dir, 'resource', [{ ...bare(res), id: upper, name: 'PROD-Acme-Jobs' } as never], { seen });
  writeHistoryRows(g.dir, 'deployment', [{ ...bare(jobs), id: `${upper}@j`, resource: upper } as never], { seen });
  assert.deepEqual(look(upper), [['pipeline', 'acme-batch-deploy']]);
});

test('two resources whose names differ in letter case only: the exact spelling is answered, another one names both', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-app-case-'));
  try {
    writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
    const app = (id: string, name: string): HistoryRowDraft => ({ v: 1, kind: 'resource', id, src: { system: 'azure' }, name, provider: 'azure', account: id.slice(6, 7), type: 'Microsoft.Web/sites', env: 'unknown' }) as unknown as HistoryRowDraft;
    writeHistoryRows(dir, 'resource', [app('azure:a/Shop', 'Shop'), app('azure:b/shop', 'shop')], { seen: '2026-06-01T00:00:00.000Z' });
    buildIndex({ dir });
    using db = openIndex(path.join(dir, INDEX_FILE));
    assert.deepEqual([deployments(db, 'Shop').resource, deployments(db, 'shop').resource], ['azure:a/Shop', 'azure:b/shop']);
    assert.deepEqual([deployments(db, 'SHOP').found, deployments(db, 'SHOP').candidates], [false, ['azure:a/Shop', 'azure:b/shop']]);
    assert.equal(deployments(db, 'AZURE:A/SHOP').resource, 'azure:a/Shop');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
