// test/assure/slices.ts: the exhaustive families split over processes check exactly the instances of the undivided run.
// Covered: at the quick bounds the slices of verify and whatif, for several slice counts, add up to the counts of the undivided run and their positions are disjoint and complete;
// the sums refuse a lost, a repeated and a swapped instance; a counterexample found in a slice's process reaches the caller; the number of slices; pinned counts.
// NOT covered: the full bounds (`npm run assure`, which checks the pinned counts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Slice, inProcesses, joined, pinned, sliceCount, sliced, spread } from './assure/slices.ts';
import { assureVerify } from './assure/verify.assure.ts';
import { assureWhatif } from './assure/whatif.assure.ts';

test('the slices take every position exactly once', () => {
  for (const total of [1, 2, 3, 16]) {
    const seen: number[] = [];
    const parts = Array.from({ length: total }, (_, i) => { const s = new Slice(i, total); for (let at = 0; at < 5000; at++) if (s.take()) seen.push(at); return { counts: { n: s.taken }, walked: s.walked, taken: s.taken, sum: s.sum }; });
    assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: 5000 }, (_, k) => k));
    assert.deepEqual(joined(parts), { n: 5000 });
    assert.ok(Math.max(...parts.map((p) => p.taken)) < (5000 / total) * 1.3, 'about equal shares');
  }
});

test('joined refuses a lost, a repeated and a swapped instance, and slices that walked different lists', () => {
  const p = (walked: number, taken: number, sum: number) => ({ counts: { n: taken }, walked, taken, sum });
  assert.deepEqual(joined([p(4, 2, 3), p(4, 2, 3)]), { n: 4 });
  assert.throws(() => joined([p(4, 2, 3), p(4, 1, 1)]), /as many instances/);
  assert.throws(() => joined([p(4, 2, 3), p(4, 3, 5)]), /as many instances/);
  assert.throws(() => joined([p(4, 2, 3), p(4, 2, 2)]), /each instance once/);
  assert.throws(() => joined([p(4, 2, 3), p(5, 2, 3)]), /whole enumeration/);
});

test('verify and whatif in processes give the counts of the undivided run', async () => {
  assert.deepEqual(await sliced('./verify.assure.ts', 'assureVerify', 'quick', [], 3), assureVerify('quick'));
  for (const part of ['verdict', 'repair'] as const) assert.deepEqual(await sliced('./whatif.assure.ts', 'assureWhatif', 'quick', [[part]], 2), assureWhatif('quick', [part]));
});

test('a failure in a slice reaches the caller with its text; a process that dies is an error', async () => {
  await assert.rejects(inProcesses('./slices.ts', 'sliceCount', [['quick'], ['full', 4, 'nonsense']]), /ASSURE_SLICES needs a positive integer/);
  await assert.rejects(inProcesses('node:process', 'exit', [[0]]), /ended without a result/);
  await assert.rejects(spread('./slices.ts', 'nothing', [1, 2], 2), /not a function/);
});

test('sliceCount and pinned', () => {
  assert.deepEqual([sliceCount('quick', 32), sliceCount('full', 32, undefined), sliceCount('full', 4, undefined), sliceCount('full', 1, undefined), sliceCount('full', 64, undefined), sliceCount('full', 4, '3')], [1, 8, 1, 1, 8, 3]);
  assert.throws(() => sliceCount('full', 4, '0'), /positive integer/);
  assert.throws(() => pinned('full', { n: 1 }, { n: 2 }), /number of instances changed/);
  assert.deepEqual(pinned('quick', { n: 1 }, { n: 2 }), { n: 1 });
});
