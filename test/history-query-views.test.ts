// The history views (lib/history/query-views.ts) on a second hand-built graph that holds what the first one (history-query-core.test.ts) does not:
// moved and ambiguous keys, ids with LIKE wildcards, repos missing from the index, repo names two repos share, owners and pins, pipelines with and without runs,
// every class of deployment evidence, filters on null and boolean columns, the last run of each source, and an index that was damaged after it was built.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { coverage, deployment, QueryError, repoView, select, ticket } from '../lib/history/query.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const TIME = '2026-02-01T00:00:00.000Z';
const RA = 'azure-devops/acme/p/alpha', RB = 'azure-devops/acme/p/dup', RC = 'github/acme/dup', RG = 'azure-devops/acme/p/ghost', RG2 = 'azure-devops/acme/p/ghost2', RL = 'azure-devops/acme/p/lonely', RS = 'azure-devops/acme/p/alpha-service';
const sha = (c: string): string => c.repeat(40);
const CA1 = `${RA}@${sha('a')}`, CA2 = `${RA}@${sha('b')}`, CG = `${RG}@${sha('c')}`, CG2 = `${RG2}@${sha('d')}`;
const PA = `${RA}#3`, PA2 = `${RA}#4`, PG = `${RG}#5`, PG2 = `${RG2}#6`, DA = `${RA}:docs/a.md`, DA2 = `${RA}:docs/z.md`, DG = `${RG}:b.md`, DG2 = `${RG2}:c.md`;
const RES = 'azure:sub9/alpha-prod', RES3 = 'azure:sub9/alpha-batch', RESL = 'azure:sub9/lonely-prod', RESP = 'azure:sub9/prod', GHOST_APP = 'azure:sub9/ghost-app';
const ed = (type: string, from: string, to: string, confidence = 'deterministic', over: R = {}): R => draft('edge', { id: `${type}|${from}|${to}`, type, from, to, confidence, evidence: [{ kind: 'test', ref: `${from}>${to}` }], confidence_history: [], ...over });
const wi = (key: string, over: R = {}): R => draft('work_item', { id: `jira:${key}`, key, project: key.split('-')[0], summary: `Summary of ${key}`, links: [], sprints: [], parent: null, created: '2026-01-01T00:00:00.000Z', ...over });
const repo = (id: string, name: string, over: R = {}): R => draft('repo', { id, name, host: id.split('/')[0], disabled: false, packages: [], contributors: [], readme_text: undefined, ...over });
const res = (id: string, over: R = {}): R => draft('resource', { id, name: id.split('/')[1], account: 'sub9', env: 'prod', ...over });
const pipe = (n: number, repoId: string | undefined, over: R = {}): R => draft('pipeline', { id: `ado:${n}`, name: `pipe-${n}`, repo: repoId, runs: undefined, ...over });
const person = (n: number): string => `person:dev-${n}`;

const ROWS: Array<[string, R[]]> = [
  ['repo', [
    repo(RA, 'alpha', { readme_text: 'hello', contributors: Array.from({ length: 12 }, (_, i) => ({ person: person(i), commits: i + 1 })), packages: [{ ecosystem: 'nuget', name: 'Lib.A', spec: '1.0', scope: 'prod', file: 'a.csproj' }, { ecosystem: 'npm', name: 'b' }] }),
    repo(RB, 'dup', { disabled: true }), repo(RC, 'dup'), repo(RL, 'lonely', { packages: undefined, contributors: undefined }), repo(RS, 'alpha-service'),
  ]],
  ['work_item', [
    wi('V-1', {
      summary: 'First', sprints: ['jira:50', 'jira:51'],
      links: [{ type: 'Blocks', direction: 'out', to: 'jira:V-2' }, { type: 'Relates', direction: 'in', to: 'jira:V-2' }, { type: 'Relates', direction: 'out', to: 'jira:V-10' }, { type: 'Relates', direction: 'out', to: 'jira:V-9' },
        { type: 'Relates', direction: 'out', to: 'jira:W-1' }, { type: 'Relates', direction: 'out', to: 'jira:nonum' }],
    }),
    wi('V-2', { parent: 'jira:V-1', status: 'Closed' }), wi('V-9'), wi('V-10'), wi('W-1', { project: 'W' }),
    draft('work_item', { id: 'other:V-1', tracker: 'other', key: 'V-1', project: 'V', summary: 'Same key elsewhere', links: [], sprints: [], parent: null, created: '2026-01-01T00:00:00.000Z' }),
  ]],
  ['work_item_detail', [draft('work_item_detail', { id: 'jira:V-1', comments: [], changelog: [] })]],
  ['sprint', [draft('sprint', { id: 'jira:50', name: 'Sprint 50', state: 'active' })]],
  ['commit_ref', [
    draft('commit_ref', { id: CA1, repo: RA, sha: sha('a'), date: TIME, subject: 'one', work_items: [] }), draft('commit_ref', { id: CA2, repo: RA, sha: sha('b'), date: TIME, subject: 'two', work_items: [] }),
    draft('commit_ref', { id: CG, repo: RG, sha: sha('c'), date: '2026-01-01T00:00:00.000Z', subject: 'ghost', work_items: [] }),
    draft('commit_ref', { id: CG2, repo: RG2, sha: sha('d'), date: '2025-12-31T00:00:00.000Z', subject: 'ghost two', work_items: [] }),
  ]],
  ['pull_request', [draft('pull_request', { id: PA, repo: RA, title: 'PR alpha', state: 'active', work_items: [] }), draft('pull_request', { id: PA2, repo: RA, title: 'PR alpha two', state: 'active', work_items: [] }),
    draft('pull_request', { id: PG, repo: RG, title: 'PR ghost', state: 'abandoned', work_items: [] }), draft('pull_request', { id: PG2, repo: RG2, title: 'PR ghost two', state: 'abandoned', work_items: [] })]],
  ['doc', [draft('doc', { id: DA, repo: RA, path: 'docs/a.md', doc_kind: 'plan', title: 'Alpha plan' }), draft('doc', { id: DA2, repo: RA, path: 'docs/z.md', doc_kind: 'readme' }),
    draft('doc', { id: DG, repo: RG, path: 'b.md', doc_kind: 'spec', title: undefined }), draft('doc', { id: DG2, repo: RG2, path: 'c.md', doc_kind: 'spec' })]],
  ['decision', [draft('decision', { id: 'decision:v1', text: 'Keep V-1 small', status: 'accepted', affects: ['jira:V-1'] })]],
  ['pipeline', [
    pipe(1, RA, { name: 'build-alpha', yaml_path: 'ci.yml', runs: [{ window_days: 30, total: 1 }], definition: 'steps:\n  appName: alpha-prod\n', deploys_to: [],
      recent_runs: [{ id: 1, result: 'failed', finished: '2026-01-01T00:00:00.000Z' }, { id: 2, result: 'succeeded', finished: '2026-01-02T00:00:00.000Z' }, { id: 3, result: 'succeeded', finished: '2026-01-05T00:00:00.000Z' }] }),
    pipe(2, RA, { name: 'listed', deploys_to: [RES] }), pipe(3, RA, { name: 'unrelated' }), pipe(4, undefined, { name: 'orphan' }),
  ]],
  ['resource', [res(RES), res(RES3), res(RESL), res(RESP)]],
  ['package', [draft('package', { id: 'nuget:Lib.A', name: 'Lib.A', ecosystem: 'nuget' })]],
  ['account', [draft('account', { id: 'azure:s1', provider: 'azure', name: 'Sub one', readable: false, reason: 'no access' }), draft('account', { id: 'azure:s2', provider: 'azure', name: 'Sub two', readable: false }), draft('account', { id: 'azure:s3', provider: 'azure', name: 'Sub three', readable: true })]],
  ['directory', [draft('directory', { id: 'entra:dir9', tenant_id: 'dir9', name: 'Dir nine', readable: false })]],
  ['open_item', [draft('open_item', { id: 'open:1', class: 'access' }), draft('open_item', { id: 'open:2', class: 'access' }), draft('open_item', { id: 'open:3', class: 'gap' }), draft('open_item', { id: 'open:4', class: 'gap', status: 'closed' })]],
  ['source_run', [
    draft('source_run', { id: 'run:1', source: 'jira', started: '2026-01-01T00:00:00.000Z', mode: 'full', reconcile: { expected: 1, actual: 2, ok: false } }),
    draft('source_run', { id: 'run:2', source: 'jira', started: '2026-01-02T00:00:00.000Z', mode: 'delta', finished: undefined, reconcile: undefined, counts: undefined, errors: ['a', 'b'] }),
    draft('source_run', { id: 'run:3', source: 'git', started: '2026-01-01T00:00:00.000Z' }),
  ]],
  ['edge', [
    ed('references', CA1, 'jira:V-1'), ed('references', CA2, 'jira:V-1', 'inferred'), ed('references', CG, 'jira:V-1', 'declared'), ed('references', PA, 'jira:V-1', 'declared'), ed('references', PG, 'jira:V-1'), ed('references', CG2, 'jira:V-1'), ed('references', PA2, 'jira:V-1'), ed('references', PG2, 'jira:V-1'), ed('documents', DA2, 'jira:V-1'), ed('documents', DG2, 'jira:V-1'),
    ed('documents', DA, 'jira:V-1', 'declared'), ed('documents', DG, 'jira:V-1'), ed('relates', 'jira:V-2', 'jira:V-1'), ed('references', 'jira:V-9', 'jira:V-1'),
    ed('references', CA1, 'jira:V-2'), ed('references', CA2, 'jira:V-2'),
    ed('deployed_as', RA, RES, 'declared', { evidence: [{ kind: 'tag', ref: 'env=prod' }] }), ed('deployed_as', RA, RES3, 'declared', { evidence: [{ kind: 'tag', ref: 'env=prod' }, { kind: 'tag' }] }), ed('deployed_as', RA, GHOST_APP, 'inferred'),
    ed('pins', RA, 'nuget:Lib.A', 'inferred'),
    ed('owns', person(1), RA, 'declared', { evidence: [{ kind: 'codeowners', ref: 'CODEOWNERS:/src/' }], since: '2026-01-01T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z' }),
    ed('owns', person(2), RA, 'declared', { evidence: [] }), ed('owns', person(3), RA, 'declared', { evidence: [{ kind: 'codeowners' }] }),
    ed('supersedes', 'jira:GHOST-1', 'jira:GONE-5', 'declared'), ed('supersedes', 'jira:V-2', 'jira:OLD-9', 'declared'), ed('supersedes', 'jira:V-2', 'jira:OLD_9', 'declared'),
  ]],
];
const GONE_EDGE = `relates|jira:V-2|jira:V-1`;

const dirs: string[] = [];
let dir = '', handle: IndexHandle | undefined, damaged: IndexHandle | undefined;
after(() => { handle?.close(); damaged?.close(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hq-views-')); dirs.push(dir);
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  for (const [kind, rows] of ROWS) writeHistoryRows(dir, kind, rows as never, { seen: SEEN });
  writeHistoryRows(dir, 'edge', [], { seen: SEEN, gone: [GONE_EDGE] });
  buildIndex({ dir });
  handle = openIndex(path.join(dir, INDEX_FILE), { dir });
});
const db = (): IndexHandle => handle as IndexHandle;

/** A copy of the index in which the stored JSON of some rows has been overwritten: what a hand-edited or half-written index file looks like. */
function damagedDb(...sets: string[]): IndexHandle {
  const copy = path.join(dir, 'damaged.sqlite');
  fs.copyFileSync(path.join(dir, INDEX_FILE), copy);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const w = new DatabaseSync(copy);
  for (const s of sets) w.exec(s);
  w.close();
  damaged?.close();
  damaged = openIndex(copy, { dir });
  return damaged;
}

test('ticket: commits of one date are ordered by id; a repo that is not in the index keeps its id as its name; other edge types are not links', () => {
  const t = ticket(db(), 'V-1');
  assert.equal(t.found, true);
  assert.deepEqual(t.commits.recent.map((c) => [c.sha[0], c.repoName, c.confidence]), [['a', 'alpha', 'deterministic'], ['b', 'alpha', 'inferred'], ['c', null, 'declared'], ['d', null, 'deterministic']]);
  assert.deepEqual(t.commits.byRepo, { alpha: 2, [RG]: 1, [RG2]: 1 }, 'the repo that is known is named, the one that is not stays an id');
  assert.deepEqual(t.repos.map((r) => [r.name, r.state]), [['alpha', 'live'], [RG, 'unknown'], [RG2, 'unknown']]);
  assert.deepEqual(t.pullRequests.map((p) => [p.repoName, p.number, p.state, p.confidence]), [['alpha', 3, 'active', 'declared'], ['alpha', 4, 'active', 'deterministic'], [null, 5, 'abandoned', 'deterministic'], [null, 6, 'abandoned', 'deterministic']]);
  assert.deepEqual(t.docs.map((d) => [d.repoName, d.path, d.doc_kind, d.title]), [['alpha', 'docs/a.md', 'plan', 'Alpha plan'], ['alpha', 'docs/z.md', 'readme', 'Plan'], [null, 'b.md', 'spec', null], [null, 'c.md', 'spec', 'Plan']]);
  assert.equal(t.alsoIds.length, 1, 'the same key in another tracker is reported, not merged');
  assert.deepEqual(ticket(db(), 'V-1', { recent: 1 }).commits.recent.map((c) => c.sha[0]), ['a']);
  assert.equal(t.truncated, false);
});

test('ticket: linked tickets sort by project then number; a link to a key without a number or a ticket that is not loaded is still listed', () => {
  const t = ticket(db(), 'jira:V-1');
  assert.deepEqual(t.linkedTickets.map((l) => [l.key, l.type]), [['V-2', 'Blocks'], ['V-2', 'Relates'], ['V-9', 'Relates'], ['V-10', 'Relates'], ['W-1', 'Relates'], ['nonum', 'Relates']]);
  assert.deepEqual(t.linkedTickets.find((l) => l.key === 'V-2')?.status, 'Closed');
  assert.deepEqual(t.linkedTickets.find((l) => l.key === 'nonum'), { key: 'nonum', id: 'jira:nonum', type: 'Relates', direction: 'out', summary: null, status: null });
  assert.deepEqual(t.sprints.map((s) => [s.id, s.kind, s.label, s.state]), [['jira:50', 'sprint', 'Sprint 50', 'active'], ['jira:51', null, null, null]]);
  assert.deepEqual(t.decisions, [{ id: 'decision:v1', text: 'Keep V-1 small', status: 'accepted' }]);
  assert.deepEqual(t.pipelines.map((p) => p.name), ['build-alpha', 'listed', 'unrelated']);
});

test('ticket: resources of its repos, a deployment target that is not in the index is listed by id; a ticket with no references has empty lists', () => {
  const t = ticket(db(), 'V-1');
  assert.deepEqual(t.resources.map((r) => [r.id, r.name, r.env, r.confidence]), [[RES3, 'alpha-batch', 'prod', 'declared'], [RES, 'alpha-prod', 'prod', 'declared'], [GHOST_APP, GHOST_APP, null, 'inferred']].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  const none = ticket(db(), 'V-9');
  assert.deepEqual([none.found, none.commits.total, none.repos, none.docs, none.decisions, none.sprints], [true, 0, [], [], [], []]);
});

test('ticket: an old key finds the ticket that replaced it; an underscore in the key is not a wildcard; a replacement that was never loaded is not found', () => {
  const moved = ticket(db(), 'OLD_9');
  assert.deepEqual([moved.found, moved.id, moved.movedFrom], [true, 'jira:V-2', 'OLD_9']);
  assert.equal(ticket(db(), 'OLD%9').found, false, 'a percent sign matches only itself');
  assert.equal(ticket(db(), 'OLD\\9').found, false, 'so does a backslash');
  assert.deepEqual([ticket(db(), 'jira:OLD-9').movedFrom, ticket(db(), 'jira:OLD-9').id], ['jira:OLD-9', 'jira:V-2'], 'an id is matched by its key part');
  const ghost = ticket(db(), 'GONE-5');
  assert.deepEqual([ghost.found, ghost.id, ghost.key, ghost.item], [false, null, 'GONE-5', null]);
  assert.equal(ticket(db(), 'v-1').id, 'jira:V-1', 'a lower-case key is found by its upper-case spelling');
  assert.throws(() => ticket(db(), 'V-1', { recent: -1 }), QueryError);
});

test('ticket: a damaged index names the kind to rebuild instead of returning half an answer', () => {
  const bad = damagedDb("UPDATE h_work_item SET json = '{' WHERE id = 'jira:V-1'");
  assert.throws(() => ticket(bad, 'V-1'), /a work_item row of the index is not valid JSON \(run `plangraph maintain build`\)/);
});

test('repoView: contributors are cut to ten and the README to its length; a repo with no packages, contributors or README is still complete', () => {
  const a = repoView(db(), RA);
  assert.deepEqual([a.found, a.name, a.state, a.readmeChars], [true, 'alpha', 'live', 5]);
  assert.equal(((a.row as R).contributors as unknown[]).length, 10);
  assert.equal(a.row?.readme_text, undefined, 'the README text is not in the view');
  assert.deepEqual(a.packages, [{ ecosystem: 'nuget', name: 'Lib.A', spec: '1.0', scope: 'prod', file: 'a.csproj' }, { ecosystem: 'npm', name: 'b', spec: null, scope: null, file: null }]);
  const l = repoView(db(), RL);
  assert.deepEqual([l.found, l.readmeChars, l.packages, l.row?.contributors, l.pins, l.owners, l.docs, l.pipelines, l.deployments, l.tickets], [true, 0, [], [], [], [], [], [], [], []]);
  assert.deepEqual(l.commits, { total: 0, first: null, last: null, recent: [] });
  assert.deepEqual(l.pullRequests, { total: 0, byState: {} });
});

test('repoView: owners keep the pattern their edge cites (or null), docs and pipelines list their facts, tickets count the commits that name them', () => {
  const a = repoView(db(), RA);
  assert.deepEqual(a.owners.map((o) => [o.person, o.pattern]), [[person(1), '/src/'], [person(2), null], [person(3), null]]);
  assert.deepEqual([a.owners[0]?.edge.since, a.owners[0]?.edge.until, a.owners[1]?.edge.since], ['2026-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', null]);
  assert.deepEqual(a.pins.map((p) => p.package), ['nuget:Lib.A']);
  assert.deepEqual(a.docs, [{ id: DA, path: 'docs/a.md', doc_kind: 'plan', title: 'Alpha plan' }, { id: DA2, path: 'docs/z.md', doc_kind: 'readme', title: 'Plan' }]);
  assert.deepEqual(a.pipelines.map((p) => [p.name, p.yaml_path, p.deploys_to, p.lastRun]), [
    ['build-alpha', 'ci.yml', [], { id: 1, result: 'failed', finished: '2026-01-01T00:00:00.000Z' }], ['listed', null, [RES], null], ['unrelated', null, [], null]]);
  assert.deepEqual(a.pipelines.map((p) => p.runs), [[{ window_days: 30, total: 1 }], null, null]);
  assert.deepEqual(a.tickets.map((t) => [t.id, t.commits, t.summary]), [['jira:V-1', 2, 'First'], ['jira:V-2', 2, 'Summary of V-2']].sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
  assert.deepEqual(a.pullRequests, { total: 2, byState: { active: 2 } });
  assert.deepEqual(repoView(db(), RA, { tickets: 1 }).tickets.length, 1);
  assert.equal(repoView(db(), RA, { recent: 1 }).commits.recent.length, 1);
});

test('repoView: a name that two repos share lists both and answers none; the id answers', () => {
  const v = repoView(db(), 'dup');
  assert.deepEqual([v.found, v.id, v.name, v.candidates], [false, null, null, [RB, RC]]);
  assert.deepEqual([repoView(db(), RB).state, repoView(db(), RC).state], ['retired', 'live']);
  assert.deepEqual(repoView(db(), 'no-such-repo').candidates, []);
});

test('deployment: a declared edge plus a pipeline that names the app and a run that succeeded confirms; the newest successful run is the one cited', () => {
  const byName = deployment(db(), 'alpha', 'alpha-prod'), byId = deployment(db(), RA, RES);
  assert.deepEqual({ ...byId, repo: 'alpha', app: 'alpha-prod' }, byName, 'repo and app by name or by id give the same answer');
  assert.equal(byName.confidence, 'confirmed');
  assert.equal(byName.deployed, true);
  assert.deepEqual(byName.evidence.map((e) => [e.class, e.kind, e.source, e.detail]), [
    ['declared', 'tag', `deployed_as|${RA}|${RES}`, 'tag env=prod'],
    ['declared', 'pipeline-definition', 'alpha:ci.yml', 'appName: alpha-prod'],
    ['observed', 'pipeline-run', 'build-alpha run 3', 'succeeded 2026-01-05T00:00:00.000Z'],
    ['declared', 'pipeline-definition', 'alpha:listed', `deploys_to ${RES}`],
    ['inferred', 'name-match', 'alpha ~ alpha-prod', 'names share a stem'],
  ]);
});

test('deployment: declared without an observed run is declared and deployed; evidence without a reference reads as its kind alone', () => {
  const d = deployment(db(), 'alpha', 'alpha-batch');
  assert.deepEqual([d.confidence, d.deployed], ['declared', true]);
  assert.deepEqual(d.evidence.map((e) => e.detail), ['tag env=prod', 'tag', 'names share a stem']);
});

test('deployment: a shared name alone is inferred and not deployed, whichever name has more words; environment words are not a stem; unknown repo or app says nothing', () => {
  const short = deployment(db(), 'lonely', 'lonely-prod');
  assert.deepEqual([short.confidence, short.deployed, short.evidence.map((e) => e.kind)], ['inferred', false, ['name-match']]);
  assert.equal(deployment(db(), 'alpha-service', 'alpha-prod').confidence, 'inferred', 'the stem is the shorter name');
  assert.deepEqual(deployment(db(), 'alpha', 'prod').evidence, [], 'an app named only by environment words shares nothing');
  assert.equal(deployment(db(), 'alpha', 'prod').confidence, 'none');
  const unknown = deployment(db(), 'no-such-repo', 'alpha-prod');
  assert.deepEqual([unknown.known, unknown.confidence, unknown.evidence], [false, 'none', []]);
  assert.equal(deployment(db(), 'alpha', 'no-such-app').known, false);
  assert.equal(deployment(db(), 'dup', 'alpha-prod').known, false, 'an ambiguous repo name is not a repo');
});

test('select: null matches an absent value, a boolean matches its column, an explicit gone filter names the gone rows, no filter lists all', () => {
  assert.deepEqual(select(db(), 'work_item', { parent: null }).map((r) => r.id), ['jira:V-1', 'jira:V-10', 'jira:V-9', 'jira:W-1', 'other:V-1']);
  assert.deepEqual(select(db(), 'work_item', { parent: 'jira:V-1' }).map((r) => r.id), ['jira:V-2']);
  assert.deepEqual(select(db(), 'repo', { disabled: false }).map((r) => r.id), [RA, RS, RL, RC]);
  assert.deepEqual(select(db(), 'edge', { gone: SEEN, type: 'relates' }).map((r) => r.id), [GONE_EDGE]);
  assert.deepEqual(select(db(), 'edge', { gone: null, type: 'relates' }), [], 'live relates edges: none are left');
  assert.deepEqual(select(db(), 'work_item', {}, { orderBy: 'created', limit: 2 }).map((r) => r.id), ['jira:V-1', 'jira:V-10'], 'ties on the order column fall back to the id');
  assert.deepEqual(select(db(), 'sprint', {}, { includeGone: true }).map((r) => r.id), ['jira:50']);
  assert.deepEqual(select(db(), 'sprint').map((r) => r.id), ['jira:50']);
});

test('coverage: the last run of each source, open items by class, unreadable accounts and directories with and without a reason', () => {
  const c = coverage(db());
  assert.deepEqual(c.sources.map((s) => [s.source, s.started, s.mode, s.reconciled, s.errors, s.finished]), [
    ['git', '2026-01-01T00:00:00.000Z', 'full', true, 0, '2026-11-04T15:20:02.282Z'],
    ['jira', '2026-01-02T00:00:00.000Z', 'delta', null, 2, null]]);
  assert.equal(c.sources[1]?.counts, null);
  assert.deepEqual(c.openItems, { access: 2, gap: 1 });
  assert.deepEqual(c.accounts, { total: 3, unreadable: [{ id: 'azure:s1', name: 'Sub one', reason: 'no access' }, { id: 'azure:s2', name: 'Sub two', reason: null }] });
  assert.deepEqual(c.directories, { total: 1, unreadable: [{ id: 'entra:dir9', name: 'Dir nine', reason: null }] });
  assert.deepEqual(c.repos, { total: 5, retired: 1 });
  assert.equal(Object.values(c.edges.byConfidence).reduce((a, b) => a + b, 0), c.edges.total);
  assert.equal(c.edges.total, (ROWS.find(([k]) => k === 'edge')?.[1].length as number) - 1, 'the gone edge is not counted');
});
