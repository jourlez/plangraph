import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import type { World } from './helpers/delivery-world.ts';

after(() => cleanupWorlds());
const K = (n: number) => `sp:demo/${n}`;
const row = (n: number, owner: string, sprint: number) => ({ item: K(n), owner, sprint });
const FILE_A = [row(1, 'ana', 1), row(2, 'ben', 2), row(3, 'ana', 5), row(4, 'ben', 3)];
const FILE_B = [row(1, 'ana', 1), row(2, 'ben', 3), row(3, 'ana', 6), row(5, 'ben', 2)];
const WORLD = {
  tickets: [{ key: K(1), sp: 2, summary: 'Login page' }, { key: K(2), sp: 2, summary: 'Payroll calculation' }, { key: K(3), sp: 3, summary: '[Billing](http://evil.example/x) <b>export</b>' }, { key: K(4), sp: 4, summary: 'Old integration' }, { key: K(5), sp: 1, summary: 'Audit log' }],
  people: [{ id: 'ana', name: 'Ana Lopez' }, { id: 'ben', name: 'Ben Cole' }],
  schedule: [[K(1), 'ana', 1], [K(2), 'ben', 1], [K(3), 'ana', 1]] as Array<[string, string, number]>,
  kinds: { 'xrefs.jsonl': [{ type: 'ticket', id: K(2), sys: 'jira', xid: 'ECO-12' }, { type: 'ticket', id: K(5), sys: 'jira', xid: 'ECO-15' }] },
};
/** two loads: the plan of 1 Dec (client call) and the plan of 9 Dec (scope change) */
function twoLoads(): World {
  const w = makeWorld(WORLD);
  const a = w.runAt('2026-12-01T10:00:00Z', 'maintain', 'schedule', w.file('a.json', FILE_A), 'plan-0', '--reason', 'client call 9 Dec', '--by', 'ana'); assert.equal(a.status, 0, a.stderr);
  const b = w.runAt('2026-12-09T10:00:00Z', 'maintain', 'schedule', w.file('b.json', FILE_B), 'plan-a', '--reason', 'scope change', '--by', 'ana'); assert.equal(b.status, 0, b.stderr);
  return w;
}
const FENCE = (t: string) => `<untrusted n="[0-9a-f]{8}">${t}</untrusted>`;

test('the headers are written with who, when and why; the default author is the hash of the git user name', () => {
  const w = twoLoads();
  const h = w.scheduleLines().filter((l) => l.k === 'version');
  assert.deepEqual(h.map((x) => [x.name, x.at, x.by, x.reason, x.parent]), [['current', '2026-12-09T10:00:00Z', 'ana', 'scope change', 'plan-a'], ['plan-0', '', '', '', ''], ['plan-a', '2026-12-01T10:00:00Z', 'ana', 'client call 9 Dec', 'plan-0']]);
  const w2 = makeWorld(WORLD);
  assert.equal(w2.run('maintain', 'schedule', w2.file('a.json', FILE_A), 'p0').status, 0);
  assert.match(String(w2.scheduleLines()[0]?.by), /^u[0-9a-f]{8}$/);
  assert.equal(w2.run('maintain', 'schedule', w2.file('b.json', FILE_B), 'p1', '--by', 'Not A Person').status, 2);
});
test('maintain export keeps the headers', () => {
  const w = twoLoads(); assert.equal(w.run('maintain', 'export').status, 0);
  assert.equal(w.scheduleLines().filter((l) => l.k === 'version').length, 3);
});
test('status --versions lists name, date, author and reason', () => {
  const r = twoLoads().run('status', '--versions'); assert.equal(r.status, 0, r.stderr);
  const l = r.stdout.trimEnd().split('\n');
  assert.equal(l[0], 'versions: 3 (oldest first)'); assert.equal(l[1], 'plan-0  unknown  -  -');
  assert.match(l[2] as string, new RegExp(`^plan-a  2026-12-01  ana  ${FENCE('client call 9 Dec')}$`));
  assert.match(l[3] as string, new RegExp(`^current  2026-12-09  ana  ${FENCE('scope change')}$`));
  const j = twoLoads().json('status', '--versions'); assert.deepEqual(j.data.versions.map((v: { name: string; current: boolean }) => [v.name, v.current]), [['plan-0', false], ['plan-a', false], ['current', true]]);
});
test('status --changes: moved, added, removed, end sprint and points per owner', () => {
  const r = twoLoads().run('status', '--changes'); assert.equal(r.status, 0, r.stderr);
  const l = r.stdout.trimEnd().split('\n');
  assert.equal(l[0], 'changes: plan-a -> current');
  assert.match(l[1] as string, new RegExp(`^  plan-a  2026-12-01  ana  ${FENCE('client call 9 Dec')}$`)); assert.match(l[2] as string, new RegExp(`^  current  2026-12-09  ana  ${FENCE('scope change')}$`));
  assert.deepEqual(l.slice(3), ['tickets: 2 moved, 1 added, 1 removed', 'end sprint: 5 -> 6', 'points per owner: ana 5 -> 5, ben 6 -> 3', 'moved (2):', '  sp:demo/2 ben S2 -> S3', '  sp:demo/3 ana S5 -> S6', 'added (1): sp:demo/5 ben S2', 'removed (1): sp:demo/4']);
  const j = twoLoads().json('status', '--changes').data;
  assert.deepEqual([j.counts, j.endBefore, j.endAfter, j.truncated], [{ moved: 2, added: 1, removed: 1 }, 5, 6, false]);
});
test('--since selects by name or by date: the last version on or before the day', () => {
  const w = twoLoads();
  assert.equal(w.run('status', '--changes', '--since', '2026-12-05').stdout.split('\n')[0], 'changes: plan-a -> current');
  assert.equal(w.run('status', '--changes', '--since', 'plan-0').stdout.split('\n')[0], 'changes: plan-0 -> current');
  assert.match(w.run('status', '--changes', '--since', 'plan-0').stdout, /^tickets: 2 moved, 1 added, 0 removed$/m);
  const before = w.run('status', '--changes', '--since', '2026-11-30'); assert.equal(before.status, 2); assert.match(before.stderr, /^error: no schedule version is dated on or before 2026-11-30/m);
  assert.equal(w.run('status', '--changes', '--since', 'nope').status, 2);
});
test('--tracker lists the linked tickets whose sprint or owner changed, and never writes', () => {
  const w = twoLoads(), before = JSON.stringify(w.tree());
  const r = w.run('status', '--changes', '--tracker'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'tracker moves (2): the plan changed these linked tickets; make the same change in Jira by hand or with the Atlassian connector (plangraph never writes to Jira)',
    'ECO-12 sprint 2 -> 3', 'ECO-15 new in the plan: sprint 2, owner ben', '2 changed tickets have no tracker key (not listed)']);
  assert.equal(JSON.stringify(w.tree()), before);
  assert.equal(w.run('status', '--changes', '--tracker', '--plain').status, 2);
});
test('--plain prints titles and names, no keys, no fence, no markup', () => {
  const r = twoLoads().run('status', '--changes', '--plain'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'Plan changes: plan-a to current', 'Delivery ends in sprint 6 (was sprint 5).', 'Moved (2):',
    '- "Payroll calculation": sprint 2 to sprint 3 (Ben Cole)', '- "Billing export": sprint 5 to sprint 6 (Ana Lopez)',
    'Added (1):', '- "Audit log": sprint 2 (Ben Cole)', 'Removed (1):', '- "Old integration"', 'Reason: scope change']);
  assert.doesNotMatch(r.stdout, /sp:|<untrusted|evil\.example|<b>/);
});
test('an in-place repair keeps the version and shows in --changes', () => {
  const w = twoLoads();
  assert.equal(w.runAt('2026-12-10T10:00:00Z', 'record', 'repair', K(5), '--sprint', '4', '--reason', 'moved after review', '--by', 'ben').status, 0);
  const cur = w.scheduleLines().find((l) => l.k === 'version' && l.name === 'current') as Record<string, unknown>;
  assert.deepEqual([cur.at, cur.by, cur.reason, cur.parent], ['2026-12-10T10:00:00Z', 'ben', 'moved after review', 'plan-a']);
  assert.match(w.run('status', '--changes').stdout, /^added \(1\): sp:demo\/5 ben S4$/m);
});
