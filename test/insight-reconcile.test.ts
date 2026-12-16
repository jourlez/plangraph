// lib/insight/reconcile.ts: a load must equal what the source reports minus the known exclusions, and a difference is named.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, reconcileSets } from '../lib/insight/reconcile.ts';
import { buildJira } from './helpers/acme.ts';

const keysOf = (n: number, p = 'K'): string[] => Array.from({ length: n }, (_, i) => `${p}-${i + 1}`);

test('sets: equal sets are ok with nothing listed', () => {
  assert.deepEqual(reconcileSets(['a', 'b'], ['b', 'a'], []), { ok: true, missing: [], extra: [], excluded: [], unusedExclusions: [] });
});

test('sets: missing and extra keys are listed sorted', () => {
  const r = reconcileSets(['a', 'b', 'c'], ['c', 'z', 'y'], []);
  assert.deepEqual([r.ok, r.missing, r.extra], [false, ['a', 'b'], ['y', 'z']]);
});

test('sets: an excluded key that is expected and not loaded is explained', () => {
  const r = reconcileSets(['a', 'b', 'c'], ['a', 'c'], ['b']);
  assert.deepEqual([r.ok, r.missing, r.extra, r.excluded], [true, [], [], ['b']]);
});

test('sets: an excluded key that was loaded anyway is extra, so the exclusion cannot hide data', () => {
  const r = reconcileSets(['a', 'b'], ['a', 'b'], ['b']);
  assert.deepEqual([r.ok, r.extra], [false, ['b']]);
});

test('sets: an exclusion that is not in the expected set is reported unused and does not fail', () => {
  const r = reconcileSets(['a'], ['a'], ['q']);
  assert.deepEqual([r.ok, r.excluded, r.unusedExclusions], [true, [], ['q']]);
});

test('sets: duplicates collapse', () => {
  assert.equal(reconcileSets(['a', 'a'], ['a'], []).ok, true);
});

test('counts: ok when loaded equals expected minus exclusions', () => {
  const r = reconcile(62, 63, [{ key: 'ACME-17', reason: 'moved to WEB-20' }]);
  assert.deepEqual([r.ok, r.expected, r.actual, r.missing, r.extra, r.unexplained, r.messages], [true, 62, 62, [], [], [], []]);
  assert.deepEqual(r.excluded, [{ key: 'ACME-17', reason: 'moved to WEB-20' }]);
});

test('counts: a shortfall is a precise message with the arithmetic and no invented keys', () => {
  const r = reconcile(60, 63, [{ key: 'ACME-17', reason: 'moved' }]);
  assert.equal(r.ok, false);
  assert.deepEqual([r.unexplained, r.missing, r.extra], [[], [], []]);
  assert.deepEqual(r.messages, ['expected 63 from the source, minus 1 excluded = 62; loaded 60: 2 fewer than expected (keys unknown: only counts were given)']);
});

test('counts: a surplus says so', () => {
  const r = reconcile(65, 63, []);
  assert.deepEqual(r.messages, ['expected 63 from the source, minus 0 excluded = 63; loaded 65: 2 more than expected (keys unknown: only counts were given)']);
});

test('counts: an exclusion may carry a count for a list not named key by key', () => {
  const r = reconcile(57, 60, [{ count: 3, reason: 'moved or deleted keys, 3 on 2026-12-15' }]);
  assert.equal(r.ok, true);
  assert.equal(r.excluded.length, 1);
});

test('keys: unexplained difference lists the exact keys and says which side lacks them', () => {
  const r = reconcile(['A-1', 'A-2', 'A-9'], ['A-1', 'A-2', 'A-3', 'A-4'], [{ key: 'A-4', reason: 'moved' }]);
  assert.equal(r.ok, false);
  assert.deepEqual([r.missing, r.extra, r.unexplained], [['A-3'], ['A-9'], ['A-3', 'A-9']]);
  assert.deepEqual([r.expected, r.actual], [3, 3]);
  assert.deepEqual(r.messages, ['1 expected key not loaded: A-3', '1 loaded key not expected: A-9']);
});

test('keys: a loaded key that an exclusion says should be absent gets its own message', () => {
  const r = reconcile(['A-1', 'A-4'], ['A-1', 'A-4'], [{ key: 'A-4', reason: 'moved' }]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.messages, ['1 loaded key not expected: A-4', 'A-4 is excluded (moved) but was loaded']);
});

test('keys: long lists are cut to ten in the message but kept whole in the lists', () => {
  const r = reconcile([], keysOf(25), []);
  assert.equal(r.missing.length, 25);
  assert.match(r.messages[0]!, /^25 expected keys not loaded: K-1, K-2, K-3, K-4, K-5, K-6, K-7, K-8, K-9, K-10 and 15 more$/);
});

test('keys: results are sorted and do not depend on input order', () => {
  assert.deepEqual(reconcile(['b', 'a'], ['c', 'b', 'a'], []), reconcile(['a', 'b'], ['a', 'b', 'c'], []));
});

test('mixed: a count against a key list compares counts', () => {
  assert.equal(reconcile(2, ['a', 'b', 'c'], [{ key: 'c', reason: 'gone' }]).ok, true);
  assert.equal(reconcile(['a', 'b'], 3, [{ key: 'c', reason: 'gone' }]).ok, true);
});

test('an empty reason or a bad count is refused', () => {
  assert.throws(() => reconcile(1, 1, [{ key: 'a', reason: '' }]), /reason/);
  assert.throws(() => reconcile(-1, 1, []), /count/);
  assert.throws(() => reconcile(1, 1, [{ count: 0, reason: 'x' }]), /count/);
});

test('acme: the Jira load equals the source sequence minus the moved key', () => {
  const j = buildJira();
  const seq: string[] = [];
  for (const p of ['ACME', 'WEB']) { const max = Math.max(...j.order.filter((k) => k.startsWith(`${p}-`)).map((k) => Number(k.split('-')[1]))); for (let i = 1; i <= max; i++) seq.push(`${p}-${i}`); }
  const exclusions = j.movedKeys.map((m) => ({ key: m.from, reason: `moved to ${m.to}` }));
  const ok = reconcile(j.order, seq, exclusions);
  assert.deepEqual([ok.ok, ok.expected, ok.actual], [true, 61, 61]);
  assert.deepEqual(ok.excluded, [{ key: 'ACME-17', reason: 'moved to WEB-20' }]);
  const bad = reconcile(j.order, seq, []);
  assert.deepEqual([bad.ok, bad.missing, bad.messages], [false, ['ACME-17'], ['1 expected key not loaded: ACME-17']]);
  const lost = reconcile(j.order.filter((k) => k !== 'ACME-30'), seq, exclusions);
  assert.deepEqual([lost.ok, lost.unexplained], [false, ['ACME-30']]);
});
