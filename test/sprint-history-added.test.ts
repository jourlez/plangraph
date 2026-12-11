// Task 4: `added` of a sprint fact is the net scope change between two daily snapshots; absent when none bracket it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withAdded } from '../lib/sprint-history.ts';
import type { SprintFact } from '../lib/sprint-history.ts';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const fact = (sprint: number): SprintFact => ({ sprint, planned: 10, done: 8, doneUnsized: 0, source: 'tracker', added: null });

test('withAdded fills only the sprints the map knows and leaves the rest unknown (null)', () => {
  const r = withAdded([fact(1), fact(2)], new Map([[2, 7]]));
  assert.equal(r[0]?.added, null); assert.equal(r[1]?.added, 7);
});

test('record history --write carries added (never negative) once two snapshots bracket a sprint, and none otherwise', async () => {
  const snap = (at: string, total: number) => ({ at, open_pts: 0, done_pts: total, total_pts: total, open_n: 0, done_n: 1, unsized_n: 0, src: 'jira:t' });
  const t = (key: string, n: number, id: string) => ({ key, sp: 5, jira_status: 'Done', tracker: { xid: key, status: 'Done', sprint_state: 'closed' as const, sprint_name: `Sprint ${n}`, sprint_id: id, story_points: 5 } });
  const w = await makeWorld({ tickets: [t('T-1', 1, '11'), t('T-2', 2, '12')], scopeRows: [snap('2026-10-18', 100), snap('2026-10-25', 112), snap('2026-11-01', 100)] });
  openStore({ dir: w.dir, root: w.root }).writeKind('sprint', [{ n: 1, start: '2026-10-18', end: '2026-10-25' }, { n: 2, start: '2026-10-25', end: '2026-11-01' }, { n: 3, start: '2026-11-01', end: '2026-11-08' }] as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const r = await w.run(['record', 'history', '--write', '--from', 'tracker']);
  assert.equal(r.code, 0, r.out.concat(r.err).join('\n'));
  const rows = fs.readFileSync(path.join(w.dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { sprint: number; added?: number });
  assert.equal(rows.find((x) => x.sprint === 1)?.added, 12);
  assert.equal(rows.find((x) => x.sprint === 2)?.added, 0); // net shrink is written as 0
});
