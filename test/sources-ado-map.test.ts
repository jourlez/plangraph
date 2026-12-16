// The pure mappers of the Azure DevOps adapter against the recorded (sanitized) payloads and the acme shapes: every draft passes the history validators.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateRow } from '../lib/history/validate.ts';
import { DEFAULT_CAPS, DEFAULT_KEYS, aggregateRuns, iso, keysIn, mapPipeline, mapProject, mapPullRequest, mapRepo, policiesFor, protectedBranches, triggersOf, who } from '../lib/sources/ado/map.ts';
import type { J } from '../lib/sources/ado/map.ts';
import { ctxFor } from './helpers/ado-world.ts';

const REC = path.join(import.meta.dirname, 'fixtures/history/recorded/ado');
const rec = (f: string): any => JSON.parse(fs.readFileSync(path.join(REC, f), 'utf8'));
const person = ctxFor().person;
const NOW = new Date('2026-12-16T00:00:00.000Z');
const ok = (kind: string, row: unknown): void => assert.equal(validateRow(kind, row, { draft: true }), null, `${kind}: ${JSON.stringify(row).slice(0, 200)}`);

test('iso: ADO times become UTC with milliseconds; the 0001 placeholder and junk are undefined', () => {
  assert.equal(iso('2026-11-16T00:56:10.6187065Z'), '2026-11-16T00:56:10.618Z');
  assert.equal(iso('2026-11-12T16:07:59Z'), '2026-11-12T16:07:59.000Z');
  assert.equal(iso('2026-11-12T16:07:59'), '2026-11-12T16:07:59.000Z');
  assert.equal(iso('0001-01-01T00:00:00'), undefined);
  assert.equal(iso('not a time'), undefined);
  assert.equal(iso(5), undefined);
});

test('keysIn finds tracker keys once, in order, and skips look-alikes such as UTF-8', () => {
  assert.deepEqual(keysIn('feature/ACME-6-invoice and WEB-3, ACME-6 again, UTF-8 and ISO-8601', DEFAULT_KEYS), ['ACME-6', 'WEB-3']);
  assert.deepEqual(keysIn(undefined, DEFAULT_KEYS), []);
  assert.deepEqual(keysIn('acme-6 lower case', DEFAULT_KEYS), []);
});

test('who: a person from an identity, nobody from a group or an empty answer, no raw email stored beyond the observation', () => {
  const seen: unknown[] = [];
  const w = (o: unknown): string => { seen.push(o); return 'person:x'; };
  assert.equal(who(w as never, { displayName: 'Ana', uniqueName: 'ana@acme.example', id: 'g-1' }), 'person:x');
  assert.deepEqual(seen[0], { system: 'tracker', name: 'Ana', email: 'ana@acme.example', id: 'g-1' });
  assert.equal(who(w as never, { displayName: 'Team', isContainer: true }), undefined);
  assert.equal(who(w as never, {}), undefined);
  assert.equal(who(w as never, { displayName: 'Svc', uniqueName: '' }), 'person:x');
  assert.deepEqual(seen[1], { system: 'tracker', name: 'Svc' });
});

test('project and repo rows from the recorded payloads validate; ids, disabled flag and default branch', () => {
  const p = mapProject('acme', rec('projects.json').value[0]);
  assert.ok(p); ok('project', p);
  assert.equal(p.id, 'azure-devops:acme/acme-name-1');
  const repos = rec('repositories.json').value as J[];
  const r = mapRepo({ org: 'acme', project: 'acme-name-2', repo: { ...repos[0], isDisabled: true, defaultBranch: 'refs/heads/main' }, pipelines: ['azure-devops:acme/acme-name-2/pipeline/2', 'azure-devops:acme/acme-name-2/pipeline/1'], policies: [], now: NOW, person });
  assert.ok(r); ok('repo', r);
  assert.equal(r.id, 'azure-devops/acme/acme-name-2/acme-name-1');
  assert.equal(r.disabled, true);
  assert.equal(r.default_branch, 'main');
  assert.equal(r.size_bytes, 141967);
  assert.deepEqual(r.pipelines, ['azure-devops:acme/acme-name-2/pipeline/1', 'azure-devops:acme/acme-name-2/pipeline/2']);
  assert.equal(r.branches, undefined, 'no statistics read, no branch claim');
  assert.equal(mapProject('acme', {}), undefined);
  assert.equal(mapRepo({ org: 'acme', project: 'p', repo: {}, pipelines: [], policies: [], now: NOW, person }), undefined);
});

test('branch statistics (recorded shape) give count, stale branches over 90 days, last commit of the default branch', () => {
  const stats = rec('stats_branches.json').value as J[];
  const old = { ...stats[0], isBaseVersion: false, commit: { ...(stats[0] as any).commit, committer: { ...(stats[0] as any).commit.committer, date: '2026-01-01T00:00:00Z' } } };
  const head = { ...stats[1], isBaseVersion: true };
  const r = mapRepo({ org: 'acme', project: 'p', repo: { id: 'g', name: 'r', defaultBranch: 'refs/heads/main' }, pipelines: [], policies: [], stats: [old, head], now: NOW, person });
  assert.ok(r); ok('repo', r);
  assert.deepEqual(r.branches, { count: 2, stale_90d: 1, protected: [] });
  assert.equal((r.last_commit as any).sha, 'acme-commitid-2');
  assert.equal((r.last_commit as any).author, 'person:acme-name-1');
});

test('branch policies: repo and project scope, exact and prefix protection, settings without the scope list', () => {
  const guid = '00000000-0000-4000-8000-000000000002';
  const recorded = rec('policy_configurations.json').value as J[];
  const configs: J[] = [
    ...recorded,
    { id: 40, isEnabled: true, isBlocking: true, isDeleted: false, type: { displayName: 'Minimum number of reviewers' }, settings: { minimumApproverCount: 2, scope: [{ repositoryId: guid, refName: 'refs/heads/main', matchKind: 'Exact' }, { repositoryId: 'other', refName: 'refs/heads/x', matchKind: 'Exact' }] } },
    { id: 41, isEnabled: true, isBlocking: true, isDeleted: false, type: { displayName: 'Build' }, settings: { scope: [{ repositoryId: null, refName: 'refs/heads/release', matchKind: 'Prefix' }] } },
    { id: 42, isEnabled: false, isBlocking: true, isDeleted: false, type: { displayName: 'Build' }, settings: { scope: [{ repositoryId: guid, refName: 'refs/heads/dev', matchKind: 'Exact' }] } },
    { id: 43, isEnabled: true, isBlocking: true, isDeleted: true, type: { displayName: 'Build' }, settings: { scope: [{ repositoryId: guid, refName: 'refs/heads/gone', matchKind: 'Exact' }] } },
  ];
  const mine = policiesFor(configs, guid);
  assert.deepEqual(mine.map((p) => p.id), [36, 40, 41, 42]);
  assert.equal(mine.find((p) => p.id === 40)?.settings.minimumApproverCount, 2);
  assert.equal(JSON.stringify(mine).includes('repositoryId'), false, 'the scope list is not copied');
  assert.equal(mine.find((p) => p.id === 41)?.scope, 'project');
  assert.deepEqual(protectedBranches(mine), ['main', 'release/*']);
  const r = mapRepo({ org: 'acme', project: 'p', repo: { id: guid, name: 'r' }, pipelines: [], policies: mine, now: NOW, person });
  assert.ok(r); ok('repo', r);
  assert.equal((r.policies as any).items.length, 4);
});

test('aggregateRuns: 30 and 90 day windows by finish time, counts, last run, newest first, capped', () => {
  const builds = rec('builds.json').value as J[];
  const d = (b: J, def: number, finish: string, result: string, id: number): J => ({ ...b, id, result, finishTime: finish, definition: { id: def } });
  const list = [d(builds[0]!, 7, '2026-12-10T00:00:00Z', 'succeeded', 1), d(builds[0]!, 7, '2026-12-12T00:00:00Z', 'failed', 2), d(builds[0]!, 7, '2026-10-20T00:00:00Z', 'succeeded', 3), d(builds[0]!, 7, '2026-08-01T00:00:00Z', 'succeeded', 4), d(builds[0]!, 8, '2026-12-15T00:00:00Z', 'canceled', 5), { ...builds[0], id: 6, definition: { id: 7 }, finishTime: null }];
  const m = aggregateRuns(list, NOW, 2);
  const s7 = m.get(7)!;
  assert.deepEqual(s7.windows[0], { window_days: 30, total: 2, succeeded: 1, failed: 1, last_run: '2026-12-12T00:00:00.000Z', last_result: 'failed' });
  assert.deepEqual(s7.windows[1], { window_days: 90, total: 3, succeeded: 2, failed: 1, last_run: '2026-12-12T00:00:00.000Z', last_result: 'failed' });
  assert.deepEqual(s7.recent.map((r) => r.id), [2, 1], 'capped at 2, newest first');
  assert.equal(m.get(8)?.windows[0].total, 1);
  assert.equal(m.get(8)?.windows[0].succeeded, 0);
  assert.equal(m.get(9), undefined);
});

test('triggersOf: continuous integration branches and schedules as short lines', () => {
  assert.deepEqual(triggersOf({ triggers: [{ triggerType: 'continuousIntegration', branchFilters: ['+refs/heads/main', '+refs/heads/release/*'] }, { triggerType: 'schedule', schedules: [{ startHours: 2, startMinutes: 5, branchFilters: ['+refs/heads/main'] }] }, { triggerType: 'pullRequest' }, {}] }),
    ['continuousIntegration:+refs/heads/main,+refs/heads/release/*', 'schedule:02:05 +refs/heads/main', 'pullRequest']);
  assert.deepEqual(triggersOf({}), []);
});

test('mapPipeline: recorded definition (no repository detail) validates; with detail it gets repo, yaml path, triggers, runs, success rate; secrets in the definition are never copied', () => {
  const list = rec('pipelines.json').value[0] as J;
  const bare = mapPipeline({ org: 'acme', project: 'p', list, repoByGuid: new Map() });
  assert.ok(bare); ok('pipeline', bare);
  assert.equal(bare.id, 'azure-devops:acme/p/pipeline/194');
  assert.equal(bare.repo, undefined);
  assert.equal(bare.runs, undefined, 'no run data read, no run claim');
  const detail = { ...(rec('build_definitions.json').value[0] as J), process: { type: 2, yamlFilename: 'build/ci.yml' }, repository: { id: 'ABCD', type: 'TfsGit', name: 'r' }, triggers: [{ triggerType: 'continuousIntegration', branchFilters: ['+refs/heads/main'] }], variables: { Secret: { value: 'hunter2', isSecret: true } }, queueStatus: 'disabled' };
  const full = mapPipeline({ org: 'acme', project: 'p', list, detail, repoByGuid: new Map([['abcd', 'azure-devops/acme/p/r']]), yaml: { text: 'trigger: none', truncated: false }, runs: aggregateRuns([{ id: 1, result: 'succeeded', finishTime: '2026-12-15T00:00:00Z', definition: { id: 194 } }, { id: 2, result: 'failed', finishTime: '2026-12-14T00:00:00Z', definition: { id: 194 } }], NOW, 50).get(194)! });
  assert.ok(full); ok('pipeline', full);
  assert.equal(full.repo, 'azure-devops/acme/p/r');
  assert.equal(full.yaml_path, 'build/ci.yml');
  assert.deepEqual(full.triggers, ['continuousIntegration:+refs/heads/main']);
  assert.equal(full.definition, 'trigger: none');
  assert.deepEqual((full.x as any)['ado.success_rate_30d'], 0.5);
  assert.equal((full.x as any)['ado.queue_status'], 'disabled');
  assert.equal(JSON.stringify(full).includes('hunter2'), false);
  const gh = mapPipeline({ org: 'acme', project: 'p', list, detail: { repository: { id: 'ABCD', type: 'GitHub' } }, repoByGuid: new Map([['abcd', 'azure-devops/acme/p/r']]) });
  assert.equal(gh?.repo, undefined, 'a repository that is not Azure Repos is not linked to one');
  assert.equal(mapPipeline({ org: 'a', project: 'p', list: {}, repoByGuid: new Map() }), undefined);
});

test('mapPullRequest from the recorded payloads: status, dates, no work items, system comments are dropped', () => {
  const pr = rec('pullrequests.json').value[0] as J;
  const out = mapPullRequest({ org: 'acme', project: 'p', repoName: 'r', pr, threads: rec('pullrequest_threads.json').value, commits: rec('pullrequest_commits.json').value, links: rec('pullrequest_workitems_empty.json').value, person, keys: DEFAULT_KEYS, caps: DEFAULT_CAPS });
  assert.ok(out); ok('pull_request', out.pr);
  assert.equal(out.pr.id, 'azure-devops/acme/p/r#14436');
  assert.equal(out.pr.state, 'abandoned');
  assert.equal(out.pr.created, '2026-11-16T00:56:10.618Z');
  assert.equal(out.pr.closed, '2026-11-24T09:35:56.693Z');
  assert.equal(out.pr.comment_count, 1, 'the system thread is dropped, the text comment kept');
  assert.equal((out.pr.threads as any[]).length, 1);
  assert.deepEqual(out.pr.work_items, []);
  assert.deepEqual(out.pr.commit_shas, ['acme-commitid-1']);
  assert.deepEqual((out.pr.x as any)['ado.is_draft'], true);
  assert.equal(out.edges.length, 1);
  assert.equal(out.edges[0]!.id, 'references|azure-devops/acme/p/r#14436|azure-devops/acme/p/r@acme-commitid-1');
  for (const e of out.edges) ok('edge', e);
  assert.equal(mapPullRequest({ org: 'a', project: 'p', repoName: 'r', pr: { ...pr, title: undefined }, threads: [], commits: [], links: [], person, keys: DEFAULT_KEYS, caps: DEFAULT_CAPS }), undefined);
});

test('mapPullRequest: explicit links are deterministic, text-only keys are inferred, evidence kinds say why; threads and comments are capped', () => {
  const pr = { pullRequestId: 5, status: 'completed', title: 'WEB-3: session endpoint', description: 'Closes WEB-3 and mentions ACME-9', creationDate: '2026-04-04T09:00:00Z', closeDate: '2026-04-05T09:00:00Z', sourceRefName: 'refs/heads/feature/WEB-3-session', targetRefName: 'refs/heads/main', createdBy: { displayName: 'Dara Novak', uniqueName: 'dara@acme.example', id: 'g' },
    reviewers: [{ displayName: 'Ana', uniqueName: 'ana@acme.example', vote: 10 }, { displayName: 'Platform team', isContainer: true, vote: 0 }], labels: [{ name: 'hotfix' }, 'plain'], lastMergeCommit: { commitId: 'mm' } };
  const many = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, status: 'active', comments: [{ id: 1, parentCommentId: 0, author: { displayName: 'Ana', uniqueName: 'ana@acme.example' }, content: 'x'.repeat(50), commentType: 'text' }, { id: 2, content: 'system line', commentType: 'system' }] }));
  const out = mapPullRequest({ org: 'acme', project: 'p', repoName: 'r', pr, threads: [{ id: 99, isDeleted: true, comments: [{ id: 1, content: 'gone', commentType: 'text' }] }, ...many], commits: [{ commitId: 'c1', comment: 'ACME-12 fix' }], links: [{ id: '42' }, { id: 'WEB-3' }], person, keys: DEFAULT_KEYS, caps: { ...DEFAULT_CAPS, threads: 3, commentChars: 10 } });
  assert.ok(out); ok('pull_request', out.pr);
  assert.deepEqual(out.pr.work_items, ['azure-boards:42', 'jira:ACME-12', 'jira:ACME-9', 'jira:WEB-3']);
  const edge = (to: string): any => out.edges.find((e) => e.to === to);
  assert.equal(edge('azure-boards:42').confidence, 'deterministic');
  assert.equal(edge('jira:WEB-3').confidence, 'deterministic');
  assert.deepEqual(edge('jira:WEB-3').evidence.map((e: any) => e.kind).sort(), ['branch_name', 'name_match', 'pr_link']);
  assert.equal(edge('jira:ACME-9').confidence, 'inferred');
  assert.deepEqual(edge('jira:ACME-12').evidence, [{ kind: 'commit_key', ref: 'c1', weight: 1 }]);
  assert.equal(out.pr.comment_count, 5, 'every real comment is counted, system and deleted ones are not');
  assert.equal((out.pr.threads as any[]).length, 3);
  assert.equal((out.pr.x as any)['ado.threads_truncated'], true);
  assert.equal((out.pr.threads as any[])[0].comments[0].body.length, 10);
  assert.deepEqual(out.pr.reviewers, [{ person: 'person:ana', vote: 10 }], 'a group reviewer is not a person');
  assert.deepEqual(out.pr.labels, ['hotfix', 'plain']);
  assert.equal(out.pr.author, 'person:dara-novak');
  assert.equal(out.pr.closed, '2026-04-05T09:00:00.000Z');
  assert.equal(out.pr.merge_commit, 'mm');
});
