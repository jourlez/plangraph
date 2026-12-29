import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';

after(() => cleanupWorlds());
const D = (n: number) => `sp:demo/${n}`;
const O = 'sp:other/1';
// epic sp:demo: five tasks, task 3 is done; sp:other/1 needs sp:demo/2 and sits in sprint 3
const world = () => makeWorld({
  tickets: [1, 2, 3, 4, 5].map((n) => ({ key: D(n), epic: 'sp:demo', sp: 2, summary: `demo task ${n}`, ...(n === 3 ? { jira_status: 'Done' } : {}) })).concat([{ key: O, epic: 'sp:other', sp: 3, summary: 'other task' }]),
  edges: [[O, D(2)]], people: [{ id: 'ana' }, { id: 'ben' }],
  schedule: [[D(1), 'ana', 1], [D(2), 'ben', 1], [D(3), 'ana', 1], [D(4), 'ana', 2], [D(5), 'ben', 2], [O, 'ana', 3]],
  kinds: { 'xrefs.jsonl': [{ type: 'ticket', id: D(2), sys: 'jira', xid: 'ECO-2' }, { type: 'ticket', id: D(4), sys: 'jira', xid: 'ECO-4' }] },
});
const drop = (w: ReturnType<typeof world>, ...a: string[]) => w.run('record', 'drop', 'sp:demo', '--reason', 'client cut', ...a);

test('dropping an epic drops its open tasks, keeps the done one and breaks no link (F3)', () => {
  const w = world(); const r = drop(w); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^dropped 4, kept 1 done$/m); assert.match(r.stdout, /^run plangraph maintain build: the index must follow the text$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  const keys = w.rows('tickets.jsonl').map((x) => x.key); assert.deepEqual(keys, [D(3), O], 'only the done task and the other epic remain');
  const c = w.run('check'); assert.doesNotMatch(c.stdout + c.stderr, /DANGLING_LINK|UNKNOWN_TICKET|XREF_MISSING_NODE|LINK_MISSING_NODE/);
  assert.equal(c.status, 1, 'sp:other/1 is scheduled and still needs the dropped sp:demo/2'); assert.match(c.stdout + c.stderr, /^error: NEEDS_DROPPED sp:other\/1 -> sp:demo\/2 /m);
  assert.equal(w.run('record', 'link', 'needs', O, D(2), '--remove').status, 0); assert.equal(w.run('check').status, 0, 'with the link taken out the plan is sound again');
});
test('the tombstone fields: state, dropped_at, dropped_reason, the removed row and the slot', () => {
  const w = world(); drop(w);
  const ref = w.rows('refs.jsonl').find((x) => x.key === D(2)) as Record<string, unknown>;
  assert.deepEqual([ref.state, ref.dropped_at, ref.dropped_reason, ref.dropped_owner, ref.dropped_sprint], ['dropped', '2026-12-09', 'client cut', 'ben', 1]);
  assert.equal((JSON.parse(String(ref.dropped_row)) as { summary: string }).summary, 'demo task 2');
  assert.equal(w.rows('refs.jsonl').some((x) => x.key === D(3) && x.state === 'dropped'), false, 'the done task is untouched');
});
test('a consumer of a dropped ticket becomes ready; check fails while that consumer is scheduled, and says it once', () => {
  const w = world();
  assert.equal(w.run('status', '--ready', O).status, 1, 'before: it waits for sp:demo/2');
  drop(w); w.run('maintain', 'build');
  const r = w.run('status', '--ready', O); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /^READY TO START /);
  const c = w.run('check'); assert.equal(c.status, 1);
  assert.equal((c.stdout + c.stderr).split('\n').filter((l) => l.includes('NEEDS_DROPPED')).join('\n'), 'error: NEEDS_DROPPED sp:other/1 -> sp:demo/2 (dropped 2026-12-09: client cut): sp:other/1 is scheduled and waits for work that is out of the plan; point the link at the live task or remove it (plangraph record link needs sp:other/1 sp:demo/2 --remove)');
});
test('status --changes shows the removal with the reason; the plan before is kept as an archive', () => {
  const w = world(); drop(w); w.run('maintain', 'build');
  const r = w.run('status', '--changes'); assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n')[0], 'changes: before-drop-2026-12-09 -> current');
  assert.match(r.stdout, /^tickets: 0 moved, 0 added, 4 removed$/m); assert.match(r.stdout, /^removed \(4\): sp:demo\/1, sp:demo\/2, sp:demo\/4, sp:demo\/5$/m);
  assert.match(r.stdout, /<untrusted n="[0-9a-f]{8}">client cut<\/untrusted>/);
  assert.match(w.run('status', '--changes', '--plain').stdout, /^Removed \(4\):$/m);
});
test('--undo restores the tickets, their owners and sprints', () => {
  const w = world(); drop(w); w.run('maintain', 'build');
  const u = w.run('record', 'drop', 'sp:demo', '--undo'); assert.equal(u.status, 0, u.stderr); assert.match(u.stdout, /^restored 4$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  assert.deepEqual(w.rows('tickets.jsonl').map((x) => x.key), [D(1), D(2), D(3), D(4), D(5), O]);
  const sprint1 = w.json('status', '--sprint', '1').data.rows as Array<{ owner: string; sp: number }>;
  assert.deepEqual(sprint1.map((x) => [x.owner, x.sp]), [['ana', 4], ['ben', 2]]);
  assert.equal(w.rows('refs.jsonl').some((x) => x.state === 'dropped'), false);
  assert.equal(w.run('record', 'drop', 'sp:demo', '--undo').status, 1, 'nothing left to restore');
});
test('the solver input has no dropped ticket', () => {
  const w = world(); drop(w); w.run('maintain', 'build');
  const input = fs.readFileSync(path.join(w.dir, 'cache', 'solver-input', 'tickets.jsonl'), 'utf8');
  for (const n of [1, 2, 4, 5]) assert.ok(!input.includes(`"${D(n)}"`), D(n));
  assert.ok(input.includes(`"${D(3)}"`));
});
test('a done ticket is never dropped; a dry run writes nothing; a second drop finds nothing', () => {
  const w = world(), before = JSON.stringify(w.tree());
  const done = w.run('record', 'drop', D(3), '--reason', 'x'); assert.equal(done.status, 1); assert.match(done.stdout, /^dropped 0, kept 1 done$/m);
  const dry = drop(w, '--dry-run'); assert.equal(dry.status, 0); assert.match(dry.stdout, /^would drop 4, keep 1 done$/m); assert.match(dry.stdout, /^\(dry run: nothing written; drop --dry-run to apply\)$/m);
  assert.equal(JSON.stringify(w.tree()), before);
  drop(w); w.run('maintain', 'build');
  const again = drop(w); assert.equal(again.status, 1); assert.match(again.stdout, /^dropped 0, kept 1 done$/m);
});
test('usage: a reason is required, an unknown key is exit 2, a long or multi-line reason is refused', () => {
  const w = world();
  const none = w.run('record', 'drop', 'sp:demo'); assert.equal(none.status, 2); assert.match(none.stderr, /^error: record drop needs --reason TEXT$/m);
  const unknown = w.run('record', 'drop', 'sp:nope', '--reason', 'x'); assert.equal(unknown.status, 2); assert.match(unknown.stderr, /^error: unknown ticket or epic sp:nope$/m);
  assert.equal(w.run('record', 'drop', 'sp:demo', '--reason', 'a\nb').status, 2);
});
test('a single ticket can be dropped and ticket KEY says so', () => {
  const w = world();
  const r = w.run('record', 'drop', O, '--reason', 'out of scope'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^dropped 1, kept 0 done$/m);
  w.run('maintain', 'build');
  const t = w.run('ticket', O); assert.equal(t.status, 1);
  assert.match(t.stdout, /^not in the plan; dropped 2026-12-09: <untrusted n="[0-9a-f]{8}">out of scope<\/untrusted> \(plangraph record drop sp:other\/1 --undo restores it\)$/m);
});
test('the epic ticket row goes with the last task, and stays while a done task is kept', () => {
  const w = makeWorld({ tickets: [{ key: 'sp:e', sp: 0 }, { key: 'sp:e/1', epic: 'sp:e', sp: 1 }, { key: 'sp:e/2', epic: 'sp:e', sp: 1 }], people: [{ id: 'ana' }], schedule: [['sp:e/1', 'ana', 1], ['sp:e/2', 'ana', 1]] });
  const r = w.run('record', 'drop', 'sp:e', '--reason', 'cut'); assert.match(r.stdout, /^dropped 2, kept 0 done \(and the epic ticket\)$/m);
  w.run('maintain', 'build'); assert.deepEqual(w.rows('tickets.jsonl'), []);
});
