// sprintNumber (lib/graph/sprint.ts): the integer a sprint name ends with, null when there is none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sprintNumber } from '../lib/graph/sprint.ts';

test('sprintNumber reads the trailing integer', () => {
  assert.equal(sprintNumber('Sprint 3'), 3);
  assert.equal(sprintNumber('Nugora Sprint 12'), 12);
  assert.equal(sprintNumber('Team - Sprint 3'), 3);
  assert.equal(sprintNumber(' Sprint 3 '), 3);
});

test('sprintNumber is null without a usable number', () => {
  for (const v of ['Backlog', '', '   ', null, undefined, 'Sprint 0', 'Sprint 99999999', '2026 Sprint']) assert.equal(sprintNumber(v), null, String(v));
});
