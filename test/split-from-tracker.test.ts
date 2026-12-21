// lib/split-from-tracker.ts: the split list built from tracker issues titled "<title> (part n of m)".
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitsFromTracker } from '../lib/split-from-tracker.ts';
import type { TrackerIssue } from '../lib/split-from-tracker.ts';

const I = (key: string, title: string, points: number, description = '', parent = 'E-1'): TrackerIssue => ({ key, title, parent, points, description });

test('parts of one task: the linked issue first, the others by part number, each with its step range', () => {
  const r = splitsFromTracker([
    I('A-2', 'Deliver reports (part 2 of 3)', 3, 'part 2 of 3: steps 8-11'), I('A-1', 'Deliver reports (part 1 of 3)', 8, 'part 1 of 3: steps 1-7'), I('A-3', 'Deliver reports (part 3 of 3)', 2, 'part 3 of 3: steps 12 to 14'),
    I('B-1', 'Add billing', 5),
  ], new Map([['A-2', 'sp:a/7'], ['B-1', 'sp:a/9']]));
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.items, [{ task: 'sp:a/7', parts: [
    { title: 'Deliver reports', points: 3, jira: 'A-2', steps: [8, 11] }, { title: 'Deliver reports', points: 8, jira: 'A-1', steps: [1, 7] }, { title: 'Deliver reports', points: 2, jira: 'A-3', steps: [12, 14] },
  ] }]);
});

test('no step range on every part: no ranges at all; a group with no linked issue or two is skipped, a different parent is another group', () => {
  const none = splitsFromTracker([I('A-1', 'X (part 1 of 2)', 1, 'steps 1-3'), I('A-2', 'X (part 2 of 2)', 1, 'no steps here')], new Map([['A-1', 'sp:a/1']]));
  assert.equal(none.items[0]?.parts.some((p) => p.steps !== undefined), false);
  const bad = splitsFromTracker([I('A-1', 'X (part 1 of 2)', 1), I('A-2', 'X (part 2 of 2)', 1)], new Map());
  assert.equal(bad.items.length, 0);
  assert.match(bad.skipped[0] ?? '', /0 of its 2 issues are linked/);
  const two = splitsFromTracker([I('A-1', 'X (part 1 of 2)', 1), I('A-2', 'X (part 2 of 2)', 1)], new Map([['A-1', 'sp:a/1'], ['A-2', 'sp:a/2']]));
  assert.match(two.skipped[0] ?? '', /2 of its 2 issues/);
  const other = splitsFromTracker([I('A-1', 'X (part 1 of 2)', 1, '', 'E-1'), I('A-2', 'X (part 2 of 2)', 1, '', 'E-2')], new Map([['A-1', 'sp:a/1']]));
  assert.equal(other.items.length, 0, 'different parents are different groups of one issue each');
});
