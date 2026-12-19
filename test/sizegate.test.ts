// sizeGate: when a forecast may print a number. No clock, no I/O.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sizeGate, MAX_UNSIZED } from '../lib/sizegate.ts';

test('MAX_UNSIZED is a quarter', () => assert.equal(MAX_UNSIZED, 0.25));

test('all missing is not ok', () => {
  const g = sizeGate(new Map(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(g, { ok: false, missing: 4, total: 4, message: 'no estimates: 4 of 4 open tickets have no size' });
});

test('1 of 4 missing is ok with the median message', () => {
  const g = sizeGate(new Map([['a', 1], ['b', 2], ['c', 3]]), ['a', 'b', 'c', 'd']);
  assert.deepEqual(g, { ok: true, missing: 1, total: 4, message: '1 of 4 open tickets have no size: the median size is used for them' });
});

test('2 of 4 missing is not ok', () => {
  const g = sizeGate(new Map([['a', 1], ['b', 2]]), ['a', 'b', 'c', 'd']);
  assert.equal(g.ok, false);
  assert.equal(g.missing, 2);
  assert.equal(g.message, 'no estimates: 2 of 4 open tickets have no size');
});

test('no keys is ok and silent', () => {
  assert.deepEqual(sizeGate(new Map(), []), { ok: true, missing: 0, total: 0, message: '' });
});

test('none missing is ok and silent', () => {
  assert.deepEqual(sizeGate(new Map([['a', 1]]), ['a']), { ok: true, missing: 0, total: 1, message: '' });
});

test('NaN, undefined, null, Infinity count as missing; 0 is present', () => {
  const sizes = new Map<string, number | null | undefined>([['a', Number.NaN], ['b', undefined], ['c', null], ['d', Number.POSITIVE_INFINITY], ['e', 0]]);
  const g = sizeGate(sizes, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(g.missing, 4);
  assert.equal(sizeGate(new Map([['a', 0]]), ['a']).missing, 0);
});

test('an epic parent is never counted as an unsized ticket, its tasks are', () => {
  const g = sizeGate(new Map([['sp:e/1', 3], ['sp:e/2', 3], ['sp:e/3', 3]]), ['sp:e', 'sp:e/1', 'sp:e/2', 'sp:e/3', 'sp:e/4']);
  assert.deepEqual(g, { ok: true, missing: 1, total: 4, message: '1 of 4 open tickets have no size: the median size is used for them' });
  assert.deepEqual(sizeGate(new Map(), ['sp:e', 'sp:f']), { ok: true, missing: 0, total: 0, message: '' });
});
