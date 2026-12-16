// The seven acceptance questions of the acme fixture (test/fixtures/acme/expected.json), answered through lib/history/query.ts over a graph that the real source adapters
// (Jira, Azure DevOps, git, docs, Azure, Entra) filled from the fixtures through the real history sink. Each test composes the answer from the query functions and compares it
// with the expected answer; what the loaded graph cannot answer is asserted too, so the gap is a test and not a comment: when an adapter starts to record it, that assertion fails and says to extend the answer.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { coverage, deployment, find, impact, repoView, select, ticket, trace } from '../lib/history/query.ts';
import { acmeIndexFile, loadAcmeGraph } from './helpers/history-acme-graph.ts';
import type { AcmeGraph } from './helpers/history-acme-graph.ts';

type O = Record<string, any>;
const expected = JSON.parse(fs.readFileSync(new URL('./fixtures/acme/expected.json', import.meta.url), 'utf8')) as O;
let graph: AcmeGraph, db: IndexHandle;
before(async () => { graph = await loadAcmeGraph(); db = openIndex(acmeIndexFile(graph.dir), { dir: graph.dir }); });
after(() => { db?.close(); graph?.cleanup(); });

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const REPO = (name: string): string => `azure-devops/acme/platform/${name}`;
const SUB = (id: string): string => `azure:${id}`;

test('the graph holds every source: tickets, repos, pull requests, pipelines, resources, directories, documents and edges of every confidence class', () => {
  const c = coverage(db);
  const rows = Object.fromEntries(c.kinds.map((k) => [k.kind, k.rows]));
  assert.ok(rows.work_item! >= 55 && rows.work_item_detail === rows.work_item, JSON.stringify(rows));
  assert.deepEqual([rows.repo, rows.pull_request, rows.pipeline, rows.directory, rows.doc], [4, 11, 4, 5, 10]);
  assert.ok(rows.resource! >= 15 && rows.app_registration === 16 && rows.commit_ref! > 50);
  assert.deepEqual(Object.keys(c.edges.byConfidence).sort(), ['declared', 'deterministic']);
  assert.ok(c.edges.total > 250);
  assert.deepEqual(c.repos, { total: 4, retired: 1 });
  assert.deepEqual(c.accounts.unreadable.map((a) => [a.id, a.reason]), [[SUB('e6a859a0-c15a-4d32-a739-030dfc71b1e2'), 'AuthorizationFailed, needs Reader']]);
});

// ---------------------------------------------------------------------------------------------------------------- q1
test('q1: repos that pin acme.Services.Encryption, with version, framework and live or retired state (the other branches are not answerable)', () => {
  const pkg = find(db, 'acme.Services.Encryption', { kinds: ['package'] }).hits[0];
  assert.equal(pkg?.id, 'nuget:acme.Services.Encryption');
  assert.equal(pkg?.rank, 'id');
  const t = trace(db, pkg!.id, { direction: 'in', types: ['pins'], depth: 1 });
  const got = t.edges.map((e) => {
    const v = repoView(db, e.from), pin = v.pins.find((p) => p.package === pkg!.id)!;
    return { repo: v.name, version: /@(.+)$/.exec(pin.edge.evidence[0]?.ref ?? '')?.[1], framework: (v.row as O).build.frameworks[0], state: t.nodes.find((n) => n.id === e.from)?.state === 'retired' ? 'retired' : 'live' };
  }).sort((a, b) => cmp(a.repo as string, b.repo as string));
  assert.deepEqual(got, expected.q1.answer.map((a: O) => ({ repo: a.repo, version: a.version, framework: a.framework, state: a.state })));
  assert.ok(t.edges.every((e) => e.confidence === 'declared' && e.evidence.length > 0), 'a pin is declared by a manifest and cites it');
  // not answerable: the git source reads the default branch only, so no other branch pins anything
  assert.ok(expected.q1.answer[0].otherBranches.length > 0);
  assert.equal(select(db, 'repo', {}).every((r) => !JSON.stringify(r).includes('feature/ACME-5-encryption-v3')), true);
});

// ---------------------------------------------------------------------------------------------------------------- q2
test('q2: production function apps on dotnet 6 with their executions in 30 days; the unreadable subscription is a coverage gap (90 days and the in-process model are not answerable)', () => {
  const apps = select(db, 'resource', { env: 'prod', type: 'Microsoft.Web/sites' }).filter((r) => r.resource_kind === 'functionapp' && (r.runtime as O)?.stack === 'dotnet' && String((r.runtime as O).version).startsWith('6'));
  const got = apps.map((r) => ({ app: r.name, subscriptionId: r.account, functions: [...(r.functions as string[])].sort(), executions30d: (r.metrics as O).executions_30d }));
  assert.deepEqual(got, expected.q2.answer.map((a: O) => ({ app: a.app, subscriptionId: a.subscriptionId, functions: [...a.functions].sort(), executions30d: a.executions30d })));
  assert.ok(apps.every((r) => (r.metrics as O).window_days === 30 && (r.metrics as O).executions_90d === undefined), 'Azure Monitor keeps about 31 days: no 90-day count exists');
  assert.ok(apps.every((r) => (r.runtime as O).model === undefined), 'the hosting model (in-process or isolated) is not recorded');
  const gaps = coverage(db).accounts.unreadable.map((a) => [a.id.slice('azure:'.length), a.reason?.split(',')[0]]);
  assert.deepEqual(gaps, expected.q2.coverageGaps.map((g: O) => [g.subscriptionId, g.error]), 'the subscription id and the error; the display name of an unreadable subscription is not recorded');
});

// ---------------------------------------------------------------------------------------------------------------- q3
test('q3: what is connected to ACME-5 and WEB-3', () => {
  const got = ['ACME-5', 'WEB-3'].map((key) => {
    const t = ticket(db, key);
    return {
      key, summary: t.item?.summary, status: t.item?.status, commentsCount: (t.item as O).counts.comments,
      pullRequests: t.pullRequests.map((p) => ({ id: p.number, repo: p.repoName, status: p.state, title: p.title })).sort((a, b) => a.id - b.id),
      commitsByRepo: t.commits.byRepo, repos: t.repos.map((r) => r.name),
      decisions: t.docs.filter((d) => d.doc_kind === 'adr' || d.doc_kind === 'plan').map((d) => ({ repo: d.repoName, path: d.path, kind: d.doc_kind, title: d.title })),
      linkedTickets: t.linkedTickets.map((l) => l.key),
    };
  });
  assert.deepEqual(got, expected.q3.answer.map((a: O) => ({ key: a.key, summary: a.summary, status: a.status, commentsCount: a.commentsCount, pullRequests: a.pullRequests, commitsByRepo: a.commitsByRepo, repos: a.repos, decisions: a.decisions, linkedTickets: a.linkedTickets })));
  assert.equal(((ticket(db, 'ACME-5').detail as O).comments as unknown[]).length, 6, 'the comments come with the ticket');
});

// ---------------------------------------------------------------------------------------------------------------- q4
test('q4: is repo acme-api deployed as app prod-acme-api (declared by the resource tag and a shared name; the pipeline file and the run are not in this load)', () => {
  const d = deployment(db, 'acme-api', 'prod-acme-api'), want = expected.q4.answer;
  assert.equal(d.deployed, want.deployed);
  const mine = d.evidence.map((e) => `${e.class}:${e.kind}`);
  assert.deepEqual(mine, ['declared:tag', 'inferred:name-match']);
  assert.deepEqual(d.evidence.map((e) => e.detail), ['tag repo=acme-api', 'names share a stem']);
  for (const e of d.evidence) assert.ok(want.evidence.some((w: O) => w.class === e.class && w.detail === e.detail), `${e.kind} is in the expected evidence`);
  assert.equal(d.confidence, 'declared', 'expected is confirmed: it also counts the repo file azure-pipelines.yml and a run of the deploy pipeline, and the fixture serves the pipeline file of acme-batch only');
  const control = deployment(db, 'acme-web', 'prod-acme-api');
  assert.deepEqual({ repo: 'acme-web', app: control.app, deployed: control.deployed, confidence: control.confidence, evidence: control.evidence }, expected.q4.control);
});

test('q4 mechanism: a pipeline file that names the app and a successful run of it make the answer confirmed (acme-batch deployed as prod-acme-jobs)', () => {
  const d = deployment(db, 'acme-batch', 'prod-acme-jobs');
  assert.deepEqual(d.evidence.map((e) => `${e.class}:${e.kind}`), ['declared:tag', 'declared:pipeline-definition', 'observed:pipeline-run', 'inferred:name-match'].filter((x) => d.evidence.some((e) => `${e.class}:${e.kind}` === x)));
  assert.equal(d.confidence, 'confirmed');
});

// ---------------------------------------------------------------------------------------------------------------- q5
test("q5: tickets that mention 'encryption' in text or comments, and who is assigned", () => {
  const hits = find(db, 'encryption', { kinds: ['work_item'], limit: 100 }).hits;
  const got = hits.map((h) => ({ key: String(h.id).slice('jira:'.length), summary: h.label, where: h.where })).sort((a, b) => cmp(a.key.replace(/\d+$/, ''), b.key.replace(/\d+$/, '')) || Number(a.key.match(/\d+$/)) - Number(b.key.match(/\d+$/)));
  const assignee = (key: string): string | null => (ticket(db, key).item?.assignee as string | undefined) ?? null;
  assert.deepEqual(got.map((g) => g.key), expected.q5.answer.map((a: O) => a.key));
  for (const w of expected.q5.answer as O[]) {
    const g = got.find((x) => x.key === w.key)!;
    assert.equal(g.summary, w.summary, w.key);
    assert.deepEqual(g.where, [...w.where].sort(), `${w.key}: where`);
    assert.equal(assignee(w.key), w.assignee === null ? null : `person:${slug(w.assignee)}`, `${w.key}: assignee (the person id; the display name needs person rows, which come from the identity pass, not from an adapter)`);
  }
  assert.ok(hits.every((h) => h.rank === 'label' || h.rank === 'text'));
});

// ---------------------------------------------------------------------------------------------------------------- q6
test('q6: sign-in directory, API app, client apps with their roles and user flows per brand (which directories the acme API uses, and the match with deployed settings, are not answerable)', () => {
  const brands = (expected.q6.answer as O[]).map((a) => a.brand as string);
  const got = brands.map((brand) => {
    const dir = select(db, 'directory', { brand, env: 'prod' })[0]!;
    const inDir = trace(db, dir.id as string, { direction: 'in', types: ['in'], depth: 1 }).nodes.filter((n) => n.kind === 'app_registration' || n.kind === 'user_flow');
    const apps = select(db, 'app_registration', {}, { limit: 100 }).filter((a) => inDir.some((n) => n.id === a.id));
    const api = apps.find((a) => a.role === 'api')!;
    const clients = apps.filter((a) => a.role !== 'api' && ((a.x as O)['entra.requested_resources'] as O[] | undefined)?.some((r) => r.resource_app_id === api.client_id));
    return {
      brand, directoryId: dir.tenant_id, directoryName: dir.name, apiApp: { appId: api.client_id, displayName: api.display_name },
      clientApps: clients.map((a) => ({ appId: a.client_id, displayName: a.display_name, role: a.role })).sort((a, b) => cmp(a.displayName as string, b.displayName as string)),
      userFlows: inDir.filter((n) => n.kind === 'user_flow').map((n) => n.label).sort(),
    };
  });
  assert.deepEqual(got, (expected.q6.answer as O[]).map((a) => ({ brand: a.brand, directoryId: a.directoryId, directoryName: a.directoryName, apiApp: a.apiApp, clientApps: a.clientApps, userFlows: a.userFlows })));
  // not answerable: no edge or row says that the acme API uses these two directories (its settings file is never read), and the deployed setting values are never read
  assert.equal(find(db, 'acme-retail', { kinds: ['repo', 'pipeline', 'resource'] }).hits.length, 0);
  assert.equal(select(db, 'directory', {}).length, 5, 'five directories exist; only the repo configuration says which two the API uses');
});

// ---------------------------------------------------------------------------------------------------------------- q7
test('q7: the recorded state of the production Encryption__Mode setting is not in the graph: no source records a setting value', () => {
  assert.equal(expected.q7.answer.setting, 'Encryption__Mode');
  assert.deepEqual(find(db, 'Encryption__Mode').hits, []);
  const app = select(db, 'resource', { name: 'prod-acme-api' })[0]!;
  assert.ok(!JSON.stringify(app).includes(expected.q7.answer.value) && !JSON.stringify(app).includes('Encryption'), 'the resource row holds no setting name or value');
});

// ---------------------------------------------------------------------------------------------------------------- trace and impact on the acme graph
test('trace of ACME-5: the pull requests, commits and documents around it, every edge with its confidence class and evidence', () => {
  const t = trace(db, 'jira:ACME-5', { depth: 1, types: ['references', 'documents'] });
  assert.deepEqual(t.nodes.filter((n) => n.kind === 'pull_request').map((n) => n.id), [`${REPO('acme-api')}#7`, `${REPO('acme-web')}#6`]);
  assert.equal(t.nodes.filter((n) => n.kind === 'commit_ref').length, 9);
  assert.equal(t.nodes.filter((n) => n.kind === 'doc').length, 3);
  assert.ok(t.edges.every((e) => e.evidence.length > 0 && ['declared', 'deterministic'].includes(e.confidence) && e.gone === null));
  assert.deepEqual(trace(db, 'jira:ACME-5', { depth: 1, types: ['references', 'documents'] }), t);
});

test('impact of the production app: its repo, the repo\'s pipelines, pull requests and commits, and the tickets those commits reference; of the package: the repos and apps that depend on it', () => {
  const app = select(db, 'resource', { name: 'prod-acme-api' })[0]!, up = impact(db, app.id as string, { side: 'upstream', depth: 4 });
  assert.ok(up.nodes.some((n) => n.id === REPO('acme-api') && n.depth === 1 && n.path[0]?.via === 'edge:deployed_as'));
  assert.ok(up.nodes.some((n) => n.kind === 'pull_request' && n.id.startsWith(REPO('acme-api'))));
  assert.equal(up.nodes.find((n) => n.id === 'jira:ACME-5')?.path.at(-1)?.via, 'edge:references');
  assert.ok(up.nodes.some((n) => n.kind === 'package' && n.id === 'nuget:acme.Services.Encryption'));
  const down = impact(db, 'nuget:acme.Services.Encryption', { side: 'downstream', depth: 3 });
  assert.deepEqual(down.nodes.filter((n) => n.kind === 'repo').map((n) => n.id), [REPO('acme-api'), REPO('acme-batch'), REPO('acme-classic-portal')]);
  assert.deepEqual(down.nodes.filter((n) => n.kind === 'resource' && n.path.length === 2).map((n) => n.label), ['prod-acme-jobs', 'prod-acme-api', 'qa-acme-api'].sort());
  assert.equal(repoView(db, 'acme-api').state, 'live');
});
