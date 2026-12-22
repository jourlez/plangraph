// A link's `lag`: the consumer starts that many sprints after the producer, in the verifier and the solver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkGap } from '../lib/handoff.ts';
import { buildModel } from '../lib/model.ts';
import { verifyPlan } from '../lib/verify.ts';

test('linkGap: the longer of the handoff delay and the lag', () => {
  const lags = new Map([['c\u0000p', 3]]);
  assert.equal(linkGap({}, lags, 'c', 'p', false), 3);
  assert.equal(linkGap({}, lags, 'c', 'p', true), 3);
  assert.equal(linkGap({}, lags, 'x', 'p', true), 1);
  assert.equal(linkGap({}, undefined, 'c', 'p', false), 0);
});

test('verify rejects a consumer placed inside the lag and accepts it after', () => {
  const tickets = [{ key: 'p', sp: 1 }, { key: 'c', sp: 1 }];
  const at = (sprint: number) => verifyPlan(buildModel({ tickets, edges: [{ consumer: 'c', producer: 'p', lag: 2 }], schedule: [{ key: 'p', owner: 'a', sprint: 1 }, { key: 'c', owner: 'a', sprint }] }));
  assert.ok(at(2).some((v) => v.code === 'HANDOFF'), 'one sprint later is inside the lag');
  assert.ok(!at(3).some((v) => v.code === 'HANDOFF'), 'two sprints later is past it');
});
