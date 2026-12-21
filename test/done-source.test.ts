// One definition of done (lib/done.ts, src/commands/done-source.ts): the plan snapshot first, then the tracker cache; every reader agrees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { effectiveStatus } from '../lib/done.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { makeWorld } from './helpers/world.ts';
import type { World, WorldTicket } from './helpers/world.ts';

const tickets = (over: Partial<Record<string, Partial<WorldTicket>>> = {}): WorldTicket[] => [
  { key: 'sp:w/1', sp: 3, tracker: { xid: 'ECO-1', status: 'Done' }, ...over['sp:w/1'] },
  { key: 'sp:w/2', sp: 5, tracker: { xid: 'ECO-2', status: 'To Do' }, ...over['sp:w/2'] },
  { key: 'sp:w/3', sp: 2, ...over['sp:w/3'] },
];
const report = async (w: World, name: string): Promise<string> => {
  const out = path.join(w.root, name), r = await w.run(['docs', 'report', '--audience', 'client', '--out', out]);
  assert.equal(r.code, 0, r.err.join('\n'));
  return fs.readdirSync(out).map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
};

test('pure: effectiveStatus is the plan snapshot, else the tracker, else none', () => {
  assert.deepEqual(effectiveStatus('Done', 'To Do'), { status: 'Done', tier: 'plan' });
  assert.deepEqual(effectiveStatus('', 'Done'), { status: 'Done', tier: 'tracker' });
  assert.deepEqual(effectiveStatus(null, undefined), { status: '', tier: 'none' });
  assert.equal(effectiveStatus('  ', 'Done').tier, 'tracker');
});

test('world T (tracker only): report, status and forecast count the cache Done ticket', async () => {
  const w = await makeWorld({ tickets: tickets() });
  assert.match(await report(w, 'out-t'), /1 of 3 tasks are done/);
  assert.match(await w.text(['status']), /done 1\/3 tasks in the plan \(0 from plan snapshot, 1 from the tracker's fetch cache or history tier\)(?!; the tracker says)/);
  const f = await w.run(['forecast', '--velocity', '5,5']);
  assert.match(f.out.join('\n'), /remaining 7 pts/);
});

test('world T: a ticket that needs the cache-Done ticket is not blocked by it', async () => {
  const w = await makeWorld({ tickets: tickets() });
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'sp:w/2', producer: 'sp:w/1', kind: 'needs', note: '' }] as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const t = await w.text(['ticket', 'sp:w/2']);
  assert.match(t, /blockers: none/);
  assert.doesNotMatch(t, /WAITS|waiting/i);
  assert.match(await w.text(['status', '--ready']), /sp:w\/2/);
});

test('world P (plan snapshot only): inline Done counts, no cache needed', async () => {
  const w = await makeWorld({ tickets: tickets({ 'sp:w/1': { jira_status: 'Done', tracker: undefined as never }, 'sp:w/2': { tracker: undefined as never } }) });
  assert.match(await w.text(['status']), /done 1\/3 tasks in the plan \(1 from plan snapshot, 0 from the tracker's fetch cache or history tier\)/);
  assert.match(await report(w, 'out-p'), /1 of 3 tasks are done/);
});

test('world X (the two disagree): a reopening is the plan\'s word over a tracker Done, and drift still reports the tracker Done', async () => {
  const w = await makeWorld({ tickets: tickets() });
  assert.equal((await w.run(['record', 'reopen', 'sp:w/1', '--reason', 'searched every branch, no code'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await report(w, 'out-x'), /0 of 3 tasks are done/);
  const d = await w.run(['check', '--drift']);
  assert.equal((d.out.join('\n').match(/^DRIFT_DONE /gm) ?? []).length, 1, d.out.join('\n'));
});

test('plan lag: a task the tracker closed and the owner reopened is named in status, status --json, forecast and status --modules, and counted nowhere as done', async () => {
  const w = await makeWorld({ tickets: tickets(), commits: [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts'] }] });
  assert.equal((await w.run(['record', 'reopen', 'sp:w/1', '--reason', 'searched every branch, no code'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const lag = /the tracker says 1 more task \(3 pts\) is Done, still open in the plan: plangraph check --drift/;
  const s = await w.text(['status']);
  assert.match(s, /done 0\/3 tasks in the plan \(0 from plan snapshot, 0 from the tracker's fetch cache or history tier\); the tracker says 1 more task \(3 pts\) is Done, still open in the plan: plangraph check --drift$/m);
  const j = JSON.parse((await w.run(['status', '--json'])).out.join('\n')) as { data: { done: { done: number; lag: { tasks: number; pts: number } } } };
  assert.deepEqual([j.data.done.done, j.data.done.lag], [0, { tasks: 1, pts: 3 }]);
  const f = (await w.run(['forecast', '--velocity', '5,5'])).out.join('\n').split('\n');
  assert.match(f[0] as string, /^FORECAST /); assert.match(f[1] as string, /^the forecast counts these as open; the tracker says 1 more task \(3 pts\) is Done/);
  assert.match(f.join('\n'), lag);
  assert.match((await w.run(['forecast'])).out.join('\n'), /^FORECAST \[REFUSED[^\n]*\nthe forecast counts these as open; /, 'a refusal for thin history names the lag too');
  assert.match((await w.run(['forecast', '--risk', '--runs', '20'])).out.join('\n'), /^the simulation counts these as open; the tracker says 1 more task \(3 pts\) is Done/m);
  await w.run(['ingest', 'modules']);
  const m = await w.run(['status', '--modules']);
  assert.match(m.out.join('\n'), /^the figures above count the plan's own done; the tracker says 1 more task \(3 pts\) is Done, still open in the plan: plangraph check --drift$/m);
  assert.deepEqual((JSON.parse((await w.run(['status', '--modules', '--json'])).out.join('\n')) as { data: { lag: unknown } }).data.lag, { tasks: 1, pts: 3 });
});

test('plan lag: nothing is said when the plan and the tracker agree, or when the tracker alone supplied the done', async () => {
  for (const w of [await makeWorld({ tickets: tickets({ 'sp:w/1': { jira_status: 'Done' } }) }), await makeWorld({ tickets: tickets() })]) {
    assert.doesNotMatch(await w.text(['status']), /the tracker says/);
    assert.doesNotMatch((await w.run(['forecast', '--velocity', '5,5'])).out.join('\n'), /the tracker says/);
  }
});

test('record fingerprints --from-cache stores nothing (the status is derived from the tracker at build time) and the count stays', async () => {
  const w = await makeWorld({ tickets: tickets() });
  const r = await w.run(['record', 'fingerprints', '--from-cache']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /nothing stored; a task's status is derived from the tracker when the index is built/);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await report(w, 'out-c'), /1 of 3 tasks are done/);
});

test('record fingerprints --jira on the fetch cache says what to run instead', async () => {
  const w = await makeWorld({ tickets: tickets() });
  const r = await w.run(['record', 'fingerprints', '--jira', path.join(w.dir, 'cache', 'jira.jsonl')]);
  assert.equal(r.code, 2);
  assert.match(r.err[r.err.length - 1] ?? '', /try: plangraph record fingerprints --from-cache$/);
});

test('record fingerprints --from-flow closes a task a flow done recorded, only where the status is empty or not started', async () => {
  const w = await makeWorld({ tickets: tickets({ 'sp:w/1': { tracker: undefined as never }, 'sp:w/2': { tracker: { xid: 'ECO-2', status: 'To Do' } }, 'sp:w/3': { tracker: { xid: 'ECO-3', status: 'In Progress' } } }) });
  for (const k of ['sp:w/1', 'sp:w/2', 'sp:w/3']) {
    assert.equal((await w.run(['flow', 'claim', k, '--by', 'ana', '--force'])).code, 0);
    assert.equal((await w.run(['flow', 'done', k, '--by', 'ana', '--evidence', 'code:checked', '--force'])).code, 0);
  }
  const r = await w.run(['record', 'fingerprints', '--from-flow']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /done marker set from a recorded flow done for 2 ticket/, 'In Progress is never overridden');
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['status']), /done 2\/3 tasks in the plan/);
  assert.match((await w.run(['record', 'fingerprints', '--from-flow'])).out.join('\n'), /for 0 ticket/, 'running it again changes nothing');
});

test('record reopen keeps a ticket open against a tracker Done, and a sync does not put Done back until --undo', async () => {
  const w = await makeWorld({ tickets: tickets({ 'sp:w/1': { jira_status: 'Done' } }) });
  assert.equal((await w.run(['record', 'reopen', 'sp:w/1'])).code, 2, 'a reason is required');
  const r = await w.run(['record', 'reopen', 'sp:w/1', '--reason', 'searched every branch, no code']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal((await w.run(['record', 'reopen', 'sp:nope/9', '--reason', 'x'])).code, 2, 'an unknown ticket is refused');
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['status']), /done 0\/3 tasks in the plan/);
  assert.equal((await w.run(['record', 'fingerprints', '--from-cache'])).code, 0);
  assert.match(await w.text(['status']), /done 0\/3 tasks in the plan/, 'a sync stores nothing: the reopened ticket keeps the owner word');
  assert.equal((await w.run(['record', 'reopen', 'sp:w/1', '--undo'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['status']), /done 1\/3 tasks in the plan/);
});

test('a reopening older than the tracker\'s last change gives way to the tracker, a newer one stands', async () => {
  const w = await makeWorld({ tickets: tickets({ 'sp:w/1': { jira_status: 'Done', tracker: { xid: 'ECO-1', status: 'In Progress', updated: '2099-01-01T00:00:00.000Z' } } }) });
  assert.equal((await w.run(['record', 'reopen', 'sp:w/1', '--reason', 'no code found'])).code, 0);
  assert.equal((await w.run(['record', 'fingerprints', '--from-cache'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['ticket', 'sp:w/1']), /In Progress/, 'the tracker moved the issue after the reopening, so its status is the tracker\'s');
  const w2 = await makeWorld({ tickets: tickets({ 'sp:w/1': { jira_status: 'Done', tracker: { xid: 'ECO-1', status: 'Done', updated: '2020-01-01T00:00:00.000Z' } } }) });
  assert.equal((await w2.run(['record', 'reopen', 'sp:w/1', '--reason', 'no code found'])).code, 0);
  assert.equal((await w2.run(['record', 'fingerprints', '--from-cache'])).code, 0);
  assert.equal((await w2.run(['maintain', 'build'])).code, 0);
  assert.match(await w2.text(['status']), /done 0\/3 tasks/, 'a reopening newer than the tracker change keeps the task open');
});

test('check names a Done task that needs an open producer, without failing the check', async () => {
  const w = await makeWorld({ tickets: tickets({ 'sp:w/2': { jira_status: 'Done', tracker: undefined as never }, 'sp:w/3': { jira_status: 'To Do' } }) });
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'sp:w/2', producer: 'sp:w/3', kind: 'needs', note: '' }] as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const c = await w.run(['check']);
  assert.match(c.out.join('\n'), /DONE_OVER_OPEN sp:w\/2 is Done but needs sp:w\/3/);
});
