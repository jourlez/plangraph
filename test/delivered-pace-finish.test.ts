// The forecast warning names the finish at the delivered pace (paceFinish) next to the plan's own last sprint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLines, paceFinish, paceOf } from '../lib/throughput.ts';

test('paceFinish: the open points over the delivered pace give a finish later than the plan, deterministic for a seed', () => {
  const pace = paceOf([300, 340, 350, 380], 6), a = paceFinish(pace, 5600, 1), b = paceFinish(pace, 5600, 1);
  assert.deepEqual(a, b);
  assert.ok(a !== null && a.p50 >= 14 && a.p50 <= 20 && a.p85 >= a.p50, JSON.stringify(a));
});
test('paceFinish: a pace of zero points has no answer', () => {
  assert.equal(paceFinish(paceOf([0, 0, 0], 3), 100, 1), null);
});
test('loadLines: the warning carries the P50 and P85 sprint, and stays as before without them', () => {
  const load = { points: 5850, first: 7, last: 15 };
  assert.equal(loadLines(load, 341, '6 finished sprints', 15, 6, 17)[1], 'warning: the plan asks 91% more per sprint than was delivered; at the delivered pace the open work ends near S21 (P85 S23), not S15');
  assert.equal(loadLines(load, 341, '6 finished sprints', 15, 6)[1], 'warning: the plan asks 91% more per sprint than was delivered; at the delivered pace the open work ends near S21, not S15');
  assert.equal(loadLines(load, 341, '6 finished sprints', null, 6)[1], 'warning: the plan asks 91% more per sprint than was delivered');
});
