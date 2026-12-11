import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { buildReview, commitVersion } from '../lib/review.ts';

after(() => cleanupWorlds());
const row = (key: string, owner: string, sprint: number) => ({ key, owner, sprint });
// T-1 15 (ana) and T-2 10 (ben) are done; T-3 10 (ana) and T-5 5 (ben) are open; sp:demo/4 (10, ana) was added in the sprint and is done (an sp: task: it needs no placement before)
const TICKETS = [{ key: 'T-1', sp: 15, jira_status: 'Done' }, { key: 'T-2', sp: 10, jira_status: 'Done' }, { key: 'T-3', sp: 10 }, { key: 'sp:demo/4', sp: 10, jira_status: 'Done' }, { key: 'T-5', sp: 5 }];
const V1 = [['T-1', 'ana', 2], ['T-2', 'ben', 2], ['T-3', 'ana', 2], ['T-5', 'ben', 2]] as Array<[string, string, number]>;   // the plan before the sprint: 40 points in sprint 2, sp:demo/4 not placed
const V2 = [...V1, ['sp:demo/4', 'ana', 2]] as Array<[string, string, number]>;                                                  // mid-sprint: sp:demo/4 is placed in sprint 2
const asFile = (rows: Array<[string, string, number]>) => rows.map(([item, owner, sprint]) => ({ item, owner, sprint }));
// The schedules are loaded first and the sprint rows are written after them: `maintain schedule` refuses open tickets in a closed sprint (SPRINT_CLOSED, Task 11), and the review is about a sprint that is already over.
function review(early: boolean, sprint: Record<string, unknown> = { n: 2, state: 'closed', start: '2026-11-30', end: '2026-12-11' }) {
  const w = makeWorld({ tickets: TICKETS, people: [{ id: 'ana' }, { id: 'ben' }], schedule: V1 });
  if (early) assert.equal(w.runAt('2026-11-20T10:00:00Z', 'maintain', 'schedule', w.file('a.json', asFile(V1)), 'plan-0').status, 0);
  const b = w.runAt('2026-12-03T10:00:00Z', 'maintain', 'schedule', w.file('b.json', asFile(V2)), early ? 'before-sprint-2' : 'plan-0'); assert.equal(b.status, 0, b.stderr);
  const rec = (row: Record<string, unknown>) => { const a = ['record', 'sprint', String(row.n), ...(row.state !== undefined ? ['--state', String(row.state)] : []), ...(row.start !== undefined ? ['--start', String(row.start), '--end', String(row.end)] : [])]; const r = w.run(...a); assert.equal(r.status, 0, r.stderr); };
  rec({ n: 1, state: 'closed', start: '2026-11-16', end: '2026-11-29' }); rec(sprint);
  assert.equal(w.run('maintain', 'build').status, 0);
  return w;
}

test('commitVersion: the last version dated on or before the start; none without a date', () => {
  const vs = [{ name: 'a', at: '', rows: [] }, { name: 'b', at: '2026-11-20T10:00:00Z', rows: [] }, { name: 'c', at: '2026-11-30T09:00:00Z', rows: [] }, { name: 'current', at: '2026-12-03T10:00:00Z', rows: [] }];
  assert.equal(commitVersion(vs, '2026-11-30')?.name, 'c'); assert.equal(commitVersion(vs, '2026-11-25')?.name, 'b'); assert.equal(commitVersion(vs, '2026-11-01'), null); assert.equal(commitVersion(vs, null), null);
});
test('buildReview: committed, added, done, carried over, say/do and per person', () => {
  const tickets = new Map([['T-1', { sp: 15, closed: true }], ['T-2', { sp: 10, closed: true }], ['T-3', { sp: 10, closed: false }], ['T-4', { sp: 10, closed: true }], ['T-5', { sp: 5, closed: false }], ['T-6', { sp: 6, closed: false, dropped: true }]]);
  const before = [row('T-1', 'ana', 2), row('T-2', 'ben', 2), row('T-3', 'ana', 2), row('T-5', 'ben', 2), row('T-6', 'ben', 2), row('T-4', 'ana', 3)], now = [row('T-1', 'ana', 2), row('T-2', 'ben', 2), row('T-3', 'ana', 2), row('T-5', 'ben', 2), row('T-4', 'ana', 2)];
  const r = buildReview({ sprint: { n: 2, state: 'closed', start: '2026-11-30', end: '2026-12-11' }, tickets, versions: [{ name: 'before-sprint-2', at: '2026-11-20T10:00:00Z', rows: before }, { name: 'current', at: '2026-12-03T10:00:00Z', rows: now }] }, '2026-12-20');
  assert.deepEqual([r.committed, r.done, r.sayDo, r.added, r.over], [46, 35, 76, 10, true]);
  assert.deepEqual(r.carried, { points: 15, keys: ['T-3', 'T-5'] }); assert.deepEqual(r.descoped, { points: 6, keys: ['T-6'] });
  assert.deepEqual(r.people, [{ person: 'ana', committed: 25, done: 25, carried: 10 }, { person: 'ben', committed: 21, done: 10, carried: 5 }]);
});
test('buildReview without a commit version: committed, added and say/do are unknown, carried over still comes from the current plan', () => {
  const r = buildReview({ sprint: { n: 2, start: '2026-11-30' }, tickets: new Map([['T-1', { sp: 4, closed: false }]]), versions: [{ name: 'current', at: '2026-12-03T10:00:00Z', rows: [row('T-1', 'ana', 2)] }] }, '2026-12-09');
  assert.deepEqual([r.committed, r.sayDo, r.added, r.carried.points, r.over], [null, null, null, 4, false]);
});

test('status --sprint 2 --review: committed 40, done 35, added 10, carried over 15, say/do 88%', () => {
  const r = review(true).run('status', '--sprint', '2', '--review'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'sprint 2 review (2026-11-30 to 2026-12-11, closed)', 'committed 40 (schedule version before-sprint-2, loaded 2026-11-20)', 'done 35, say/do 88%', 'added 10, carried over 15 (2 tickets)',
    'by person:', '  ana: committed 25, done 25, carried 10', '  ben: committed 15, done 10, carried 5', 'carried over: T-3 T-5']);
  const j = review(true).json('status', '--sprint', '2', '--review').data;
  assert.deepEqual([j.committed, j.done, j.sayDo, j.added, j.carried.points, j.commitVersion.name], [40, 35, 88, 10, 15, 'before-sprint-2']);
});
test('a sprint with no version before its start has an unknown commitment, never equal to done', () => {
  const r = review(false).run('status', '--sprint', '2', '--review'); assert.equal(r.status, 0, r.stderr);
  const l = r.stdout.trimEnd().split('\n');
  assert.equal(l[1], 'committed unknown (no schedule version is dated on or before 2026-11-30; load plans with maintain schedule before a sprint starts)');
  assert.equal(l[2], 'done 35, say/do unknown'); assert.equal(l[3], 'added unknown, carried over 15 (2 tickets)');
});
test('a sprint without dates, a sprint that is not over, a sprint with no row, an empty sprint', () => {
  const noDates = review(true, { n: 2, state: 'closed' }).run('status', '--sprint', '2', '--review').stdout.split('\n');
  assert.equal(noDates[0], 'sprint 2 review (closed)'); assert.equal(noDates[1], 'committed unknown (sprint 2 has no start date: record sprint 2 --start DATE --end DATE)');
  const live = review(true, { n: 2, state: 'active', start: '2026-11-30', end: '2026-12-13' }).run('status', '--sprint', '2', '--review').stdout.split('\n');
  assert.equal(live[0], 'sprint 2 review (2026-11-30 to 2026-12-13, active)'); assert.equal(live[1], '(sprint not over: figures are as of 2026-12-09)');
  const w = review(true); const none = w.run('status', '--sprint', '9', '--review'); assert.equal(none.status, 1); assert.equal(none.stdout.trim(), 'sprint 9 review: no tickets');
  assert.equal(w.run('status', '--review').status, 2);
});
test('--sprint current works with --review', () => {
  const w = review(true, { n: 2, state: 'active', start: '2026-11-30', end: '2026-12-13' });
  assert.equal(w.run('status', '--sprint', 'current', '--review').stdout, w.run('status', '--sprint', '2', '--review').stdout);
});
test('a dropped ticket is counted as dropped from the sprint, not as carried over', () => {
  const w = review(true);
  assert.equal(w.run('record', 'drop', 'T-5', '--reason', 'cut').status, 0); assert.equal(w.run('maintain', 'build').status, 0);
  const r = w.run('status', '--sprint', '2', '--review').stdout; assert.match(r, /^dropped from the sprint: 1 ticket \(5 SP\)$/m); assert.match(r, /^added 10, carried over 10 \(1 tickets?\)$/m);
});
test('record history stores committed beside planned and done', () => {
  const obs = (xid: string, f: Record<string, string>) => ({ sys: 'jira:alpha', xid, type: 'ticket', fields: { summary: `about ${xid}`, ...f }, links: [], fp: Buffer.from(xid).toString('hex').padEnd(16, '0').slice(0, 16), seen: '2026-12-04' });
  const w = makeWorld({ tickets: [{ key: 'T-1', sp: 3, jira_status: 'Done' }], schedule: [['T-1', 'ana', 1]], sprints: [{ n: 1, state: 'closed', start: '2026-11-16', end: '2026-11-29' }], cache: [obs('E-1', { status: 'Done', sprint_name: 'Team Sprint 1', sprint_state: 'closed', sprint: '11', story_points: '3' })] });
  assert.equal(w.runAt('2026-11-10T10:00:00Z', 'maintain', 'schedule', w.file('a.json', [{ item: 'T-1', owner: 'ana', sprint: 1 }]), 'plan-0').status, 0);
  const r = w.run('record', 'history', '--write'); assert.equal(r.status, 0, r.stderr);
  const rows = fs.readFileSync(path.join(w.dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ sprint: 1, planned: 3, done: 3, source: 'tracker', committed: 3 }]);
  const nov = makeWorld({ tickets: [{ key: 'T-1', sp: 3 }], schedule: [['T-1', 'ana', 1]], sprints: [{ n: 1, state: 'closed', start: '2026-11-16', end: '2026-11-29' }], cache: [obs('E-1', { status: 'Done', sprint_name: 'Team Sprint 1', sprint_state: 'closed', sprint: '11', story_points: '3' })] });
  nov.run('record', 'history', '--write');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(nov.dir, 'history.jsonl'), 'utf8').trim()), { sprint: 1, planned: 3, done: 3, source: 'tracker' }, 'no dated version: no committed');
});
