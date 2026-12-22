// Two boards, one sprint: tracker sprints that run the same days are one plan sprint, whatever their names say.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sameWindow, sprintNumberOf, sprintWindows } from '../lib/graph/sprint.ts';
import { drift } from '../lib/graph/drift.ts';
import type { DriftInput } from '../lib/graph/drift.ts';

const A = { sprint_name: 'Platform Sprint 9', sprint_start: '2026-12-08', sprint_end: '2026-12-21' };
const B = { sprint_name: 'Sprint 77', sprint_start: '2026-12-08T13:00:00.000Z', sprint_end: '2026-12-21T23:00:00.000Z' };
const C = { sprint_name: 'Sprint 10', sprint_start: '2026-12-22', sprint_end: '2027-01-04' };

test('sameWindow: the same days match, a shifted day still does, the next sprint does not', () => {
  const win = (f: { sprint_start: string; sprint_end: string }) => ({ start: f.sprint_start, end: f.sprint_end });
  assert.equal(sameWindow(win(A), win(B)), true);
  assert.equal(sameWindow(win(A), { start: '2026-12-09', end: '2026-12-21' }), true);
  assert.equal(sameWindow(win(A), win(C)), false);
  assert.equal(sameWindow(win(A), { start: 'x', end: 'y' }), false);
});

test('sprintWindows and sprintNumberOf: the lowest name number numbers a window of two boards; a plan row with dates wins; no dates: the board map, else the name', () => {
  const w = sprintWindows([], [A, B, C]);
  assert.deepEqual(w.map((x) => x.n), [9, 10]);
  assert.equal(sprintNumberOf(B, w), 9);
  assert.equal(sprintNumberOf(C, w), 10);
  assert.equal(sprintNumberOf({ sprint_name: 'Sprint 77' }, w), 9, 'no dates: the board that ran 77 on the days of plan sprint 9 gives that number to it');
  assert.equal(sprintNumberOf({ sprint_name: 'Sprint 78' }, w), 78, 'no dates and no board entry: the number in the name');
  const planned = sprintWindows([{ n: 5, start: '2026-12-08', end: '2026-12-21' }], [A, B]);
  assert.deepEqual(planned.map((x) => x.n), [5]);
  assert.equal(sprintNumberOf(A, planned), 5);
});

test('check --drift: a ticket on the other board is in the plan sprint, not a drift', () => {
  const inp = (sprintNo?: DriftInput['sprintNo']): DriftInput => ({
    tickets: [{ key: 'sp:a/1', impl_status: '', jira_status: '' }] as never, schedule: [{ key: 'sp:a/1', owner: 'ana', sprint: 9 }], edges: [],
    xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'E-1' }],
    obs: [{ sys: 'jira:x', xid: 'E-1', type: 'ticket', fields: { status: 'To Do', assignee: 'ana', ...B }, links: [], seen: '2026-12-20' }],
    closed: new Set(['Done']), staleDays: 14, today: '2026-12-21', sprintNo,
  });
  assert.deepEqual(drift(inp()).map((f) => f.code), ['DRIFT_SPRINT'], 'by the name alone Sprint 77 is not sprint 9');
  const w = sprintWindows([], [A, B]);
  assert.deepEqual(drift(inp((f) => sprintNumberOf(f, w))).map((f) => f.code), []);
});

test('velocity: closed tracker sprints that run the same days are one sprint and their tickets sum; other days stay apart', async () => {
  const { trackerSprints } = await import('../lib/sprint-history.ts');
  const f = (name: string, id: string, start: string, end: string, pts: number) => ({ sprint_name: name, sprint: id, sprint_state: 'closed', sprint_start: start, sprint_end: end, status: 'Done', story_points: pts });
  const rows = [f('A Sprint 9', '36', '2026-12-08', '2026-12-21', 5), f('Sprint 77', '90', '2026-12-08', '2026-12-21', 3), f('Sprint 9', '12', '2026-06-01', '2026-06-14', 2)];
  const w = sprintWindows([], rows);
  const t = trackerSprints(rows, new Set(['Done']), undefined, w);
  assert.deepEqual(t.all.map((s) => [s.sprint, s.done]), [[9, 2], [9, 8]].sort((a, b) => (a[0] as number) - (b[0] as number) || (a[1] as number) - (b[1] as number)), 'two boards on the same days sum to 8; the June sprint 9 stays its own');
  const plain = trackerSprints(rows, new Set(['Done']));
  assert.equal(plain.all.length, 3, 'without windows every tracker sprint is its own, as before');
});
