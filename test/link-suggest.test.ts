// suggestLinks: which tracker issues belong to which plan task, by title, with no title pattern built in (the strip pattern is the caller's).
import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestLinks, trackMapOf, TRACK_MAP_ID_PATTERN } from '../lib/link-suggest.ts';

const T = (key: string, title: string, sp: number | null = null, linked: string | null = null) => ({ key, title, sp, linked });
const I = (key: string, title: string, points: number | null = null, status = 'To Do') => ({ key, title, points, status });
const opts = (strip: RegExp | null = null, minScore = 0.8, ignore: string[] = []) => ({ strip, minScore, ignore: new Set(ignore) });
const PART = /\(part \d+ of \d+\)/g;

test('issues that differ only by a part suffix make one violator when the strip pattern removes it', () => {
  const r = suggestLinks([T('sp:a/1', 'Reports', 8)], [I('PRJ-1', 'Reports (part 1 of 3)', 3), I('PRJ-2', 'Reports (part 2 of 3)', 3), I('PRJ-3', 'Reports (part 3 of 3)', 3)], opts(PART));
  assert.deepEqual(r.violators, [{ task: 'sp:a/1', keep: 'PRJ-1', extra: ['PRJ-2', 'PRJ-3'] }]);
  assert.deepEqual(r.pointsGap, [{ task: 'sp:a/1', plan: 8, tracker: 9 }]);
  assert.deepEqual(r.orphans, []);
});

test('with no strip pattern the same titles are not grouped, so nothing is built in', () => {
  const r = suggestLinks([T('sp:a/1', 'Reports', 8)], [I('PRJ-1', 'Reports (part 1 of 3)'), I('PRJ-2', 'Reports (part 2 of 3)')], opts(null, 0.9));
  assert.deepEqual(r.violators, []);
  assert.equal(r.orphans.length, 2);
});

test('a unique title is a suggested link, and a linked task keeps its issue as the one to keep', () => {
  const r = suggestLinks([T('sp:a/1', 'Billing export'), T('sp:a/2', 'Audit log', null, 'PRJ-9')], [I('PRJ-1', 'Billing export'), I('PRJ-9', 'Audit log'), I('PRJ-10', 'Audit log')], opts());
  assert.deepEqual(r.suggested, [{ task: 'sp:a/1', key: 'PRJ-1', score: 1 }]);
  assert.deepEqual(r.violators, [{ task: 'sp:a/2', keep: 'PRJ-9', extra: ['PRJ-10'] }]);
});

test('an issue that two tasks match equally is an orphan, never guessed', () => {
  const r = suggestLinks([T('sp:a/1', 'Export'), T('sp:b/1', 'Export')], [I('PRJ-1', 'Export')], opts());
  assert.deepEqual(r.suggested, []);
  assert.equal(r.orphans[0]?.key, 'PRJ-1');
});

test('an ignored key is not reported, an unrelated issue is an orphan with its nearest task', () => {
  const r = suggestLinks([T('sp:a/1', 'Billing export')], [I('PRJ-1', 'Office move'), I('PRJ-2', 'Billing')], opts(null, 0.8, ['PRJ-1']));
  assert.deepEqual(r.orphans.map((o) => o.key), ['PRJ-2']);
  assert.equal(r.orphans[0]?.nearest, 'sp:a/1');
});

test('the track map writes the first key under the task id and the others as parts, in the pattern record link plan accepts', () => {
  const r = suggestLinks([T('sp:slug/4', 'Reports', 8), T('sp:slug/5', 'Billing', 2)], [I('PRJ-1', 'Reports (part 1 of 2)'), I('PRJ-2', 'Reports (part 2 of 2)'), I('PRJ-3', 'Billing')], opts(PART));
  const m = trackMapOf(r);
  assert.deepEqual(m, { 'T:slug#4': 'PRJ-1', 'T:slug#4.p1': 'PRJ-2', 'T:slug#5': 'PRJ-3' });
  assert.ok(new RegExp(TRACK_MAP_ID_PATTERN).test('T:slug#4.p1'));
});

test('a task with tracker points that all agree has no points gap', () => {
  const r = suggestLinks([T('sp:a/1', 'Billing', 3, 'PRJ-1')], [I('PRJ-1', 'Billing', 3)], opts());
  assert.deepEqual(r.pointsGap, []);
});

test('extras that are all closed are history: no violator, and the first open part is the one to keep', () => {
  const closed = new Set(['Done']);
  const o = { ...opts(PART), closed };
  const done = suggestLinks([T('sp:a/1', 'Reports', 8)], [I('PRJ-1', 'Reports (part 1 of 2)', 4, 'Done'), I('PRJ-2', 'Reports (part 2 of 2)', 4, 'Done')], o);
  assert.deepEqual(done.violators, []);
  assert.deepEqual(done.suggested, [{ task: 'sp:a/1', key: 'PRJ-1', score: 1 }], 'an unlinked task still gets its link');
  const mixed = suggestLinks([T('sp:a/1', 'Reports', 8)], [I('PRJ-1', 'Reports (part 1 of 3)', 3, 'Done'), I('PRJ-2', 'Reports (part 2 of 3)', 3, 'To Do'), I('PRJ-3', 'Reports (part 3 of 3)', 2, 'To Do')], o);
  assert.deepEqual(mixed.violators, [{ task: 'sp:a/1', keep: 'PRJ-2', extra: ['PRJ-1', 'PRJ-3'] }]);
});
