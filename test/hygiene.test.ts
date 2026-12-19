// Task 8 of the node-model plan: `check --hygiene` reports UNSIZED, CLOSED_SPRINT_OPEN and CAPACITY_MISSING from the index, read-only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';

after(() => cleanupWorlds());
const obs = (xid: string, f: Record<string, string>) => ({ sys: 'jira:acme', xid, type: 'ticket', fields: { summary: `about ${xid}`, ...f }, links: [], fp: Buffer.from(xid).toString('hex').padEnd(16, '0').slice(0, 16), seen: '2026-12-04' });
const T = (key: string, extra: Record<string, unknown> = {}) => ({ key, ...extra });

// shape one: a tracker with points, a closed sprint and an owner nobody capped
const tracked = () => makeWorld({
  tickets: [T('sp:acme', { sp: null }), T('sp:acme/1', { sp: null }), T('T-1', { sp: null }), T('T-2', { sp: null }), T('T-3', { sp: 2 }), T('T-4'), T('T-5', { jira_status: 'Done' })],
  schedule: [['T-4', 'ana', 1], ['T-5', 'ana', 1], ['T-3', 'ben', 2]],
  sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'future' }],
  config: { caps: { ana: 10 } },
  kinds: { 'xrefs.jsonl': [{ type: 'ticket', id: 'T-2', sys: 'jira:acme', xid: 'ABC-2' }] },
  cache: [obs('ABC-2', { story_points: '3' })],
});
// shape two: no tracker, every task sized, caps default set
const plain = () => makeWorld({ tickets: [T('T-1', { sp: 1 }), T('T-2', { sp: 2 })], schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 1]], config: { caps: { default: 20 } } });

test('UNSIZED: a task with no size and no tracker points; an epic and a task with tracker points are not', () => {
  const r = tracked().run('check', '--hygiene'); assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('UNSIZED'));
  assert.ok(lines.some((l) => l.includes('T-1')), r.stdout);
  assert.ok(lines.some((l) => l.includes('sp:acme/1')), r.stdout);
  assert.ok(!lines.some((l) => /T-2|T-3|sp:acme(?!\/)/.test(l)), r.stdout);
});
test('CLOSED_SPRINT_OPEN: an open task in a closed sprint, with a record repair line; a Done one is not named; nothing is moved', () => {
  const w = tracked(), before = JSON.stringify(w.tree());
  const r = w.run('check', '--hygiene'), lines = r.stdout.split('\n').filter((l) => l.startsWith('CLOSED_SPRINT_OPEN'));
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0] as string, /T-4.*plangraph record repair T-4 --sprint N/);
  assert.ok(!lines[0]?.includes('T-5'));
  assert.equal(JSON.stringify(w.tree()), before);
});
test('CAPACITY_MISSING: an owner with load and no cap, no default used silently; a default cap clears it', () => {
  const r = tracked().run('check', '--hygiene'), lines = r.stdout.split('\n').filter((l) => l.startsWith('CAPACITY_MISSING'));
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0] as string, /ben/); assert.ok(!/ana/.test(lines[0] as string));
});
test('a clean plan without a tracker passes with exit 0 and says so', () => {
  const r = plain().run('check', '--hygiene'); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no hygiene problems/);
});
test('--json carries the three lists; --hygiene refuses another mode flag value it does not read', () => {
  const j = tracked().json('check', '--hygiene');
  assert.equal(j.data.mode, 'hygiene'); assert.deepEqual(Object.keys(j.data.counts).sort(), ['capacity_missing', 'closed_sprint_open', 'unsized']);
  assert.equal(j.data.counts.unsized, 2); assert.equal(j.data.counts.closed_sprint_open, 1); assert.equal(j.data.counts.capacity_missing, 1);
  const bad = plain().run('check', '--hygiene', '--strict'); assert.equal(bad.status, 2, bad.stdout + bad.stderr);
});
test('status prints the counts when there are problems, nothing when the plan is clean', () => {
  assert.match(tracked().run('status').stdout, /hygiene: 2 unsized, 1 open in closed sprints, 1 owner without capacity/);
  assert.doesNotMatch(plain().run('status').stdout, /hygiene:/);
});
