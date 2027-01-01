// The Azure DevOps source end to end against the acme fixture answered through the real read-only client: plan, project and pull request loads,
// row shapes, edges, incremental loads, reconciliation (gone) and the rule that a partial load never deletes. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoSource } from '../lib/sources/ado/index.ts';
import { AzError } from '../lib/fetch/az.ts';
import type { AdoOptions } from '../lib/sources/ado/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { ASOF, ORG, PROJECT, adoWorld, ctxFor } from './helpers/ado-world.ts';
import type { World } from './helpers/ado-world.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import type { IdentityObservation } from '../lib/sources/port.ts';

const REPO = (n: string): string => `azure-devops/${ORG}/${PROJECT}/${n}`;
const make = (w: World, extra: Partial<AdoOptions> = {}) => adoSource({ org: ORG, get: w.get, ...extra });
const allValid = (sink: MemorySink): void => { for (const k of sink.kinds()) for (const r of sink.rows(k)) assert.equal(validateRow(k, r, { draft: true }), null, `${k} ${r.id}`); };
const seed = async (sink: MemorySink, kind: string, id: string): Promise<void> => { await sink.put(kind, [{ v: 1, kind, id, src: { system: 'azure-devops' } }], { seen: ASOF, source: 'ado', unit: 'seed', complete: false }); };

test('plan: one unit per project and one per readable repository; the disabled repository has no pull request unit; projects can be limited', async () => {
  const w = adoWorld();
  const units = await make(w).plan(ctxFor());
  assert.deepEqual(units.map((u) => u.id), ['project:platform', 'prs:platform/acme-api', 'prs:platform/acme-batch', 'prs:platform/acme-web']);
  assert.deepEqual((await make(w, { projects: ['nothing'] }).plan(ctxFor())).map((u) => u.id), []);
  assert.equal(make(w).id, 'ado');
  assert.deepEqual([...make(w).kinds], ['project', 'repo', 'pipeline', 'pipeline_run', 'pull_request', 'edge']);
});

test('project load: project, repositories (disabled flag, branches, policies, pipelines), pipelines (repo, yaml, triggers, runs); every draft validates; the count reconciles', async () => {
  const w = adoWorld(), sink = memorySink();
  const run = await make(w).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual([run.errors, run.excluded, run.openItems], [[], [], []]);
  assert.equal(run.complete, true);
  assert.equal(run.expected, 9);
  assert.equal(run.fetched, 9);
  assert.deepEqual(sink.kinds(), ['pipeline', 'pipeline_run', 'project', 'repo']);
  allValid(sink);
  assert.deepEqual(sink.rows('project').map((r) => r.id), ['azure-devops:acme/platform']);
  const repos = sink.rows('repo');
  assert.deepEqual(repos.map((r) => r.id), ['api', 'batch', 'classic-portal', 'web'].map((n) => REPO(`acme-${n}`)));
  assert.deepEqual(repos.map((r) => r.disabled), [false, false, true, false]);
  const api = repos.find((r) => r.id === REPO('acme-api'))!;
  assert.equal(api.default_branch, 'main');
  assert.deepEqual(api.branches, { count: 2, stale_90d: 1, protected: ['main'] });
  assert.deepEqual(api.pipelines, ['azure-devops:acme/platform/pipeline/1', 'azure-devops:acme/platform/pipeline/2']);
  assert.equal((api.last_commit as any).sha, 'acme-api-head');
  assert.deepEqual((api.policies as any).items.map((p: any) => [p.id, p.scope, p.ref]), [[36, 'repo', 'main'], [37, 'project', 'release']]);
  assert.equal(repos.find((r) => r.id === REPO('acme-classic-portal'))!.branches, undefined, 'a disabled repository has no branch statistics');
  assert.equal(w.calls.some((u) => /acme-classic-portal|6a51b71e/.test(u) && /stats/.test(u)), false);

  const pl = Object.fromEntries(sink.rows('pipeline').map((r) => [String(r.id).split('/').pop(), r]));
  assert.deepEqual(Object.keys(pl), ['1', '2', '3', '4']);
  assert.equal(pl['2']!.repo, REPO('acme-api'));
  assert.equal(pl['2']!.yaml_path, 'azure-pipelines.yml');
  assert.deepEqual(pl['2']!.triggers, ['continuousIntegration:+refs/heads/main', 'schedule:02:30 +refs/heads/main']);
  assert.deepEqual(pl['2']!.runs, [{ window_days: 30, total: 2, succeeded: 2, failed: 0, last_run: '2026-06-03T09:09:00.000Z', last_result: 'succeeded' }, { window_days: 90, total: 5, succeeded: 4, failed: 1, last_run: '2026-06-03T09:09:00.000Z', last_result: 'succeeded' }]);
  assert.equal((pl['2']!.x as any)['ado.success_rate_90d'], 0.8);
  assert.equal((pl['2']!.recent_runs as any[]).length, 5);
  assert.equal((pl['2']!.recent_runs as any[])[0].finished, '2026-06-03T09:09:00.000Z');
  assert.equal(pl['1']!.definition, undefined, 'the file was not served: no text, no error');
  assert.match(String(pl['4']!.definition), /appName: prod-acme-jobs/);
  assert.equal(JSON.stringify(sink.rows('pipeline')).includes('must-never-be-stored'), false, 'definition variables are never read into rows');
});

test('project load never asks for a secret-bearing endpoint, only GETs under the organization', async () => {
  const w = adoWorld();
  const a = make(w);
  await a.plan(ctxFor());
  for (const u of ['project:platform', 'prs:platform/acme-api', 'prs:platform/acme-web']) await a.load({ id: u, label: u }, memorySink(), ctxFor());
  assert.ok(w.calls.length > 30);
  for (const u of w.calls) {
    assert.match(u, /^https:\/\/dev\.azure\.com\/acme\//);
    assert.doesNotMatch(u, /variablegroups|serviceendpoint|securefiles|_apis\/tokens|password|secret/i);
    assert.match(u, /api-version=7\.1/);
  }
});

test('the repository gone from the source is marked gone on a complete load, never on a partial one', async () => {
  const w = adoWorld(), sink = memorySink();
  await seed(sink, 'repo', REPO('acme-removed'));
  await seed(sink, 'pipeline', 'azure-devops:acme/platform/pipeline/99');
  await seed(sink, 'repo', 'azure-devops/acme/other-project/keep');
  const run = await make(w).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.equal(run.complete, true);
  assert.deepEqual(sink.gone('repo'), [REPO('acme-removed')]);
  assert.deepEqual(sink.gone('pipeline'), ['azure-devops:acme/platform/pipeline/99']);

  const w2 = adoWorld(), sink2 = memorySink();
  await seed(sink2, 'repo', REPO('acme-removed'));
  w2.fail(/build\/builds/, 500);
  const partial = await make(w2).load({ id: 'project:platform', label: 'x' }, sink2, ctxFor());
  assert.equal(partial.complete, false);
  assert.equal(partial.errors.length, 1);
  assert.deepEqual(sink2.gone('repo'), []);
  assert.ok(sink2.batches.filter((b) => b.kind === 'repo').every((b) => b.complete === false));
  assert.equal(partial.watermark, undefined);
  const noRuns = sink2.rows('pipeline')[0]!;
  assert.equal(noRuns.runs, undefined, 'builds failed: no run summary rather than a wrong one');
});

test('unreadable endpoints become access open items, never a crash; what is readable is still loaded', async () => {
  const w = adoWorld(), sink = memorySink();
  w.fail(/_apis\/pipelines/, 403);
  w.fail(/policy\/configurations/, 401);
  const run = await make(w).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.openItems.map((i) => [i.class, i.subject, i.needs]), [
    ['access', 'azure-devops:acme/platform', 'Read access to builds and pipelines of the project'],
    ['access', 'azure-devops:acme/platform', 'Read access to the policy configurations of the project'],
  ]);
  assert.match(run.openItems[0]!.text, /403/);
  assert.match(run.openItems[1]!.text, /401/);
  assert.equal(run.complete, false);
  assert.equal(sink.rows('repo').length, 4);
  assert.equal(sink.rows('pipeline').length, 0);
  assert.equal(sink.rows('repo')[0]!.policies, undefined);
  allValid(sink);
});

test('an unreadable organization: plan returns one denied unit whose load is an access open item', async () => {
  const w = adoWorld();
  w.fail(/_apis\/projects/, 403);
  const a = make(w);
  const units = await a.plan(ctxFor());
  assert.equal(units.length, 1);
  const run = await a.load(units[0]!, memorySink(), ctxFor());
  assert.equal(run.openItems.length, 1);
  assert.equal(run.openItems[0]!.class, 'access');
  assert.equal(run.openItems[0]!.subject, 'azure-devops:acme');
  assert.match(run.openItems[0]!.text, /403/);
  assert.equal(run.complete, false);
  assert.equal(run.fetched, 0);
});

test('an unknown unit and an invalid draft are reported, not thrown: the invalid one is excluded and blocks gone-marking', async () => {
  const w = adoWorld(), sink = memorySink();
  const bad = await make(w).load({ id: 'weird', label: 'x' }, sink, ctxFor());
  assert.deepEqual(bad.errors, ['weird: not a unit of this source']);
  w.override((u) => (u.pathname.endsWith('/platform/_apis/git/repositories') ? { count: 1, value: [{ id: 'g-1', isDisabled: false }] } : undefined));
  await seed(sink, 'repo', REPO('acme-gone'));
  const run = await make(w).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual(run.excluded, ['repo: an item without the fields a row needs']);
  assert.equal(run.expected, 6);
  assert.equal(run.fetched, 5);
  assert.equal(run.complete, false);
  assert.deepEqual(sink.gone('repo'), []);
});

test('pull request load (full): rows, threads, reviewers, work item edges deterministic, commit edges; identities observed', async () => {
  const w = adoWorld(), sink = memorySink(), seen: IdentityObservation[] = [];
  const run = await make(w).load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor(seen));
  assert.deepEqual([run.errors, run.excluded, run.openItems], [[], [], []]);
  assert.equal(run.mode, 'full');
  assert.equal(run.complete, true);
  assert.equal(run.expected, 7);
  assert.equal(run.fetched, 7);
  allValid(sink);
  const prs = sink.rows('pull_request');
  assert.deepEqual(prs.map((p) => p.id), [1, 10, 2, 3, 4, 5, 7].map((n) => `${REPO('acme-api')}#${n}`));
  const p2 = prs.find((p) => p.id.endsWith('#2'))!;
  assert.equal(p2.state, 'completed');
  assert.equal(p2.author, 'person:ben-okafor');
  assert.equal(p2.source_branch, 'feature/ACME-12-export-at-rest');
  assert.equal(p2.target_branch, 'main');
  assert.equal(p2.closed, '2026-03-23T09:00:00.000Z');
  assert.equal((p2.reviewers as any[]).length, 2);
  assert.ok((p2.comment_count as number) >= 2);
  assert.ok((p2.threads as any[]).length >= 1);
  assert.deepEqual(p2.work_items, ['jira:ACME-12']);
  const p7 = prs.find((p) => p.id.endsWith('#7'))!;
  assert.equal(p7.state, 'active');
  assert.equal(p7.closed, undefined);
  assert.deepEqual(p7.work_items, ['jira:ACME-5', 'jira:ACME-7']);
  assert.equal((p7.x as any)['ado.is_draft'], true);
  const edges = sink.rows('edge');
  const wi = edges.filter((e) => e.type === 'references' && String(e.to).startsWith('jira:'));
  assert.ok(wi.length >= 8);
  assert.equal(wi.find((e) => e.id === `references|${REPO('acme-api')}#7|jira:ACME-7`)!.confidence, 'deterministic');
  assert.ok(wi.every((e) => e.confidence === 'deterministic'), 'every acme link is an explicit link');
  const commits = edges.filter((e) => String(e.to).startsWith(`${REPO('acme-api')}@`));
  assert.equal(commits.length, 7);
  assert.ok(commits.every((e) => String(e.from).startsWith(`${REPO('acme-api')}#`)));
  assert.deepEqual(new Set(seen.map((o) => o.system)), new Set(['tracker']));
  assert.ok(seen.some((o) => o.name === 'Ana Torres' && o.email === 'ana.torres@acme.example'));
  const pr6 = await make(w).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  assert.equal(pr6.fetched, 3);
  const web6 = sink.rows('pull_request').find((p) => p.id === `${REPO('acme-web')}#6`)!;
  assert.deepEqual(web6.work_items, ['jira:ACME-5', 'jira:WEB-3']);
});

test('two loads give identical drafts (determinism)', async () => {
  const run = async (): Promise<string> => {
    const sink = memorySink(), a = make(adoWorld());
    for (const u of ['project:platform', 'prs:platform/acme-api', 'prs:platform/acme-web', 'prs:platform/acme-batch']) await a.load({ id: u, label: u }, sink, ctxFor());
    return JSON.stringify(sink.kinds().map((k) => sink.rows(k)));
  };
  assert.equal(await run(), await run());
});

test('incremental pull request load: open pull requests plus those closed since the watermark; never marks gone; watermark advances with an overlap', async () => {
  const w = adoWorld(), sink = memorySink();
  await seed(sink, 'pull_request', `${REPO('acme-api')}#999`);
  const a = make(w, { watermark: (id) => (id === 'prs:platform/acme-api' ? '2026-04-10T00:00:00.000Z' : undefined) });
  const run = await a.load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor());
  assert.equal(run.mode, 'delta');
  assert.deepEqual(sink.rows('pull_request').filter((p) => !p.title === false).map((p) => p.id.split('#')[1]), ['10', '4', '7']);
  assert.equal(run.complete, true);
  assert.equal(run.watermark, '2026-06-14T23:00:00.000Z');
  assert.deepEqual(sink.gone('pull_request'), []);
  assert.ok(sink.batches.filter((b) => b.kind === 'pull_request' || b.kind === 'edge').every((b) => b.complete === false));
  assert.ok(w.calls.some((u) => /searchCriteria\.status=active/.test(u)));
  assert.ok(w.calls.some((u) => /searchCriteria\.status=completed/.test(u) && /searchCriteria\.queryTimeRangeType=closed/.test(u) && /minTime=2026-04-10T00%3A00%3A00\.000Z/.test(u)));
  // a full load ignores the watermark and does mark the missing one gone
  const full = await make(adoWorld(), { watermark: () => '2026-04-10T00:00:00.000Z', full: true }).load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor());
  assert.equal(full.mode, 'full');
  assert.deepEqual(sink.gone('pull_request'), [`${REPO('acme-api')}#999`]);
});

test('a failing detail request keeps the pull request rows, records the error and blocks gone-marking', async () => {
  const w = adoWorld(), sink = memorySink();
  await seed(sink, 'pull_request', `${REPO('acme-api')}#999`);
  w.fail(/pullrequests\/3\/threads/, 500);
  const run = await make(w).load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor());
  assert.equal(run.complete, false);
  assert.equal(run.errors.length, 1);
  assert.match(run.errors[0]!, /pull request threads/);
  assert.equal(sink.rows('pull_request').length, 8, 'the seed plus the seven read');
  assert.deepEqual(sink.gone('pull_request'), []);
  assert.equal(run.watermark, undefined);
});

test('unreadable pull requests (403) and threads (403): one open item each, no crash, nothing deleted', async () => {
  const w = adoWorld(), sink = memorySink();
  await seed(sink, 'pull_request', `${REPO('acme-web')}#999`);
  w.fail(/repositories\/[^/]+\/pullrequests\?/, 403);
  const run = await make(w).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  assert.deepEqual(run.openItems.map((i) => [i.class, i.subject]), [['access', REPO('acme-web')]]);
  assert.equal(run.complete, false);
  assert.deepEqual(sink.gone('pull_request'), []);
  const w2 = adoWorld();
  w2.fail(/\/threads/, 403);
  const run2 = await make(w2).load({ id: 'prs:platform/acme-web', label: 'x' }, memorySink(), ctxFor());
  assert.equal(run2.openItems.length, 3, 'one per pull request: the subject is the pull request');
  assert.ok(run2.openItems.every((i) => i.class === 'access' && i.subject.startsWith(`${REPO('acme-web')}#`)));
  assert.equal(run2.fetched, 3);
});

test('a disabled repository: no pull request request at all, no error', async () => {
  const w = adoWorld();
  const run = await make(w).load({ id: 'prs:platform/acme-classic-portal', label: 'x' }, memorySink(), ctxFor());
  assert.deepEqual([run.errors, run.openItems, run.fetched], [[], [], 0]);
  assert.equal(w.calls.some((u) => /pullrequests/.test(u)), false);
  const missing = await make(adoWorld()).load({ id: 'prs:platform/nope', label: 'x' }, memorySink(), ctxFor());
  assert.match(missing.errors[0]!, /not in the project's list/);
});

test('paging: a repository with more than one page of pull requests is read to the end ($skip)', async () => {
  const extra = Array.from({ length: 1005 }, (_, i) => ({ repository: { name: 'acme-web' }, pullRequestId: 100 + i, status: 'completed', createdBy: { displayName: 'Ana Torres', uniqueName: 'ana.torres@acme.example' }, creationDate: '2026-05-01T09:00:00.000Z', closeDate: '2026-05-02T09:00:00.000Z', title: `chore ${i}`, sourceRefName: 'refs/heads/chore', targetRefName: 'refs/heads/main', reviewers: [] }));
  const w = adoWorld({ extraPrs: extra }), sink = memorySink();
  const run = await make(w).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  assert.equal(run.expected, 1008);
  assert.equal(run.fetched, 1008);
  assert.equal(run.complete, true);
  assert.ok(w.calls.some((u) => /%24skip=1000|\$skip=1000/.test(u)));
});

test('caps: a long description and many comments are bounded and say so', async () => {
  const w = adoWorld(), sink = memorySink();
  w.override((u) => (/pullrequests\/6\/threads$/.test(u.pathname) ? { count: 2, value: Array.from({ length: 4 }, (_, i) => ({ id: i + 1, status: 'active', comments: [{ id: 1, content: 'y'.repeat(9000), commentType: 'text', author: { displayName: 'Ana' } }] })) } : undefined));
  await make(w, { caps: { threads: 2, commentChars: 100 } }).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  const p = sink.rows('pull_request').find((r) => r.id.endsWith('#6'))!;
  assert.equal((p.threads as any[]).length, 2);
  assert.equal((p.comment_count as number), 4);
  assert.equal((p.threads as any[])[0].comments[0].body.length, 100);
  assert.equal((p.x as any)['ado.threads_truncated'], true);
});

test('every kind of cut of a pull request is reported by number, from the rows on record, so a delta load still names the older ones', async () => {
  const w = adoWorld(), sink = memorySink();
  const comment = (id: number, content: string): object => ({ id, content, commentType: 'text', author: { displayName: 'Ana' } });
  w.override((u) => (/pullrequests\/6\/threads$/.test(u.pathname) ? { count: 3, value: Array.from({ length: 3 }, (_, i) => ({ id: i + 1, status: 'active', comments: [comment(1, 'y'.repeat(200)), comment(2, 'short'), comment(3, 'short')] })) } : undefined));
  w.override((u) => (/pullrequests\/6\/commits$/.test(u.pathname) ? { count: 2, value: [{ commitId: 'a'.repeat(40) }, { commitId: 'b'.repeat(40) }] } : undefined));
  const caps = { threads: 2, commentsPerThread: 2, commentChars: 100, commitsPerPr: 1, descriptionChars: 5 };
  const first = await make(w, { caps }).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  const item = first.openItems.find((o) => o.subject === `pr-cuts:${REPO('acme-web')}`)!;
  assert.equal(item.class, 'limit');
  assert.match(item.text, /threads past the first 2 left out \(1\): #6 \(4 of 9 comments kept\)/);
  assert.match(item.text, /comments past the first 2 of a thread left out \(1\): #6/);
  assert.match(item.text, /comment text cut at 100 characters \(1\): #6/);
  assert.match(item.text, /commits past the first 1 left out/);
  assert.match(item.text, /description cut at 5 characters/);
  const later = await make(adoWorld(), { caps, watermark: () => '2030-01-01T00:00:00.000Z' }).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  assert.match(later.openItems.find((o) => o.subject === item.subject)!.text, /threads past the first 2 left out \(1\): #6/);
});

test('options: a bad organization name is refused at construction; branch statistics and definitions can be switched off', async () => {
  const w = adoWorld();
  assert.throws(() => adoSource({ org: '../x', get: w.get }), /organization name/);
  const sink = memorySink();
  await make(w, { branchStats: false, definitions: false }).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.equal(w.calls.some((u) => /stats\/branches|\/items\?/.test(u)), false);
  assert.ok(sink.rows('repo').every((r) => r.branches === undefined));
  assert.ok(sink.rows('pipeline').every((r) => r.definition === undefined));
});

test('a delta run asks only for statuses Azure DevOps has, and never a closed-time range on open pull requests', async () => {
  const w = adoWorld(), a = make(w, { watermark: () => '2026-04-10T00:00:00.000Z' });
  await a.load({ id: 'prs:platform/acme-api', label: 'x' }, memorySink(), ctxFor());
  const asked = w.calls.filter((u) => /\/pullrequests\?/i.test(u)).map((u) => new URL(u).searchParams);
  assert.deepEqual(asked.map((q) => `${q.get('searchCriteria.status')}:${q.get('searchCriteria.queryTimeRangeType') ?? '-'}`), ['active:-', 'completed:closed', 'abandoned:closed']);
});

test('a repository with no default branch is empty: no branch statistics are asked for', async () => {
  const w = adoWorld();
  w.override((u) => (/_apis\/git\/repositories$/.test(u.pathname) ? { count: 1, value: [{ id: '00000000-0000-4000-8000-000000000000', name: 'acme-empty', project: { name: 'platform' } }] } : undefined));
  const sink = memorySink();
  await make(w, { definitions: false }).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.equal(w.calls.some((u) => /stats\/branches/.test(u)), false);
});

test('an empty repository is a warning, not an error: one gap open item names it, its row is written, the load stays complete and nothing is marked partial', async () => {
  const w = adoWorld();
  const EMPTY = { id: '00000000-0000-4000-8000-000000000000', name: 'acme-empty', project: { name: 'platform' }, size: 0, isDisabled: false };
  const OFF = { id: '00000000-0000-4000-8000-000000000001', name: 'acme-off', project: { name: 'platform' }, isDisabled: true };
  const LIVE = { id: '985b045f-3471-4112-afd3-f20aa213a25a', name: 'acme-api', project: { name: 'platform' }, defaultBranch: 'refs/heads/main' };
  w.override((u) => (/_apis\/git\/repositories$/.test(u.pathname) ? { count: 3, value: [EMPTY, OFF, LIVE] } : undefined));
  const sink = memorySink();
  const run = await make(w, { definitions: false }).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.excluded, []);
  assert.deepEqual(run.openItems, [{ class: 'gap', subject: REPO('acme-empty'), text: 'The Azure DevOps repository has no branch, so nothing of its code can be read: nobody has pushed a branch to it (it may hold tags).', needs: 'A first push of a branch, or the removal of the repository when nobody uses it' }]);
  assert.equal(run.complete, true, 'a warning does not make the load partial');
  assert.equal(run.fetched, run.expected);
  allValid(sink);
  const row = sink.rows('repo').find((r) => r.id === REPO('acme-empty'))!;
  assert.deepEqual([row.disabled, row.default_branch, row.branches], [false, undefined, undefined]);
  assert.equal(w.calls.some((u) => /00000000-0000-4000-8000-00000000000[01]\/stats\/branches/.test(u)), false, 'no branch statistics are asked for the empty or the disabled repository');
  assert.equal(w.calls.some((u) => /985b045f-3471-4112-afd3-f20aa213a25a\/stats\/branches/.test(u)), true, 'a repository with a default branch is still asked');
});

test('pull requests are read several at a time, and the rows come out the same as one at a time', async () => {
  const load = async (prConcurrency: number) => {
    const w = adoWorld(); let now = 0, peak = 0;
    const get: typeof w.get = async (...args) => {
      const threads = /\/threads(\?|$)/.test(String(args[0]));
      if (threads) peak = Math.max(peak, ++now);
      await new Promise((r) => setImmediate(r));
      try { return await w.get(...args); } finally { if (threads) now--; }
    };
    const sink = memorySink();
    await make({ ...w, get }, { prConcurrency }).load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor());
    return { peak, rows: JSON.stringify(sink.kinds().map((k) => sink.rows(k))) };
  };
  const one = await load(1), many = await load(6);
  assert.equal(one.peak, 1);
  assert.ok(many.peak > 1, `peak ${many.peak}`);
  assert.equal(many.rows, one.rows);
});

test('an answer too large to read is a limit, not an error: the other rows load and the watermark advances', async () => {
  const w = adoWorld(), sink = memorySink();
  const get: typeof w.get = async (...args) => { if (/pullrequests\/10\/threads/i.test(String(args[0]))) throw new AzError('too_large', 'the answer is over the cap'); return w.get(...args); };
  const run = await make({ ...w, get }, { watermark: () => '2026-04-10T00:00:00.000Z' }).load({ id: 'prs:platform/acme-api', label: 'x' }, sink, ctxFor());
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.openItems.map((i) => i.class), ['limit']);
  assert.ok(run.watermark);
});

test('repositories may load together, and no more requests than the limit are in flight', async () => {
  const w = adoWorld(); let now = 0, peak = 0;
  const get: typeof w.get = async (...args) => { peak = Math.max(peak, ++now); await new Promise((r) => setImmediate(r)); try { return await w.get(...args); } finally { now--; } };
  const a = make({ ...w, get }, { maxInFlight: 3 });
  assert.ok((a.concurrency ?? 1) > 1);
  await Promise.all(['prs:platform/acme-api', 'prs:platform/acme-web', 'prs:platform/acme-batch'].map((id) => a.load({ id, label: id }, memorySink(), ctxFor())));
  assert.equal(peak, 3);
});

test('a repository or pull request list too large to read marks nothing gone and keeps the watermark back', async () => {
  const big = (re: RegExp, w: World): World['get'] => async (...args) => { if (re.test(String(args[0]))) throw new AzError('too_large', 'over the cap'); return w.get(...args); };
  const w = adoWorld(), sink = memorySink();
  await seed(sink, 'repo', `${REPO('acme-api')}`);
  const project = await make({ ...w, get: big(/_apis\/git\/repositories(\?|$)/, w) }).load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.equal(project.complete, false);
  assert.deepEqual(sink.gone('repo'), []);
  const w2 = adoWorld();
  const pulls = await make({ ...w2, get: big(/searchCriteria\.status=completed/, w2) }, { watermark: () => '2026-04-10T00:00:00.000Z' }).load({ id: 'prs:platform/acme-api', label: 'x' }, memorySink(), ctxFor());
  assert.equal(pulls.watermark, undefined);
});

test('threads dropped to keep a history file under its limit are a limit open item that names the pull requests', async () => {
  const sink = memorySink(), put = sink.put.bind(sink);
  // what the writer does to an over-full file: the row is stored without its threads
  sink.put = async (kind, rows, opts) => put(kind, kind === 'pull_request' ? rows.map((r) => (r.id.endsWith('#6') ? { ...r, comment_count: 7, threads: undefined } : r)) : rows, opts);
  const w = adoWorld();
  const run = await make(w).load({ id: 'prs:platform/acme-web', label: 'x' }, sink, ctxFor());
  const item = run.openItems.find((o) => o.subject === `pr-cuts:${REPO('acme-web')}`)!;
  assert.equal(item.class, 'limit');
  assert.match(item.text, /every thread left out to fit the history file \(1\): #6 \(7 comments\)/);
});

