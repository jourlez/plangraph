// The history queries (lib/history/query.ts) on a small hand-built graph: ranking, bounds, cycles, confidence classes, gone marks, determinism and refused input.
// The acme acceptance queries are in test/history-query-acme.test.ts, the full-size dataset in test/history-query-scale.test.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { coverage, deployment, find, impact, QueryError, repoView, select, ticket, trace } from '../lib/history/query.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

const dirs: string[] = [];
let handle: IndexHandle | undefined;
after(() => { handle?.close(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const REPO1 = 'azure-devops/acme/proj/api', REPO2 = 'azure-devops/acme/proj/web', SHA1 = 'a'.repeat(40), SHA2 = 'b'.repeat(40), SHA3 = 'c'.repeat(40);
const C1 = `${REPO1}@${SHA1}`, C2 = `${REPO1}@${SHA2}`, C3 = `${REPO2}@${SHA3}`, PR1 = `${REPO1}#1`, RES = 'azure:sub1/prod-api', PKG = 'nuget:Vendor.Lib';
const ed = (type: string, from: string, to: string, confidence = 'deterministic', over: R = {}): R => draft('edge', { id: `${type}|${from}|${to}`, type, from, to, confidence, evidence: [{ kind: 'test', ref: `${from}>${to}` }], confidence_history: [], ...over });
const wi = (key: string, over: R = {}): R => draft('work_item', { id: `jira:${key}`, key, project: key.split('-')[0], summary: `Summary of ${key}`, links: [], sprints: [], parent: null, ...over });
const detail = (key: string, over: R): R => draft('work_item_detail', { id: `jira:${key}`, comments: [], changelog: [], ...over });
const cr = (repo: string, sha: string, over: R = {}): R => draft('commit_ref', { id: `${repo}@${sha}`, repo, sha, work_items: [], ...over });

const ROWS: Array<[string, R[]]> = [
  ['repo', [draft('repo', { id: REPO1, name: 'api', disabled: false, packages: [{ ecosystem: 'nuget', name: 'Vendor.Lib', spec: '2.0.0', file: 'a.csproj' }] }), draft('repo', { id: REPO2, name: 'web', disabled: true, packages: [] })]],
  ['work_item', [wi('T-1', { links: [{ type: 'Relates', direction: 'out', to: 'jira:T-2' }, { type: 'Relates', direction: 'in', to: 'jira:T-10' }], summary: 'Rotate the encryption keys' }), wi('T-2', { summary: 'Plain ticket' }), wi('T-10', { summary: 'Ten' }), wi('T-3', { summary: 'Other thing' }), wi('X-1', { project: 'X', summary: 'Percent 100% done_ok' })]],
  ['work_item_detail', [detail('T-1', { description: 'Use ENCRYPTION at rest. "quoted" text', comments: [{ id: '9', created: SEEN, body: 'also encryption here' }, { id: '10', created: SEEN, body: 'nothing' }] }), detail('T-3', { description: 'no match', comments: [{ id: '11', created: SEEN, body: 'Encryption!' }] })]],
  ['commit_ref', [cr(REPO1, SHA1, { date: '2026-01-02T00:00:00.000Z', subject: 'T-1: first' }), cr(REPO1, SHA2, { date: '2026-01-03T00:00:00.000Z', subject: 'T-1: second' }), cr(REPO2, SHA3, { date: '2026-01-04T00:00:00.000Z', subject: 'T-1: web' })]],
  ['pull_request', [draft('pull_request', { id: PR1, repo: REPO1, title: 'Encryption PR', description: 'body mentions keyrotation', work_items: ['jira:T-1'] })]],
  ['pipeline', [draft('pipeline', { id: 'ado:1', name: 'api-deploy', repo: REPO1, runs: [], deploys_to: [RES], definition: 'appName: prod-api', recent_runs: [{ id: 5, result: 'succeeded', finished: '2026-02-01T00:00:00.000Z' }] })]],
  ['resource', [draft('resource', { id: RES, name: 'prod-api', account: 'sub1', env: 'prod' })]],
  ['package', [draft('package', { id: PKG, name: 'Vendor.Lib', ecosystem: 'nuget' })]],
  ['edge', [
    ed('references', C1, 'jira:T-1'), ed('references', C2, 'jira:T-1', 'inferred'), ed('references', C3, 'jira:T-1'), ed('references', PR1, 'jira:T-1', 'declared'), ed('references', PR1, C1),
    ed('deployed_as', REPO1, RES, 'declared'), ed('pins', REPO1, PKG, 'inferred'),
    ed('relates', 'jira:T-1', 'jira:T-2'), ed('relates', 'jira:T-2', 'jira:T-1'), ed('relates', 'jira:T-2', 'jira:T-3', 'declared', { gone: '2026-03-01T00:00:00.000Z' }),
    ed('supersedes', 'jira:T-10', 'jira:OLD-9', 'declared'),
  ]],
];
const db = (): IndexHandle => {
  if (handle) return handle;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hq-core-')); dirs.push(d);
  writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  for (const [kind, rows] of ROWS) writeHistoryRows(d, kind, rows as never, { seen: SEEN });
  writeHistoryRows(d, 'edge', [], { seen: SEEN, gone: ['relates|jira:T-2|jira:T-3'] });
  buildIndex({ dir: d });
  handle = openIndex(path.join(d, INDEX_FILE), { dir: d }); // read-only: a query that tried to write would fail here
  return handle;
};

test('trace follows edges both ways with confidence, evidence and gone marks, and is the same on every run', () => {
  const t = trace(db(), 'jira:T-1', { depth: 1 });
  assert.equal(t.found, true);
  assert.deepEqual(t.nodes.map((n) => [n.id, n.depth, n.kind]), [
    ['jira:T-1', 0, 'work_item'], [PR1, 1, 'pull_request'], [C1, 1, 'commit_ref'], [C2, 1, 'commit_ref'], [C3, 1, 'commit_ref'], ['jira:T-2', 1, 'work_item']]);
  const inferred = t.edges.find((e) => e.id === `references|${C2}|jira:T-1`);
  assert.equal(inferred?.confidence, 'inferred');
  assert.deepEqual(inferred?.evidence, [{ kind: 'test', ref: `${C2}>jira:T-1` }]);
  assert.equal(inferred?.followed, 'in');
  assert.deepEqual(t.byConfidence, { declared: 1, deterministic: 3, inferred: 1 });
  assert.deepEqual(trace(db(), 'jira:T-1', { depth: 1 }), t, 'deterministic');
});

test('trace is cycle-safe and reports the edge back as an edge, not a new node', () => {
  const t = trace(db(), 'jira:T-1', { depth: 6, types: ['relates'] });
  assert.deepEqual(t.nodes.map((n) => n.id), ['jira:T-1', 'jira:T-2', 'jira:T-3']);
  assert.equal(t.edges.filter((e) => e.type === 'relates').length, 3);
  const gone = t.edges.find((e) => e.to === 'jira:T-3');
  assert.equal(gone?.gone, '2026-03-01T00:00:00.000Z');
  assert.equal(t.nodes.find((n) => n.id === 'jira:T-3')?.via, gone?.id);
  const live = trace(db(), 'jira:T-1', { depth: 6, types: ['relates'], includeGone: false });
  assert.deepEqual(live.nodes.map((n) => n.id), ['jira:T-1', 'jira:T-2']);
});

test('trace direction, types and the depth bound; a dangling endpoint is a node of no kind', () => {
  assert.deepEqual(trace(db(), REPO1, { direction: 'out', depth: 1 }).nodes.map((n) => n.id), [REPO1, RES, PKG].sort((a, b) => (a === REPO1 ? -1 : b === REPO1 ? 1 : a < b ? -1 : 1)));
  assert.deepEqual(trace(db(), RES, { direction: 'out' }).nodes.map((n) => n.id), [RES]);
  assert.deepEqual(trace(db(), RES, { direction: 'in', types: ['deployed_as'] }).nodes.map((n) => n.id), [RES, REPO1]);
  const deep = trace(db(), RES, { depth: 1 });
  assert.equal(deep.depthLimited, true, 'the repo has more edges than the one hop followed');
  assert.equal(deep.truncated, true);
  const missing = trace(db(), 'jira:OLD-9', { direction: 'in' });
  assert.equal(missing.found, true);
  assert.deepEqual(missing.nodes.map((n) => [n.id, n.kind]), [['jira:OLD-9', null], ['jira:T-10', 'work_item']]);
  assert.equal(trace(db(), 'nothing:here').found, false);
});

test('trace bounds: node cap and fan-out cap are reported, never exceeded', () => {
  const capped = trace(db(), 'jira:T-1', { depth: 3, maxNodes: 3 });
  assert.equal(capped.nodes.length, 3);
  assert.equal(capped.nodesClipped, true);
  assert.equal(capped.truncated, true);
  const fan = trace(db(), 'jira:T-1', { depth: 1, maxFanout: 2, direction: 'in', types: ['references'] });
  assert.deepEqual(fan.fanoutClipped, ['jira:T-1']);
  assert.equal(fan.edges.length, 2);
  assert.throws(() => trace(db(), 'jira:T-1', { depth: -1 }), QueryError);
  assert.equal(trace(db(), 'jira:T-1', { maxNodes: 1e9 }).truncated, false, 'a huge request is clamped, not refused');
});

test('trace refuses an edge type or direction the registry does not know', () => {
  assert.throws(() => trace(db(), 'jira:T-1', { types: ['relates', "x'; DROP TABLE h_edge; --"] }), /unknown edge type/);
  assert.throws(() => trace(db(), 'jira:T-1', { direction: 'sideways' as never }), /direction/);
});

test('impact: upstream of a resource is its repo, that repo\'s commits and pull requests, and their tickets, with the weakest confidence on each path', () => {
  const i = impact(db(), RES, { side: 'upstream', depth: 4 });
  const at = (id: string) => i.nodes.find((n) => n.id === id);
  assert.equal(at(REPO1)?.depth, 1);
  assert.deepEqual(at(REPO1)?.path, [{ id: REPO1, via: 'edge:deployed_as', confidence: 'declared', gone: null }]);
  assert.equal(at(C1)?.depth, 2);
  assert.equal(at('jira:T-1')?.depth, 3);
  assert.equal(at('jira:T-1')?.confidence, 'declared');
  assert.equal(at(PKG)?.confidence, 'inferred', 'the package is pinned by an inferred edge');
  assert.equal(at(C2)?.path.at(-1)?.via, 'field:commit_ref.repo');
  assert.ok(!i.nodes.some((n) => n.id === REPO2), 'a repo that is not deployed as the resource is not in its chain');
  assert.ok(i.nodes.every((n) => n.side === 'upstream'));
});

test('impact: downstream of a ticket reaches its commits, repos, pipelines and the resource; of a package, its repos and their resource', () => {
  const t = impact(db(), 'jira:T-1', { side: 'downstream', depth: 5 });
  assert.deepEqual(t.nodes.filter((n) => n.kind === 'resource').map((n) => n.id), [RES]);
  assert.ok(t.nodes.some((n) => n.id === 'ado:1' && n.kind === 'pipeline'));
  assert.ok(!t.nodes.some((n) => n.id === 'jira:T-2'), 'a relates edge is not a flow of change');
  const p = impact(db(), PKG, { side: 'downstream' });
  assert.deepEqual(p.nodes.map((n) => [n.id, n.depth]).filter(([id]) => id === REPO1 || id === RES), [[REPO1, 1], [RES, 2]]);
  assert.equal(p.nodes.find((n) => n.id === RES)?.confidence, 'inferred');
  assert.deepEqual(impact(db(), PKG, { side: 'both' }).summary.repo, { downstream: 1, upstream: 0 });
});

test('impact is cycle-safe, bounded and deterministic', () => {
  const a = impact(db(), REPO1, { depth: 8 }), b = impact(db(), REPO1, { depth: 8 });
  assert.deepEqual(a, b);
  assert.equal(new Set(a.nodes.map((n) => `${n.side}|${n.id}`)).size, a.nodes.length, 'no node twice on a side');
  const capped = impact(db(), REPO1, { maxNodes: 2 });
  assert.equal(capped.nodes.length, 1);
  assert.equal(capped.nodesClipped, true);
  assert.equal(impact(db(), REPO1, { depth: 1, side: 'upstream' }).depthLimited, true);
  assert.equal(impact(db(), 'nothing:here').found, false);
});

test('find ranks an exact id or key first, then a key prefix, then a title, then a body; a ticket and its detail are one hit with the parts that matched', () => {
  assert.deepEqual(find(db(), 'T-1').hits.map((h) => [h.id, h.rank]).slice(0, 2), [['jira:T-1', 'id'], ['jira:T-10', 'key']]);
  assert.deepEqual(find(db(), 'jira:T-3').hits[0]?.rank, 'id');
  assert.deepEqual(find(db(), 't-1').hits[0]?.id, 'jira:T-1', 'a key is matched in either case');
  const enc = find(db(), 'encryption');
  assert.deepEqual(enc.hits.map((h) => [h.id, h.rank, h.where]), [
    ['jira:T-1', 'label', ['comment:9', 'description', 'summary']],
    [PR1, 'label', ['label']],
    ['jira:T-3', 'text', ['comment:11']],
  ]);
  assert.equal(find(db(), 'keyrotation').hits[0]?.rank, 'text');
  assert.deepEqual(find(db(), 'keyrotation').hits[0]?.where, ['description']);
});

test('find treats wildcards, quotes and SQL as plain text, refuses unknown kinds and honours limit and kinds', () => {
  assert.deepEqual(find(db(), '%').hits.map((h) => h.id), ['jira:X-1'], 'a percent sign matches only a percent sign');
  assert.deepEqual(find(db(), '_ok').hits.map((h) => h.id), ['jira:X-1']);
  assert.deepEqual(find(db(), `"quoted"`).hits.map((h) => h.id), ['jira:T-1'], 'quotes are matched in the stored JSON text');
  assert.deepEqual(find(db(), "x'; DROP TABLE h_edge; --").hits, []);
  assert.equal((db().get('SELECT COUNT(*) AS n FROM h_edge') as { n: number }).n, 11);
  assert.throws(() => find(db(), 'x', { kinds: ['h_edge; DROP TABLE h_repo'] }), /cannot be searched/);
  assert.throws(() => find(db(), 'x', { kinds: ['edge'] }), QueryError);
  const one = find(db(), 'T-', { kinds: ['work_item'], limit: 2 });
  assert.equal(one.hits.length, 2);
  assert.equal(one.truncated, true);
  assert.deepEqual(find(db(), '   ').hits, []);
  assert.deepEqual(find(db(), 'x'.repeat(201)).hits, []);
  assert.deepEqual(find(db(), 'api', { kinds: ['repo'] }).hits.map((h) => [h.id, h.rank, h.state]), [[REPO1, 'id', 'live']]);
});

test('ticket: the detail and everything linked, per repo; an old key finds the ticket that replaced it', () => {
  const t = ticket(db(), 'T-1');
  assert.equal(t.found, true);
  assert.equal(t.item?.summary, 'Rotate the encryption keys');
  assert.equal(((t.detail as R).comments as unknown[]).length, 2);
  assert.deepEqual(t.commits.byRepo, { api: 2, web: 1 });
  assert.equal(t.commits.total, 3);
  assert.deepEqual(t.commits.recent.map((c) => c.sha[0]), ['c', 'b', 'a'], 'newest first');
  assert.deepEqual(t.pullRequests.map((p) => [p.repoName, p.number, p.title]), [['api', 1, 'Encryption PR']]);
  assert.deepEqual(t.repos.map((r) => [r.name, r.state]), [['api', 'live'], ['web', 'retired']]);
  assert.deepEqual(t.pipelines.map((p) => p.name), ['api-deploy']);
  assert.deepEqual(t.resources.map((r) => [r.name, r.env]), [['prod-api', 'prod']]);
  assert.deepEqual(t.linkedTickets.map((l) => l.key), ['T-2', 'T-10'], 'numbers sort as numbers');
  const moved = ticket(db(), 'OLD-9');
  assert.deepEqual([moved.found, moved.id, moved.movedFrom], [true, 'jira:T-10', 'OLD-9']);
  assert.deepEqual(ticket(db(), 'T-404').found, false);
  assert.equal(ticket(db(), 'jira:T-2').commits.total, 0);
});

test('repoView: live or retired, packages and pins, pipelines, deployments, commits, tickets; a name that two repos share lists both', () => {
  const r = repoView(db(), 'api');
  assert.deepEqual([r.found, r.id, r.state], [true, REPO1, 'live']);
  assert.deepEqual(r.packages.map((p) => [p.name, p.spec]), [['Vendor.Lib', '2.0.0']]);
  assert.deepEqual(r.pins.map((p) => [p.package, p.edge.confidence]), [[PKG, 'inferred']]);
  assert.deepEqual(r.deployments.map((d) => [d.resource.label, d.env, d.edge.confidence]), [['prod-api', 'prod', 'declared']]);
  assert.deepEqual(r.commits, { total: 2, first: '2026-01-02T00:00:00.000Z', last: '2026-01-03T00:00:00.000Z', recent: r.commits.recent });
  assert.deepEqual(r.tickets, [{ id: 'jira:T-1', key: 'T-1', commits: 2, summary: 'Rotate the encryption keys' }]);
  assert.deepEqual(r.pullRequests, { total: 1, byState: { completed: 1 } });
  assert.equal(repoView(db(), REPO2).state, 'retired');
  assert.equal(repoView(db(), 'nothing').found, false);
});

test('deployment: declared edge and pipeline file plus an observed run confirm; a shared name alone is only inferred; an unrelated repo is none', () => {
  const d = deployment(db(), 'api', 'prod-api');
  assert.equal(d.confidence, 'confirmed');
  assert.deepEqual(d.evidence.map((e) => [e.class, e.kind]), [['declared', 'test'], ['declared', 'pipeline-definition'], ['observed', 'pipeline-run'], ['inferred', 'name-match']]);
  assert.equal(d.deployed, true);
  const web = deployment(db(), 'web', 'prod-api');
  assert.deepEqual([web.confidence, web.deployed, web.evidence], ['none', false, []]);
  assert.equal(deployment(db(), 'api', 'no-such-app').known, false);
});

test('select filters on registry columns only, and refuses anything else', () => {
  assert.deepEqual(select(db(), 'resource', { env: 'prod' }).map((r) => r.id), [RES]);
  assert.deepEqual(select(db(), 'repo', { disabled: true }).map((r) => r.id), [REPO2]);
  assert.deepEqual(select(db(), 'edge', { type: 'relates' }, { limit: 2 }).length, 2);
  assert.equal(select(db(), 'edge', { type: 'relates' }).length, 2, 'a gone edge is left out unless asked for');
  assert.equal(select(db(), 'edge', { type: 'relates' }, { includeGone: true }).length, 3);
  assert.throws(() => select(db(), 'resource', { 'name; DROP TABLE h_resource': 'x' }), /no index column/);
  assert.throws(() => select(db(), 'resource', {}, { orderBy: 'json' }), /cannot order/);
  assert.throws(() => select(db(), 'nothing'), /unknown kind/);
});

test('coverage counts rows, gone rows, edges by type and confidence, repos and open items', () => {
  const c = coverage(db());
  assert.equal(c.kinds.find((k) => k.kind === 'edge')?.rows, 11);
  assert.equal(c.kinds.find((k) => k.kind === 'edge')?.gone, 1);
  assert.equal(c.edges.total, 10);
  assert.equal(c.edges.byType.references, 5);
  assert.deepEqual(c.edges.byConfidence, { declared: 3, deterministic: 5, inferred: 2 });
  assert.deepEqual(c.repos, { total: 2, retired: 1 });
  assert.deepEqual(c.sources, []);
});
