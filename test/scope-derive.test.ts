// The burn-up without snapshots: scope and done points per day derived from the created and resolved dates of work items (lib/scope.ts deriveScope), and the burn-up line that says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { burnUpLine, deriveScope, snapshotRow } from '../lib/scope.ts';

const item = (created: string, resolved: string | null, points: number | null) => ({ created: `${created}T10:00:00.000Z`, resolved: resolved === null ? null : `${resolved}T09:00:00.000Z`, points });

test('deriveScope gives one row per day from the first creation to today; scope counts created items, done counts resolved ones', () => {
  const rows = deriveScope([item('2026-11-01', '2026-11-03', 3), item('2026-11-02', null, 5), item('2026-11-04', null, null)], '2026-11-04');
  assert.deepEqual(rows.map((r) => r.at), ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']);
  assert.deepEqual(rows.map((r) => [r.total_pts, r.done_pts, r.open_pts]), [[3, 0, 3], [8, 0, 8], [8, 3, 5], [8, 3, 5]]);
  assert.deepEqual(rows.map((r) => [r.open_n, r.done_n, r.unsized_n]), [[1, 0, 0], [2, 0, 0], [1, 1, 0], [2, 1, 1]]);
  assert.equal(rows[0]?.src, 'derived');
});

test('deriveScope is deterministic and leaves out items it cannot place: no valid creation day, created after today', () => {
  const items = [item('2026-11-01', null, 2), { created: 'garbage', resolved: null, points: 9 }, item('2027-01-01', null, 7)];
  assert.deepEqual(deriveScope(items, '2026-11-02'), deriveScope([...items].reverse(), '2026-11-02'));
  assert.equal(deriveScope(items, '2026-11-02').at(-1)?.total_pts, 2);
  assert.deepEqual(deriveScope([], '2026-11-02'), []);
  assert.deepEqual(deriveScope([{ created: 'x', resolved: null, points: 1 }], '2026-11-02'), []);
});

test('deriveScope: an item resolved before its creation day closes on its creation day; one resolved after today is still open today', () => {
  const rows = deriveScope([item('2026-11-02', '2026-11-01', 4), item('2026-11-01', '2026-12-01', 6)], '2026-11-03');
  assert.deepEqual(rows.map((r) => [r.at, r.done_pts, r.open_pts]), [['2026-11-01', 0, 6], ['2026-11-02', 4, 6], ['2026-11-03', 4, 6]]);
});

test('deriveScope keeps only the last 400 days but the totals still include everything before', () => {
  const rows = deriveScope([item('2025-01-01', null, 10), item('2026-06-01', null, 1)], '2026-11-04');
  assert.equal(rows.length, 400);
  assert.equal(rows[0]?.total_pts, 10);
  assert.equal(rows.at(-1)?.total_pts, 11);
});

const snap = (at: string): ReturnType<typeof snapshotRow> => snapshotRow(at, 'jira:t', [{ sp: 2, done: true }, { sp: 3, done: false }]);

test('burnUpLine: two snapshots win over derived rows; fewer use the derived series and say so; nothing says what is missing', () => {
  const derived = { rows: deriveScope([item('2026-11-01', '2026-11-02', 3), item('2026-11-01', null, 2)], '2026-11-03'), items: 2 };
  const exact = burnUpLine([snap('2026-11-01'), snap('2026-11-02')], derived);
  assert.match(exact, /^burn-up: scope 5 to 5 pts, done 2 to 2 pts \(2026-11-01 to 2026-11-02, 2 snapshots\)$/);
  const one = burnUpLine([snap('2026-11-01')], derived);
  assert.match(one, /^burn-up \(derived from the created and resolved dates of 2 Jira work items, with today's points; the daily scope snapshots replace it once there are 2\): scope 5 to 5 pts, done 0 to 3 pts \(2026-11-01 to 2026-11-03\)$/);
  assert.match(burnUpLine([], derived), /^burn-up \(derived from /);
  const none = burnUpLine([], null);
  assert.match(none, /^burn-up: needs 2 daily scope snapshots \(have 0\) or Jira work items in the history tier; each plangraph ingest fetch or ingest source jira adds one snapshot$/);
  assert.match(burnUpLine([], { rows: derived.rows.slice(0, 1), items: 1 }), /^burn-up: needs 2 daily scope snapshots \(have 0\)/, 'one derived day is not a series');
});
