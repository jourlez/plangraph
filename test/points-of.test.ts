import test from 'node:test';
import assert from 'node:assert/strict';
import { pointsOf } from '../lib/status-derive.ts';

test('pointsOf: a number or a numeric string is points; anything else is null', () => {
  assert.equal(pointsOf(3), 3);
  assert.equal(pointsOf(0), 0);
  assert.equal(pointsOf(' 2.5 '), 2.5);
  for (const bad of ['', '  ', 'x', '-1', -1, NaN, Infinity, null, undefined, {}, [], true]) assert.equal(pointsOf(bad), null, String(bad));
});
