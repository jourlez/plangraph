// Tests for the edge cases of lib/sources/ado/map.ts: partial answers, odd shapes and the caps, each giving a stable draft or no draft at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CAPS, DEFAULT_KEYS, aggregateRuns, iso, keysIn, mapPipeline, mapProject, mapPullRequest, mapRepo, policiesFor, protectedBranches, triggersOf, who } from '../lib/sources/ado/map.ts';

type O = Record<string, any>;
const person = (o: O) => `person:${o.name ?? o.email ?? o.id}`;
const NOW = new Date('2026-06-15T00:00:00.000Z');

test('who skips groups and anonymous answers, and only treats a unique name with an at sign as an email', () => {
  const seen: O[] = [];
  const p = (o: O) => { seen.push(o); return 'p'; };
  assert.equal(who(p, { isContainer: true, displayName: 'Team' }), undefined);
  assert.equal(who(p, { id: 'only-an-id' }), undefined);
  assert.equal(who(p, undefined), undefined);
  assert.equal(who(p, { displayName: 'A', uniqueName: 'a@example.test', id: '1' }), 'p');
  assert.equal(who(p, { uniqueName: 'domain\\user' }), 'p');
  assert.deepEqual(seen, [{ system: 'tracker', name: 'A', email: 'a@example.test', id: '1' }, { system: 'tracker' }]);
});

test('iso refuses the empty placeholder and non-times, and reads zone-less times as UTC', () => {
  assert.equal(iso('0001-01-01T00:00:00'), undefined);
  assert.equal(iso(''), undefined);
  assert.equal(iso(5), undefined);
  assert.equal(iso('nonsense'), undefined);
  assert.equal(iso('2026-06-01T10:00:00'), '2026-06-01T10:00:00.000Z');
  assert.equal(iso('2026-06-01T10:00:00+02:00'), '2026-06-01T08:00:00.000Z');
});

test('keysIn works with a pattern that has no g flag, ignores listed prefixes and repeats', () => {
  const rules = { pattern: /\b[A-Z][A-Z0-9]+-\d+\b/, tracker: 'jira', ignore: ['UTF'] };
  assert.deepEqual(keysIn('ACME-1 and ACME-1 and UTF-8 and WEB-22', rules), ['ACME-1', 'WEB-22']);
  assert.deepEqual(keysIn(undefined, rules), []);
  assert.deepEqual(keysIn('SHA-256 and ISO-8601 and AB-1', DEFAULT_KEYS), ['AB-1']);
});

test('mapProject needs a name; the native id is optional', () => {
  assert.equal(mapProject('o', {}), undefined);
  assert.equal((mapProject('o', { name: 'p' }) as O).src.native_id, undefined);
  assert.equal((mapProject('o', { name: 'p', id: 'g' }) as O).src.native_id, 'g');
});

test('policies apply to a repository by scope, skip deleted and id-less ones, and sort by id then branch', () => {
  const cfg = (id: unknown, scope: unknown, extra: O = {}) => ({ id, isEnabled: true, isBlocking: true, type: { displayName: 'Build' }, settings: { scope, minimumApproverCount: 2 }, ...extra });
  const out = policiesFor([
    cfg(2, [{ repositoryId: 'AAA' }, { repositoryId: 'AAA', refName: 'refs/heads/z', matchKind: 'Exact' }, { repositoryId: 'BBB', refName: 'refs/heads/other' }, { repositoryId: null, refName: 'refs/heads/dev', matchKind: 'Prefix' }, { refName: 'refs/heads/a' }, { repositoryId: 'AAA' }]),
    cfg(1, []), cfg(3, undefined, { isDeleted: true }), cfg('x', []), cfg(4, [{ repositoryId: 'bbb' }]), { id: 5, settings: {}, type: {} },
  ], 'aaa');
  assert.deepEqual(out.map((p) => [p.id, p.scope, p.ref]), [[1, 'project', undefined], [2, 'repo', undefined], [2, 'repo', undefined], [2, 'project', 'a'], [2, 'project', 'dev'], [2, 'repo', 'z'], [5, 'project', undefined]]);
  assert.equal(out[0]?.type, 'Build');
  assert.equal(out.at(-1)?.type, 'unknown');
  assert.equal(out.at(-1)?.enabled, false);
  assert.equal((out[0] as O).settings.scope, undefined);
  assert.deepEqual(protectedBranches([{ id: 1, type: 't', enabled: true, blocking: true, scope: 'repo', ref: 'rel', match: 'PREFIX', settings: {} }, { id: 2, type: 't', enabled: true, blocking: true, scope: 'repo', ref: 'main', settings: {} }, { id: 3, type: 't', enabled: false, blocking: true, scope: 'repo', ref: 'off', settings: {} }, { id: 4, type: 't', enabled: true, blocking: false, scope: 'repo', ref: 'soft', settings: {} }, { id: 5, type: 't', enabled: true, blocking: true, scope: 'project', settings: {} }]), ['main', 'rel/*']);
});

test('mapRepo reads branch statistics with author dates, a base version or the default branch as head, and tolerates missing parts', () => {
  const base = { org: 'o', project: 'p', pipelines: ['b', 'a'], policies: [], now: NOW, person };
  assert.equal(mapRepo({ ...base, repo: {} }), undefined);
  const noStats = mapRepo({ ...base, repo: { name: 'r' } }) as O;
  assert.equal(noStats.branches, undefined);
  assert.equal(noStats.url, 'https://dev.azure.com/o/p/_git/r');
  assert.deepEqual(noStats.pipelines, ['a', 'b']);
  assert.equal(noStats.policies, undefined);
  const c = (name: string, extra: O = {}) => ({ name, commit: { commitId: `sha-${name}`, author: { name: 'Au', email: 'au@example.test', date: '2026-06-10T00:00:00Z' }, ...extra } });
  const stats = [c('old', { author: { date: '2025-01-01T00:00:00Z' } }), c('main'), { name: 'nodate', commit: {} }, { name: 'weird', commit: { committer: { date: 'garbage' } } }];
  const row = mapRepo({ ...base, repo: { id: 'g', name: 'r', defaultBranch: 'refs/heads/main', isDisabled: true }, stats, policies: [{ id: 1, type: 't', enabled: true, blocking: true, scope: 'repo', ref: 'main', settings: {} }] }) as O;
  assert.deepEqual(row.branches, { count: 4, stale_90d: 1, protected: ['main'] });
  assert.equal(row.last_commit.sha, 'sha-main');
  assert.equal(row.disabled, true);
  assert.equal(row.policies.items.length, 1);
  const viaBase = mapRepo({ ...base, repo: { name: 'r' }, stats: [{ ...c('x'), isBaseVersion: true }, c('y')] }) as O;
  assert.equal(viaBase.last_commit.sha, 'sha-x');
  const none = mapRepo({ ...base, repo: { name: 'r', defaultBranch: 'refs/heads/none' }, stats: [c('y')] }) as O;
  assert.equal(none.last_commit, undefined);
  const noDate = mapRepo({ ...base, repo: { name: 'r', defaultBranch: 'main' }, stats: [{ name: 'main', commit: { commitId: 'z' } }] }) as O;
  assert.equal(noDate.last_commit, undefined);
});

test('aggregateRuns counts by finish time per definition, with pipeline ids, ties by build id, caps and missing fields', () => {
  const b = (id: number, over: O = {}): O => ({ id, definition: { id: 1 }, finishTime: '2026-06-10T00:00:00Z', result: 'succeeded', ...over });
  const runs = aggregateRuns([
    b(1), b(2, { result: 'failed' }), b(3, { finishTime: '2026-04-20T00:00:00Z' }), b(4, { finishTime: '2025-01-01T00:00:00Z' }), b(5, { finishTime: '2027-01-01T00:00:00Z' }),
    b(6, { definition: undefined, pipeline: { id: 2 }, finishTime: undefined, finishedDate: '2026-06-12T00:00:00Z', name: 'n6', state: 'completed', sourceBranch: 'refs/heads/main', reason: 'manual' }),
    b(7, { definition: {}, resources: { repositories: { self: { refName: 'refs/heads/dev' } } } }), b(8, { definition: { id: 3 }, finishTime: 'bad', finishedDate: 'bad' }), b(9, { id: 'x' }), b(11, { id: 'y', definition: { id: 5 } }), b(12, { id: 'z', definition: { id: 5 } }), b(13, { id: 'w', definition: { id: 5 } }), b(10, { definition: { id: 4 }, result: 'canceled' }),
  ], NOW, 3);
  assert.deepEqual([...runs.keys()].sort(), [1, 2, 4, 5]);
  const r1 = runs.get(1) as O;
  assert.deepEqual(r1.windows.map((w: O) => [w.window_days, w.total, w.succeeded, w.failed]), [[30, 3, 2, 1], [90, 4, 3, 1]]);
  assert.equal(r1.windows[0].last_result, 'failed', 'a tie on finish time goes to the higher build id');
  assert.equal(r1.recent.length, 3);
  const r2 = runs.get(2) as O;
  assert.deepEqual(r2.recent[0], { id: 6, number: 'n6', result: 'succeeded', status: 'completed', finished: '2026-06-12T00:00:00.000Z', source_branch: 'main', reason: 'manual' });
  const r4 = runs.get(4) as O;
  assert.deepEqual([r4.windows[0].succeeded, r4.windows[0].failed], [0, 0]);
  assert.equal(aggregateRuns([b(1, { finishTime: '2020-01-01T00:00:00Z' })], NOW, 5).get(1)?.windows[0].last_run, undefined);
});

test('triggers: typed lines, branch filters, schedules with default times, and entries without a type are skipped', () => {
  assert.deepEqual(triggersOf({ triggers: [{ triggerType: 'continuousIntegration', branchFilters: ['+refs/heads/main', 5] }, { triggerType: 'gated' }, { branchFilters: ['x'] }, { triggerType: 'schedule', schedules: [{ startHours: 2, startMinutes: 30, branchFilters: ['+refs/heads/main'] }, {}, { startHours: 'x' }] }, { triggerType: 'schedule' }] }), ['continuousIntegration:+refs/heads/main', 'gated', 'schedule:02:30 +refs/heads/main', 'schedule:00:00', 'schedule:00:00']);
  assert.deepEqual(triggersOf({}), []);
});

test('mapPipeline needs a numeric id and a name, matches repositories by guid and type, and reports success rates', () => {
  const repoByGuid = new Map([['g1', 'repo-1']]);
  const stats = { windows: [{ window_days: 30, total: 0, succeeded: 0, failed: 0 }, { window_days: 90, total: 3, succeeded: 1, failed: 2 }] as [O, O], recent: [] } as never;
  assert.equal(mapPipeline({ org: 'o', project: 'p', list: { name: 'n' }, repoByGuid }), undefined);
  assert.equal(mapPipeline({ org: 'o', project: 'p', list: { id: 1 }, repoByGuid }), undefined);
  const fromDetail = mapPipeline({ org: 'o', project: 'p', list: { id: 1 }, detail: { name: 'D', queueStatus: 'enabled', path: '\\f', repository: { id: 'G1', type: 'TfsGit' }, process: { yamlFilename: 'y.yml' }, triggers: [] }, repoByGuid, runs: stats }) as O;
  assert.equal(fromDetail.name, 'D');
  assert.equal(fromDetail.repo, 'repo-1');
  assert.equal(fromDetail.yaml_path, 'y.yml');
  assert.deepEqual(fromDetail.triggers, []);
  assert.deepEqual([fromDetail.x['ado.success_rate_30d'], fromDetail.x['ado.success_rate_90d'], fromDetail.x['ado.folder'], fromDetail.x['ado.queue_status']], [undefined, 0.333, '\\f', 'enabled']);
  const github = mapPipeline({ org: 'o', project: 'p', list: { id: 2, name: 'N', folder: '\\x', configuration: { path: 'c.yml', repository: { id: 'g1', type: 'GitHub' } } }, repoByGuid, yaml: { text: 't', truncated: true } }) as O;
  assert.equal(github.repo, undefined);
  assert.equal(github.yaml_path, 'c.yml');
  assert.equal(github.x['ado.repository_type'], 'github');
  assert.equal(github.x['ado.definition_truncated'], true);
  assert.equal(github.triggers, undefined);
  assert.equal(github.runs, undefined);
  const plain = mapPipeline({ org: 'o', project: 'p', list: { id: 3, name: 'N', configuration: { repository: { id: 'g1' } } }, repoByGuid }) as O;
  assert.equal(plain.repo, 'repo-1');
  assert.equal(plain.x, undefined);
});

const PR = (over: O = {}): O => ({ pullRequestId: 7, title: 'T ACME-1', creationDate: '2026-06-01T00:00:00Z', status: 'active', ...over });
const input = (pr: O, extra: O = {}) => ({ org: 'o', project: 'p', repoName: 'r', pr, threads: [], commits: [], links: [], person, keys: DEFAULT_KEYS, caps: DEFAULT_CAPS, ...extra });

test('a pull request needs an id, a title, a time and a state', () => {
  for (const over of [{ pullRequestId: 'x' }, { title: '' }, { creationDate: 'bad' }, { status: undefined }]) assert.equal(mapPullRequest(input(PR(over))), undefined);
  assert.ok(mapPullRequest(input(PR())));
});

test('work items come from links, branch, title, description and commits; numeric ids are boards items, others use the tracker', () => {
  const m = mapPullRequest(input(PR({ sourceRefName: 'refs/heads/feat/WEB-9', description: 'fixes ACME-2 and ACME-1', workItemRefs: [{ id: '42' }, { id: 'AB-5' }, { id: 77 }, {}] }), { links: [{ id: '42' }, { id: 12 }, { id: 'nonsense' }], commits: [{ commitId: 'abcdef0123456789abcdef', comment: 'ACME-3 done' }, { comment: 'ACME-4' }, { commitId: 'zz' }] })) as O;
  assert.deepEqual(m.pr.work_items, ['azure-boards:12', 'azure-boards:42', 'azure-boards:77', 'jira:ACME-1', 'jira:ACME-2', 'jira:ACME-3', 'jira:ACME-4', 'jira:AB-5', 'jira:WEB-9', 'jira:nonsense'].sort());
  const kinds = Object.fromEntries(m.edges.filter((e: O) => e.type === 'references' && String(e.to).startsWith('jira:ACME-3')).map((e: O) => [e.to, e.evidence[0]]));
  assert.deepEqual(kinds['jira:ACME-3'], { kind: 'commit_key', ref: 'abcdef012345', weight: 1 });
  const e1 = m.edges.find((e: O) => e.to === 'jira:ACME-4') as O;
  assert.deepEqual(e1.evidence[0], { kind: 'commit_key', ref: '', weight: 1 });
  assert.equal(e1.confidence, 'inferred');
  assert.equal((m.edges.find((e: O) => e.to === 'azure-boards:42') as O).confidence, 'deterministic');
  assert.equal(m.edges.filter((e: O) => String(e.to).includes('@')).length, 2);
});

test('threads skip deleted and system comments, are capped, and comments are capped and cut; reviewers and labels are cleaned', () => {
  const comment = (id: number, over: O = {}) => ({ id, content: 'c'.repeat(30), commentType: 'text', author: { displayName: `A${id}` }, ...over });
  const caps = { ...DEFAULT_CAPS, threads: 2, commentsPerThread: 2, commentChars: 10, commitsPerPr: 1, descriptionChars: 5 };
  const threads = [
    { id: 1, isDeleted: true, comments: [comment(1)] }, { id: 2, comments: [comment(1, { commentType: 'system' }), comment(2, { isDeleted: true })] }, { id: 3 },
    { id: 4, status: 'active', publishedDate: '2026-06-02T00:00:00Z', lastUpdatedDate: '2026-06-03T00:00:00Z', threadContext: { filePath: '/a.ts' }, comments: [comment(1, { parentCommentId: 0, publishedDate: '2026-06-02T00:00:00Z' }), comment(2, { content: undefined }), comment(3)] },
    { id: 5, comments: [comment(1)] }, { id: 6, comments: [comment(1)] },
  ];
  const m = mapPullRequest(input(PR({ description: 'long description', isDraft: true, mergeStatus: 'conflicts', labels: ['a', { name: 'b' }, {}, 5], reviewers: [{ displayName: 'R', vote: 10 }, { displayName: 'S' }, { isContainer: true, displayName: 'G' }, {}], closeDate: '2026-06-05T00:00:00Z', lastMergeCommit: { commitId: 'm1' } }), { threads, caps, commits: [{ commitId: 'c1' }, { commitId: 'c2' }, {}] })) as O;
  assert.equal(m.pr.threads.length, 2);
  assert.equal(m.pr.threads[0].id, 4);
  assert.equal(m.pr.threads[0].more_comments, 1);
  assert.equal(m.pr.threads[0].comments[0].body, 'c'.repeat(10));
  assert.equal(m.pr.threads[0].comments[1].body, '');
  assert.equal(m.pr.comment_count, 5);
  assert.deepEqual(m.pr.x, { 'ado.comment_text_truncated': true, 'ado.description_truncated': true, 'ado.is_draft': true, 'ado.merge_status': 'conflicts', 'ado.threads_truncated': true, 'ado.commits_truncated': true });
  assert.deepEqual(m.pr.labels, ['a', 'b']);
  assert.deepEqual(m.pr.reviewers, [{ person: 'person:R', vote: 10 }, { person: 'person:S' }]);
  assert.equal(m.pr.description, 'long ');
  assert.equal(m.pr.closed, '2026-06-05T00:00:00.000Z');
  assert.equal(m.pr.merge_commit, 'm1');
  assert.deepEqual(m.pr.commit_shas, ['c1']);
  const plain = mapPullRequest(input(PR())) as O;
  assert.equal(plain.pr.x, undefined);
  assert.equal(plain.pr.description, undefined);
  assert.equal(plain.pr.closed, undefined);
});
