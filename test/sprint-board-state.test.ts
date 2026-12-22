import test from 'node:test';
import assert from 'node:assert/strict';

import { sprintBoard, sprintStateOf, sprintWindows, sprintNumberOf } from '../lib/graph/sprint.ts';
import { mergeSprintRows, trackerSprintStates } from '../lib/sprint-now.ts';
import { sprintIsClosed } from '../lib/graph/blockers.ts';
import type { Model } from '../lib/model.ts';

test('sprintBoard is the label before the number; a bare number has none', () => {
  assert.equal(sprintBoard('Alpha 78'), 'alpha');
  assert.equal(sprintBoard('Alpha-78'), 'alpha');
  assert.equal(sprintBoard('Acme Sprint 12'), 'acme sprint');
  assert.equal(sprintBoard('10'), '');
  assert.equal(sprintBoard(''), '');
});

test('a sprint number with no row is future, never closed', () => {
  const rows = [{ n: 9, state: 'closed' }, { n: 10, state: 'active' }, { n: 11 }];
  assert.equal(sprintStateOf(rows, 9), 'closed');
  assert.equal(sprintStateOf(rows, 10), 'active');
  assert.equal(sprintStateOf(rows, 11), 'future', 'a row with no state');
  assert.equal(sprintStateOf(rows, 16), 'future', 'no row at all');
  assert.equal(sprintStateOf([], 3), 'future');
  const model = { sprints: rows } as unknown as Model;
  assert.equal(sprintIsClosed(model, 16), false);
  assert.equal(sprintIsClosed(model, 9), true);
});

// Two boards run the same weeks under their own numbering (Alpha 78 and Beta 10): one plan sprint, each board's number kept next to it.
const A = { sprint_name: 'Alpha 78', sprint_state: 'active', sprint_start: '2026-12-01', sprint_end: '2026-12-14' };
const B = { sprint_name: 'Beta 10', sprint_state: 'active', sprint_start: '2026-12-02', sprint_end: '2026-12-14' };

test('windows from two boards on the same days are one plan sprint that remembers both numbers', () => {
  const w = sprintWindows([], [A, B]);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.n, 10);
  assert.deepEqual(w[0]?.boards, { alpha: 78, beta: 10 });
});

test('a plan sprint row with boards resolves a name that carries no days, and a plan row keeps its own number', () => {
  const rows = [{ n: 11, start: '2026-12-01', end: '2026-12-14', boards: { alpha: 78 } }, { n: 12, boards: { alpha: 79, beta: 11 } }];
  const w = sprintWindows(rows, [B]);
  assert.equal(sprintNumberOf({ sprint_name: 'Alpha 79' }, w), 12, 'no days: the board map answers');
  assert.equal(sprintNumberOf({ sprint_name: 'Beta 11' }, w), 12);
  assert.equal(sprintNumberOf(B, w), 11, 'the days match the plan row 11, whatever the name says');
  assert.equal(sprintNumberOf({ sprint_name: 'Gamma 5' }, w), 5, 'an unknown board falls back to the number in the name');
  assert.equal(w.find((x) => x.n === 11)?.boards?.beta, 10, 'the board number seen on the same days is remembered on the plan row');
});

test('sprint rows written from the tracker carry the boards map, and a second merge adds nothing', () => {
  const seen = trackerSprintStates([A, B], (f) => sprintNumberOf(f, sprintWindows([], [A, B])));
  const first = mergeSprintRows([], seen);
  assert.deepEqual(first.rows, [{ n: 10, state: 'active', boards: { alpha: 78 } }], 'only the board whose number differs from the plan sprint is stored')
  const second = mergeSprintRows(first.rows, seen);
  assert.equal(second.rows.length, 0);
});
