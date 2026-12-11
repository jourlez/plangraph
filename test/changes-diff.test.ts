import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSchedules, movedCounts, slotRowsOf } from '../lib/changes.ts';
import { buildModel } from '../lib/model.ts';

const r = (key: string, owner: string, sprint: number, sp?: number) => ({ key, owner, sprint, ...(sp === undefined ? {} : { sp }) });

test('empty against empty: nothing moved, end 0', () => {
  assert.deepEqual(diffSchedules([], []), { added: [], removed: [], moved: [], endBefore: 0, endAfter: 0, perOwner: {} });
});
test('pure add and pure remove', () => {
  const add = diffSchedules([], [r('T-2', 'ana', 3, 5), r('T-1', 'ben', 1, 2)]);
  assert.deepEqual(add.added, ['T-1', 'T-2']); assert.deepEqual(add.removed, []); assert.equal(add.endAfter, 3);
  assert.deepEqual(add.perOwner, { ana: { before: 0, after: 5 }, ben: { before: 0, after: 2 } });
  const rem = diffSchedules([r('T-1', 'ben', 1, 2)], []);
  assert.deepEqual(rem.removed, ['T-1']); assert.equal(rem.endBefore, 1); assert.deepEqual(rem.perOwner, { ben: { before: 2, after: 0 } });
});
test('an owner change only: one moved row, sprint count 0, owner count 1, later 0', () => {
  const d = diffSchedules([r('T-1', 'ana', 2, 3)], [r('T-1', 'ben', 2, 3)]);
  assert.deepEqual(d.moved, [{ key: 'T-1', from: { owner: 'ana', sprint: 2 }, to: { owner: 'ben', sprint: 2 } }]);
  assert.deepEqual(movedCounts(d), { sprint: 0, owner: 1, later: 0 });
  assert.deepEqual(d.perOwner, { ana: { before: 3, after: 0 }, ben: { before: 0, after: 3 } });
});
test('later and earlier moves, end sprint before and after', () => {
  const d = diffSchedules([r('T-1', 'ana', 1), r('T-2', 'ana', 4)], [r('T-1', 'ana', 3), r('T-2', 'ana', 2)]);
  assert.deepEqual(movedCounts(d), { sprint: 2, owner: 0, later: 1 }); assert.equal(d.endBefore, 4); assert.equal(d.endAfter, 3);
});
test('slotRowsOf keeps the placed rows (non-empty owner, whole sprint) and reads sp from the ticket when there is one', () => {
  const m = buildModel({ tickets: [{ key: 'T-1', sp: 3 }, { key: 'T-2' }] });
  const rows = slotRowsOf(m, new Map([['T-1', { owner: 'ana', sprint: 2 }], ['T-2', { owner: '', sprint: 1 }], ['T-9', { owner: 'ben', sprint: 1 }], ['T-8', { owner: 'ben', sprint: null }]]));
  assert.deepEqual(rows, [{ key: 'T-1', owner: 'ana', sprint: 2, sp: 3 }, { key: 'T-9', owner: 'ben', sprint: 1 }]);
});
