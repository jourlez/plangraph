// record verify: a task whose code was read and is built and merged is Done in the plan whatever the tracker still says, and the writer moves the tracker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { diffToTracker } from '../lib/tracker-changes.ts';
import type { DiffCfg, PlanTicket } from '../lib/tracker-changes.ts';
import { makeWorld } from './helpers/world.ts';

const T = (o: Partial<PlanTicket> & { key: string }): PlanTicket => ({ summary: o.key, epic: null, sp: null, owner: null, sprint: null, isEpic: !o.key.includes('/'), linked: null, ...o });
const CFG: DiffCfg = { push: [], project: 'ACME', issueType: 'Task', epicType: 'Epic', closed: new Set(['Done']), closeTo: 'Done', reopenTo: 'To Do', named: { close: [], setStatus: null, violators: [], closeViolators: false, deleteKeys: [], allowDelete: false } };
const state = (status: string) => new Map([['ACME-1', { key: 'ACME-1', summary: 's', status, assignee: '', points: undefined, sprint: undefined, updated: 'x' }]]);

test('diffToTracker: a verified task whose issue is open gets a transition to Done; a closed issue or an unverified task gets none', () => {
  const tickets = [T({ key: 'sp:a/1', linked: 'ACME-1' })];
  const t = diffToTracker({ tickets, reopened: new Set(), verified: new Set(['sp:a/1']) }, state('To Do'), CFG).filter((c) => c.op === 'transition');
  assert.deepEqual(t.map((c) => [c.key, c.fields.status]), [['ACME-1', 'Done']]);
  assert.deepEqual(diffToTracker({ tickets, reopened: new Set(), verified: new Set(['sp:a/1']) }, state('Done'), CFG).filter((c) => c.op === 'transition'), []);
  assert.deepEqual(diffToTracker({ tickets, reopened: new Set() }, state('To Do'), CFG).filter((c) => c.op === 'transition'), []);
});

const W = () => makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, tracker: { xid: 'ECO-1', status: 'To Do', updated: '2020-01-01T00:00:00.000Z' } }, { key: 'sp:w/2', sp: 2, tracker: { xid: 'ECO-2', status: 'To Do', updated: '2099-01-01T00:00:00.000Z' } }] });

test('record verify marks the task Done, the status refresh keeps it Done while the tracker has not moved, and a later tracker change wins', async () => {
  const w = await W();
  assert.equal((await w.run(['record', 'verify', 'sp:w/1'])).code, 2, 'evidence is required');
  const r = await w.run(['record', 'verify', 'sp:w/1', 'sp:w/2', '--evidence', 'read the code: merged on main']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal((await w.run(['record', 'fingerprints', '--from-cache'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['ticket', 'sp:w/1']), /proof: code_verified .*read the code/);
  const st = await w.text(['status']);
  assert.match(st, /done 1\/2 tasks/, 'sp:w/1 stays Done; sp:w/2 follows the tracker, which changed after the verification');
});

test('record verify --undo withdraws the verification and refuses a key the plan does not hold', async () => {
  const w = await W();
  assert.equal((await w.run(['record', 'verify', 'sp:w/1', '--evidence', 'x'])).code, 0);
  assert.equal((await w.run(['record', 'verify', 'sp:w/1', '--undo'])).code, 0);
  assert.equal((await w.run(['record', 'verify', 'sp:nope/1', '--evidence', 'x'])).code, 2);
});

test('check --done lists a verified task whose listed file changed in a later commit, and no other', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { execFileSync } = await import('node:child_process');
  const w = await makeWorld({
    tickets: [
      { key: 'sp:w/1', sp: 3, jira_status: 'To Do', files: ['src/a.ts'], tracker: { xid: 'PRJ-1', status: 'To Do' } },
      { key: 'sp:w/2', sp: 3, jira_status: 'To Do', files: ['src/b.ts'], tracker: { xid: 'PRJ-2', status: 'To Do' } },
    ],
    commits: [{ subject: 'PRJ-1 add a', files: ['src/a.ts'] }, { subject: 'PRJ-2 add b', files: ['src/b.ts'] }],
  });
  assert.equal((await w.run(['record', 'verify', 'sp:w/1', 'sp:w/2', '--evidence', 'read the code: merged on main'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const clean = (await w.run(['check', '--done'])).out.join('\n');
  assert.match(clean, /verified by reading: 2 task\(s\) with the commit they were read at; 0 had a listed file change since/);
  fs.writeFileSync(path.join(w.root, 'src/b.ts'), 'changed later\n');
  const g = (...a: string[]) => execFileSync('git', ['-C', w.root, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...a], { stdio: 'ignore' });
  g('add', 'src/b.ts'); g('commit', '-qm', 'later work');
  const out = (await w.run(['check', '--done'])).out.join('\n');
  assert.match(out, /verified by reading: 2 task\(s\) .*; 1 had a listed file change since \(read these again\):/);
  assert.match(out, /sp:w\/2 changed src\/b\.ts/);
  assert.ok(!/sp:w\/1 changed/.test(out), out);
});

test('check --done counts a task verified by reading apart, and --unfound never reopens it', async () => {
  const w = await makeWorld({
    tickets: [
      { key: 'sp:w/1', sp: 3, jira_status: 'Done', files: ['src/a.ts'], tracker: { xid: 'PRJ-1', status: 'Done' } },
      { key: 'sp:w/2', sp: 3, jira_status: 'Done', files: ['src/b.ts'], tracker: { xid: 'PRJ-2', status: 'Done' } },
      { key: 'sp:w/3', sp: 2, jira_status: 'Done', tracker: { xid: 'PRJ-3', status: 'Done' } },
    ],
    commits: [{ subject: 'PRJ-1 add a', files: ['src/a.ts'] }],
  });
  const before = (await w.run(['check', '--done'])).out.join('\n');
  assert.match(before, /done: 3 Done task\(s\) checked: 1 built, 0 partial, 1 not_found, 1 unchecked \(no file list\)\n?/);
  assert.ok(!/verified by reading,|, \d+ verified by reading/.test(before.split('\n')[0] as string), 'no verified part in the line while nothing is verified');
  assert.equal((await w.run(['record', 'verify', 'sp:w/2', 'sp:w/3', '--evidence', 'read the code: merged on main', '--allow-missing'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const after = await w.run(['check', '--done']);
  assert.match(after.out[0] as string, /1 built, 0 partial, 0 not_found, 0 unchecked \(no file list\), 2 verified by reading/);
  const reopen = await w.run(['record', 'reopen', '--unfound']);
  assert.match(reopen.out.join('\n'), /nothing to reopen/, 'a task whose code a person read is not reopened for a file search');
});

test('record verify refuses a task whose listed file is not in the repository, naming it, and --allow-missing overrides', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, files: ['src/a.ts', 'src/gone.ts'] }], commits: [{ subject: 'add a', files: ['src/a.ts'] }] });
  const r = await w.run(['record', 'verify', 'sp:w/1', '--evidence', 'read the code']);
  assert.equal(r.code, 4, 'refused');
  assert.match(r.err.join('\n'), /src\/gone\.ts/);
  assert.doesNotMatch(await w.text(['ticket', 'sp:w/1']), /code_verified/);
  assert.equal((await w.run(['record', 'verify', 'sp:w/1', '--evidence', 'the task retires src/gone.ts', '--allow-missing'])).code, 0);
});
