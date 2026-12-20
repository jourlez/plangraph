// check --done and record reopen --unfound: the report's less common branches (caps, cut note, no repository, usage errors, cascade).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import type { WorldTicket } from './helpers/world.ts';

const done = (n: number, extra: Partial<WorldTicket> = {}): WorldTicket => ({ key: `sp:w/${n}`, sp: 1, jira_status: 'Done', files: [`src/f${n}.ts`], tracker: { xid: `PRJ-${n}`, status: 'Done' }, ...extra });
const many = (count: number): WorldTicket[] => Array.from({ length: count }, (_, i) => done(i + 1));

test('check --done: an epic and an open task are not Done tasks, a Done task without file list is unchecked', async () => {
  const w = await makeWorld({
    epics: ['EP-1'],
    tickets: [done(1, { epic: 'EP-1', files: [] }), { key: 'sp:w/2', sp: 1, jira_status: 'To Do', files: ['src/open.ts'] }],
  });
  const r = await w.run(['check', '--done']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /done: 1 Done task\(s\) checked: 0 built, 0 partial, 0 not_found, 1 unchecked/);
  assert.doesNotMatch(out, /not_found \(|sample of/);
});

test('check --done: a Done task with no tracker link is judged on its files alone and listed without a key', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 1, jira_status: 'Done', files: ['src/none.ts'] }, { key: 'sp:w/2', sp: 1, jira_status: 'Done', files: ['src/here.ts'] }], commits: [{ subject: 'add here', files: ['src/here.ts'] }] });
  const out = (await w.run(['check', '--done'])).out.join('\n');
  assert.match(out, /1 partial, 1 not_found/);
  assert.match(out, /^sp:w\/1 not_found$/m, 'no tracker key after the verdict');
  assert.match(out, /sp:w\/2 partial/);
  assert.match(out, /sample of 1 verdicts/);
});

test('check --done: more than 30 not_found are capped, --verbose lifts the cap to 200', async () => {
  const w = await makeWorld({ tickets: many(35) });
  const out = (await w.run(['check', '--done'])).out.join('\n');
  assert.match(out, /35 not_found/);
  assert.match(out, /5 more not shown/);
  const v = (await w.run(['check', '--done', '--verbose'])).out.join('\n');
  assert.doesNotMatch(v, /more not shown/);
  assert.match(v, /sp:w\/9 not_found PRJ-9/);
});

test('check --done --verbose: past 200 not_found the list is still cut', async () => {
  const w = await makeWorld({ tickets: many(205) });
  const v = (await w.run(['check', '--done', '--verbose'])).out.join('\n');
  assert.match(v, /5 more not shown/);
});

test('check --done: with no git repository there is no file listing and the report says the commit pass was cut', async () => {
  const w = await makeWorld({ tickets: [done(1)] });
  fs.rmSync(path.join(w.root, '.git'), { recursive: true, force: true });
  const r = await w.run(['check', '--done']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /1 not_found/);
  assert.match(out, /git log failed or took longer than the time allowed/);
});

test('record reopen --unfound: nothing to reopen says so and changes nothing', async () => {
  const w = await makeWorld({ tickets: [done(1, { files: [] })] });
  const r = await w.run(['record', 'reopen', '--unfound']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(r.out.includes('nothing to reopen'));
  assert.match(await w.text(['status']), /done 1\/1/);
});

test('record reopen --unfound: without a Done consumer it reopens without --cascade', async () => {
  const w = await makeWorld({ tickets: [done(1), done(2, { files: ['src/f2.ts'] })], commits: [{ subject: 'PRJ-2 f2', files: ['src/f2.ts'] }] });
  const r = await w.run(['record', 'reopen', '--unfound']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /reopened 1 task\(s\); run `plangraph maintain build`/);
});

test('record reopen --unfound: usage errors', async () => {
  const w = await makeWorld({ tickets: [done(1)] });
  const cascade = await w.run(['record', 'reopen', '--cascade', 'sp:w/1']);
  assert.equal(cascade.code, 2);
  assert.match(cascade.err.join('\n'), /--cascade goes with --unfound/);
  for (const extra of [['sp:w/1'], ['--reason', 'x'], ['--undo']]) {
    const r = await w.run(['record', 'reopen', '--unfound', ...extra]);
    assert.equal(r.code, 2, extra.join(' '));
    assert.match(r.err.join('\n'), /--unfound takes no key/);
  }
});

test('record reopen --unfound: the refusal names at most five consumers and then dots; --cascade reopens them all', async () => {
  const { readStoreAt } = await import('../lib/planstore.ts');
  const consumers = Array.from({ length: 7 }, (_, i) => done(i + 2, { files: [`src/c${i}.ts`], tracker: { xid: `PRJ-${i + 2}`, status: 'Done' } }));
  const w = await makeWorld({ tickets: [done(1), ...consumers], commits: consumers.map((c, i) => ({ subject: `PRJ-${i + 2} c`, files: [`src/c${i}.ts`] })) });
  readStoreAt(w.dir).addRows('edge', consumers.map((c) => ({ consumer: c.key, producer: 'sp:w/1', kind: 'needs', note: '' })) as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const refuse = await w.run(['record', 'reopen', '--unfound']);
  assert.equal(refuse.code, 2);
  assert.match(refuse.err.join('\n'), /7 Done task\(s\) need a task that would be reopened \(.*, \.\.\.\); run with --cascade/);
  const ok = await w.run(['record', 'reopen', '--unfound', '--cascade']);
  assert.equal(ok.code, 0, ok.err.join('\n'));
  assert.match(ok.out.join('\n'), /reopened 1 task\(s\) and 7 that need them/);
});

test('check --done -v lists the partial verdicts', async () => {
  const w = await makeWorld({
    tickets: [{ key: 'sp:w/1', sp: 3, jira_status: 'Done', files: ['src/d.ts'], tracker: { xid: 'PRJ-4', status: 'Done' } }],
    commits: [{ subject: 'misc work', files: ['src/d.ts'] }],
  });
  const r = await w.run(['check', '--done', '-v']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /sp:w\/1 partial PRJ-4/);
});
