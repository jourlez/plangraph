// A task with `**Due:** YYYY-MM-DD` is planned no later than the sprint that holds that day: check reports a plan that breaks it, the solver never makes one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';
import { dueSprint } from '../lib/due.ts';

const DATES = [{ n: 1, start: '2026-01-05', end: '2026-01-16' }, { n: 2, start: '2026-01-19', end: '2026-01-30' }];

test('dueSprint: the sprint holding the day; the one before it for a day between sprints; extrapolated past the last; the first for a day already gone; none without dates', () => {
  assert.equal(dueSprint('2026-01-22', DATES, 14), 2);
  assert.equal(dueSprint('2026-01-17', DATES, 14), 1);
  assert.equal(dueSprint('2026-02-02', DATES, 14), 3);
  assert.equal(dueSprint('2025-12-01', DATES, 14), 1);
  assert.equal(dueSprint('2026-01-22', [{ n: 1 }], 14), null);
});

test('the Due line is kept on the ticket, and check names a task planned after its due sprint', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:other/1', sp: 1 }] }), plan = 'docs/superpowers/plans/2026-01-01-demo.md';
  fs.mkdirSync(path.join(w.root, path.dirname(plan)), { recursive: true });
  fs.writeFileSync(path.join(w.root, plan), '# Demo Implementation Plan\n\n**Goal:** g\n\n---\n\n### Task 1: renew the certificate\n\n**Due:** 2026-01-09\n\n- [ ] **Step 1: renew**\n');
  const ok = async (argv: string[]): Promise<void> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.err.join('\n')}`); };
  await ok(['ingest', 'plan', plan, '--owner', 'Ana', '--sprint', '2']);
  const store = openStore({ dir: w.dir, root: w.root });
  assert.equal((store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>).find((t) => t.key === 'sp:2026-01-01-demo/1')?.due, '2026-01-09');
  for (const s of DATES) await ok(['record', 'sprint', String(s.n), '--start', s.start, '--end', s.end]);
  await ok(['maintain', 'build']);
  const r = await w.run(['check']);
  assert.equal(r.code, 1);
  assert.match(r.out.join('\n'), /DUE_MISSED sp:2026-01-01-demo\/1 is due 2026-01-09 \(sprint 1\) and is planned in sprint 2/);
});
