import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';

after(() => cleanupWorlds());
const T = (key: string, sp: number) => ({ key, sp });
const PEOPLE = [{ id: 'ana' }, { id: 'ben' }];
// T-2 needs T-1 (different owners, handoff_delay 1). The plan is valid and has room in every cell.
const world = (config: Record<string, unknown> = {}) => makeWorld({
  tickets: [T('T-1', 3), T('T-2', 2), T('T-3', 5), T('T-4', 4)], edges: [['T-2', 'T-1']], people: PEOPLE, config,
  schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 2], ['T-3', 'ana', 2], ['T-4', 'ben', 2]],
});
const row = (item: string, owner: string, sprint: number) => ({ item, owner, sprint });
const GOOD = [row('T-1', 'ana', 1), row('T-2', 'ben', 2), row('T-3', 'ana', 3), row('T-4', 'ben', 1)];

test('a producer after its consumer is refused: exit 4, HANDOFF named, nothing changed, the name stays free', () => {
  const w = world(), before = JSON.stringify(w.tree());
  const bad = w.file('bad.json', [row('T-1', 'ana', 6), row('T-2', 'ben', 3), row('T-3', 'ana', 2), row('T-4', 'ben', 2)]);
  const r = w.run('maintain', 'schedule', bad, 'old');
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /^error: refusing to load: the schedule breaks 1 rule \(HANDOFF 1\); first: HANDOFF T-2 /m);
  assert.match(r.stderr, /plangraph check --independent FILE/);
  assert.equal(JSON.stringify(w.tree()), before, 'no text file changed');
  const ok = w.run('maintain', 'schedule', w.file('ok.json', GOOD), 'old'); // the refused load did not take the archive name
  assert.equal(ok.status, 0, ok.stderr);
});

test('an open ticket left out of the file is refused (UNPLACED)', () => {
  const w = world();
  const r = w.run('maintain', 'schedule', w.file('s.json', GOOD.filter((x) => x.item !== 'T-4')), 'old');
  assert.equal(r.status, 4); assert.match(r.stderr, /UNPLACED 1/);
});

test('meta partial: true refuses; an explicit --meta file wins over the default FILE.meta.json', () => {
  const w = world(), f = w.file('s.json', GOOD);
  w.file('s.json.meta.json', { status: 'FEASIBLE', partial: true, verified: true });
  const r = w.run('maintain', 'schedule', f, 'old');
  assert.equal(r.status, 4); assert.match(r.stderr, /^error: refusing to load: the solver meta says partial: true/m);
  const own = w.run('maintain', 'schedule', f, 'old', '--meta', w.file('final.meta.json', { status: 'OPTIMAL', partial: false }));
  assert.equal(own.status, 0, own.stderr);
});

test('a valid file prints the diff line and is saved as text in the same command', () => {
  const w = world();
  const r = w.run('maintain', 'schedule', w.file('s.json', GOOD), 'old');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^loaded as current; previous plan kept as old; saved as text$/m);
  assert.match(r.stdout, /^moved: 2 sprint, 0 owner, 1 later; end sprint 2 -> 3$/m);
  assert.ok(w.text('schedule.jsonl').includes('"version":"old"'), 'the archive rows are in the text');
  assert.equal(w.run('status', '--sprint', '3').status, 0, 'the index is fresh: no maintain export, no maintain build');
  const j = w.json('maintain', 'schedule', w.file('s2.json', GOOD.map((x) => (x.item === 'T-4' ? row('T-4', 'ben', 2) : x))), 'old2');
  assert.deepEqual([j.data.moved_sprint, j.data.moved_owner, j.data.moved_later, j.data.end_before, j.data.end_after], [1, 0, 1, 3, 3]);
});

test('a capacity violation alone loads with a warning', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-3', 5)], people: PEOPLE, config: { caps: { default: 40, ana: 5 } }, schedule: [['T-1', 'ana', 1], ['T-3', 'ana', 2]] });
  const r = w.run('maintain', 'schedule', w.file('s.json', [row('T-1', 'ana', 1), row('T-3', 'ana', 1)]), 'old');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /^warning: CAPACITY ana S1 8\/5$/m);
});

test('record repair writes the text: a following maintain build keeps the move (F6)', () => {
  const w = world();
  const r = w.run('record', 'repair', 'T-3', '--to', 'ben', '--sprint', '3');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^written to the plan and saved as text$/m); assert.match(r.stdout, /^moved: 1 sprint, 1 owner, 1 later; end sprint 2 -> 3$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  const rows = w.json('status', '--sprint', '3').data.rows as Array<{ owner: string; sp: number }>;
  assert.deepEqual(rows.map((x) => [x.owner, x.sp]), [['ben', 5]]);
});

test('record repair --relieve applies every move try --relieve proposed, in one command', () => {
  const w = makeWorld({ tickets: [T('T-3', 5), T('T-5', 5), T('T-6', 1)], people: PEOPLE, config: { caps: { default: 40, ana: 8 } }, schedule: [['T-3', 'ana', 2], ['T-5', 'ana', 2], ['T-6', 'ben', 1]] });
  const dry = w.run('try', '--relieve', 'ana', '--sprint', '2'); assert.equal(dry.status, 0, dry.stdout);
  const plan = w.run('record', 'repair', '--relieve', 'ana', '--sprint', '2', '--dry-run');
  assert.equal(plan.status, 0, plan.stderr); assert.match(plan.stdout, /^RELIEF: 1 move\(s\) bring ana S2 from 10 to 5 of cap 8$/m); assert.match(plan.stdout, /drop --dry-run to apply/);
  assert.equal(w.rows('schedule.jsonl').find((x) => x.key === 'T-3')?.sprint, 2, 'a dry run writes nothing');
  const r = w.run('record', 'repair', '--relieve', 'ana', '--sprint', '2');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^moved: 1 sprint, 0 owner, 1 later; end sprint 2 -> 3$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  const load = w.json('status', '--sprint', '2').data.rows as Array<{ owner: string; sp: number }>;
  assert.ok((load.find((x) => x.owner === 'ana')?.sp ?? 0) <= 8);
});

test('record repair --relieve on a cell under its cap changes nothing; --relieve with a KEY is refused', () => {
  const w = world();
  const none = w.run('record', 'repair', '--relieve', 'ana', '--sprint', '2'); assert.equal(none.status, 0);
  assert.match(none.stdout, /^nothing to relieve: ana S2 holds 5 of cap 40$/m);
  const key = w.run('record', 'repair', 'T-3', '--relieve', 'ana', '--sprint', '2'); assert.equal(key.status, 2);
  assert.match(key.stderr, /^error: --relieve takes no KEY: record repair --relieve NAME --sprint N$/m);
});

test('--reason is one line of at most 200 characters', () => {
  const w = world(), f = w.file('s.json', GOOD);
  assert.equal(w.run('maintain', 'schedule', f, 'old', '--reason', 'two\nlines').status, 2);
  assert.equal(w.run('maintain', 'schedule', f, 'old', '--reason', 'x'.repeat(201)).status, 2);
  assert.equal(w.run('maintain', 'schedule', f, 'old', '--reason', 'client call 9 Dec').status, 0);
});

test('the object form of the solver output ({schedule, meta}) is accepted, and its meta is read', () => {
  const w = world();
  const r = w.run('maintain', 'schedule', w.file('o.json', { schedule: GOOD, meta: { partial: true } }), 'old');
  assert.equal(r.status, 4); assert.match(r.stderr, /partial: true/);
});

test('the frozen-ticket refusal of 2.10 is unchanged and still comes first', () => {
  const w = makeWorld({ tickets: [{ key: 'D-1', sp: 1, jira_status: 'Done' }, T('T-1', 1)], people: PEOPLE, schedule: [['D-1', 'ana', 1], ['T-1', 'ana', 2]] });
  const r = w.run('maintain', 'schedule', w.file('s.json', [row('D-1', 'ben', 1), row('T-1', 'ana', 2)]), 'old');
  assert.equal(r.status, 4); assert.match(r.stderr, /^error: refusing to load: the schedule moves 1 frozen ticket \(D-1\)/m);
});
