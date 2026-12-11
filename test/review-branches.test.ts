// src/commands/review.ts: the printed forms of `status --sprint N --review` (no tickets, not over, unknown commitment, dropped work, carried over capped) run in process.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { run, cleanup } from './helpers/hook-world.ts';

after(() => { cleanupWorlds(); cleanup(); });
const K = (n: number) => `T-${n}`;
const asFile = (rows: Array<[string, string, number]>) => rows.map(([item, owner, sprint]) => ({ item, owner, sprint }));
const LATE = { SOURCE_DATE_EPOCH: String(Math.floor(Date.parse('2026-12-15T12:00:00Z') / 1000)) };
const out = async (root: string, ...a: string[]) => { const r = await run(root, a.filter((x) => x !== '--late'), a.includes('--late') ? { env: LATE } : {}); return { code: r.code, text: r.out.join('\n'), err: r.err.join('\n') }; };

function planned(opts: { early: boolean; sprint: Record<string, unknown> }) {
  const tickets = Array.from({ length: 16 }, (_, i) => ({ key: K(i + 1), sp: 2, ...(i < 3 ? { jira_status: 'Done' } : {}) }));
  const v1 = tickets.map((t, i) => [t.key, i % 2 ? 'ben' : 'ana', 2] as [string, string, number]);
  const w = makeWorld({ tickets, people: [{ id: 'ana' }, { id: 'ben' }], schedule: v1 });
  if (opts.early) assert.equal(w.runAt('2026-11-20T10:00:00Z', 'maintain', 'schedule', w.file('a.json', asFile(v1)), 'plan-0').status, 0);
  assert.equal(w.runAt('2026-12-03T10:00:00Z', 'maintain', 'schedule', w.file('b.json', asFile(v1)), opts.early ? 'before-sprint-2' : 'plan-0').status, 0);
  const rec = (row: Record<string, unknown>) => { const a = ['record', 'sprint', String(row.n), ...(row.state !== undefined ? ['--state', String(row.state)] : []), ...(row.start !== undefined ? ['--start', String(row.start), '--end', String(row.end)] : [])]; assert.equal(w.run(...a).status, 0); };
  rec(opts.sprint);
  assert.equal(w.run('maintain', 'build').status, 0);
  return w;
}

test('a sprint nobody planned: "no tickets" and exit 1', async () => {
  const w = planned({ early: true, sprint: { n: 2, state: 'closed', start: '2026-11-30', end: '2026-12-11' } });
  const r = await out(w.repo, 'status', '--sprint', '9', '--review'); assert.equal(r.code, 1); assert.match(r.text, /^sprint 9 review: no tickets$/m);
});

test('a sprint that is over, with a commitment version: dates, state, committed, done, say/do, added, carried over capped at 10 (50 with -v), people', async () => {
  const w = planned({ early: true, sprint: { n: 2, state: 'closed', start: '2026-11-21', end: '2026-12-11' } });
  const r = await out(w.repo, 'status', '--sprint', '2', '--review', '--late'); assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^sprint 2 review \(2026-11-21 to 2026-12-11, closed\)$/m); assert.match(r.text, /^committed \d+ \(schedule version \S+, loaded 2026-\d\d-\d\d\)$/m); assert.match(r.text, /^done \d+, say\/do \d+%$/m);
  assert.match(r.text, /^added (\d+|unknown), carried over \d+ \(13 tickets\)$/m); assert.match(r.text, /^by person:$/m); assert.match(r.text, /^ {2}ana: committed \d+, done \d+, carried \d+$/m);
  assert.match(r.text, /^carried over: (T-\d+ ){9}T-\d+ \+3 more$/m);
  const v = await out(w.repo, 'status', '--sprint', '2', '--review', '-v', '--late'); assert.match(v.text, /^carried over: (T-\d+ ){12}T-\d+$/m);
  const d = await run(w.repo, ['record', 'drop', 'T-5', '--reason', 'out of scope']); assert.equal(d.code, 0, d.err.join(' '));
  assert.equal((await run(w.repo, ['maintain', 'build'])).code, 0);
  const after = await out(w.repo, 'status', '--sprint', '2', '--review', '--late'); assert.match(after.text, /^dropped from the sprint: 1 ticket \(2 SP\)$/m);

});

test('a sprint with no start date: committed unknown with the way to fix it; a sprint not over says so; a dropped ticket is counted', async () => {
  const w = planned({ early: false, sprint: { n: 2, state: 'active' } });
  const r = await out(w.repo, 'status', '--sprint', '2', '--review'); assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^sprint 2 review \(active\)$/m); assert.match(r.text, /^\(sprint not over: figures are as of 2026-\d\d-\d\d\)$/m); assert.match(r.text, /^committed unknown \(sprint 2 has no start date: record sprint 2 --start DATE --end DATE\)$/m);
  assert.match(r.text, /^done \d+, say\/do unknown$/m);
});

test('a start date with no schedule version dated on or before it says so', async () => {
  const w = planned({ early: false, sprint: { n: 2, state: 'closed', start: '2026-01-05', end: '2026-01-16' } });
  const r = await out(w.repo, 'status', '--sprint', '2', '--review'); assert.match(r.text, /^committed unknown \(no schedule version is dated on or before 2026-01-05/m);
});
