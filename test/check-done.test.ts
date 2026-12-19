// check --done: is the code of a Done task there? Pure verdicts first, then real runs through the test world (a git repo with commits and a tracker cache).
import test from 'node:test';
import assert from 'node:assert/strict';
import { doneVerdict, cascadeOf } from '../lib/done-evidence.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { makeWorld } from './helpers/world.ts';

test('pure: a task with no file list is unchecked, never reopened', () => {
  assert.equal(doneVerdict({ files: [], present: [], keyed: [] }), 'unchecked');
});
test('pure: built needs a listed file that exists and a keyed commit that touched a listed path', () => {
  assert.equal(doneVerdict({ files: ['a.ts'], present: ['a.ts'], keyed: ['a.ts', 'z.ts'] }), 'built');
});
test('pure: files that exist but no keyed commit touching them is partial, so is a keyed commit with no file present', () => {
  assert.equal(doneVerdict({ files: ['a.ts'], present: ['a.ts'], keyed: [] }), 'partial');
  assert.equal(doneVerdict({ files: ['a.ts'], present: [], keyed: ['a.ts'] }), 'partial');
});
test('pure: no listed file present and no keyed commit is not_found', () => {
  assert.equal(doneVerdict({ files: ['a.ts'], present: [], keyed: [] }), 'not_found');
});
test('pure: the cascade lists the Done consumers of the tasks to reopen that are not reopened themselves', () => {
  const edges = [{ consumer: 'c1', producer: 'p' }, { consumer: 'c2', producer: 'p' }, { consumer: 'c3', producer: 'q' }];
  assert.deepEqual(cascadeOf(['p'], edges, new Set(['c1', 'c3'])), ['c1']);
});

const W = () => makeWorld({
  tickets: [
    { key: 'sp:w/1', sp: 3, jira_status: 'Done', files: ['src/a.ts'], tracker: { xid: 'PRJ-1', status: 'Done' } },
    { key: 'sp:w/2', sp: 3, jira_status: 'Done', files: ['src/b.ts'], tracker: { xid: 'PRJ-2', status: 'Done' } },
    { key: 'sp:w/3', sp: 2, jira_status: 'Done', tracker: { xid: 'PRJ-3', status: 'Done' } },
    { key: 'sp:w/4', sp: 2, jira_status: 'Done', files: ['src/d.ts'], tracker: { xid: 'PRJ-4', status: 'Done' } },
    { key: 'sp:w/5', sp: 2, jira_status: 'Done', files: ['src/e.ts'], tracker: { xid: 'PRJ-5', status: 'Done' } },
  ],
  commits: [{ subject: 'PRJ-1 add a', files: ['src/a.ts'] }, { subject: 'misc work', files: ['src/d.ts'] }, { subject: 'PRJ-5 add e', files: ['src/e.ts'] }],
});

test('check --done gives each Done task a verdict and reopens nothing without --write', async () => {
  const w = await W();
  const r = await w.run(['check', '--done']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /done: 5 Done task\(s\) checked: 2 built, 1 partial, 1 not_found, 1 unchecked/);
  assert.match(out, /sp:w\/2 not_found/);
  assert.match(await w.text(['status']), /done 5\/5/);
});

test('check --done --write reopens a not_found task and refuses while a Done consumer needs it unless --cascade', async () => {
  const w = await W();
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'sp:w/5', producer: 'sp:w/2', kind: 'needs', note: '' }] as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const refuse = await w.run(['check', '--done', '--write']);
  assert.equal(refuse.code, 2);
  assert.match(refuse.err.join('\n'), /sp:w\/5/);
  const ok = await w.run(['check', '--done', '--write', '--cascade']);
  assert.equal(ok.code, 0, ok.err.join('\n'));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['status']), /done 3\/5/);
  assert.match(await w.text(['ticket', 'sp:w/2']), /proof: reopened .*no listed file/);
});

test('check --paths separates present files, new files, and paths with two or more directory levels that exist nowhere', async () => {
  const w = await makeWorld({
    tickets: [{ key: 'sp:w/1', sp: 2, files: ['src/a.ts', 'src/new.ts', 'zzz/deep/x.ts'] }, { key: 'sp:w/2', sp: 1, jira_status: 'Done', files: ['gone/y.ts'] }],
    commits: [{ subject: 'add a', files: ['src/a.ts'] }],
  });
  const r = await w.run(['check', '--paths']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /paths: 3 listed by 1 open task\(s\): 1 present, 1 new \(at most one new directory level\), 1 two or more new directory levels/);
  assert.match(out, /sp:w\/1 zzz\/deep\/x\.ts/);
  assert.doesNotMatch(out, /gone\/y\.ts/, 'a Done task is not listed');
});
