import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { groupKeys } from '../lib/render.ts';
import { buildMap, render } from '../lib/digest.ts';
import { buildModel } from '../lib/model.ts';

after(() => cleanupWorlds());
const SPRINTS = [{ n: 1, state: 'closed', start: '2026-11-16', end: '2026-11-29' }, { n: 2, state: 'active', start: '2026-11-30', end: '2026-12-13' }];

test('groupKeys: two or more consecutive keys with one prefix are a group; a key that is not safe never joins one', () => {
  assert.deepEqual(groupKeys(['a/1', 'a/2', 'b', 'c/1']), [{ prefix: 'a', keys: ['a/1', 'a/2'] }, { prefix: null, keys: ['b'] }, { prefix: null, keys: ['c/1'] }]);
  assert.deepEqual(groupKeys(['a/1', 'a/2', 'a/3']), [{ prefix: 'a', keys: ['a/1', 'a/2', 'a/3'] }]);
  assert.deepEqual(groupKeys(['a/1', 'a/2', 'a/3'], (k) => k !== 'a/2'), [{ prefix: null, keys: ['a/1'] }, { prefix: null, keys: ['a/2'] }, { prefix: null, keys: ['a/3'] }]);
  assert.deepEqual(groupKeys(['x/y/1', 'x/y/2', 'x/z/1']), [{ prefix: 'x/y', keys: ['x/y/1', 'x/y/2'] }, { prefix: null, keys: ['x/z/1'] }]);
  assert.deepEqual(groupKeys([]), []);
});

test('status --person P --sprint N lists only that person in that sprint', () => {
  const w = makeWorld({ tickets: [{ key: 'T-1', sp: 3 }, { key: 'T-2', sp: 1 }, { key: 'T-3', sp: 2, jira_status: 'In Progress' }, { key: 'T-4', sp: 4 }], schedule: [['T-1', 'ana', 2], ['T-2', 'ben', 2], ['T-3', 'ana', 2], ['T-4', 'ana', 3]], people: [{ id: 'ana' }, { id: 'ben' }] });
  const r = w.run('status', '--person', 'ana', '--sprint', '2'); assert.equal(r.status, 0, r.stderr);
  const l = r.stdout.trimEnd().split('\n');
  assert.equal(l[0], 'ana S2: 5 SP / cap 40 (2 tickets)');
  assert.match(l[1] as string, /^ {2}T-1 {2}todo {2}3 SP {2}<untrusted n="[0-9a-f]{8}">ticket T-1<\/untrusted>$/); assert.match(l[2] as string, /^ {2}T-3 {2}in progress {2}2 SP {2}/);
  assert.equal(l.length, 3);
  const none = w.run('status', '--person', 'ana', '--sprint', '9'); assert.equal(none.status, 1); assert.equal(none.stdout.trim(), 'ana S9: no tickets');
  assert.equal(w.run('status', '--person', 'zed', '--sprint', '2').status, 2);
  const j = w.json('status', '--person', 'ana', '--sprint', '2'); assert.deepEqual([j.data.view, j.data.sp, j.data.tickets.length], ['person', 5, 2]);
});

test('status --today: in progress, can start and blocked by whom, per person, for the current sprint', () => {
  const w = makeWorld({
    tickets: [{ key: 'T-1', sp: 2, jira_status: 'In Progress' }, { key: 'T-2', sp: 1 }, { key: 'T-5', sp: 1 }, { key: 'T-6', sp: 1 }, { key: 'T-9', sp: 1 }],
    edges: [['T-5', 'T-6']], people: [{ id: 'ana' }, { id: 'ben' }], sprints: SPRINTS,
    schedule: [['T-1', 'ana', 2], ['T-2', 'ana', 2], ['T-5', 'ana', 2], ['T-6', 'ben', 2], ['T-9', 'ben', 3]], config: { handoff_delay: 0 },
  });
  const r = w.run('status', '--today'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'today: sprint 2 (2026-11-30 to 2026-12-13), 2026-12-09',
    'ana: 1 in progress, 1 can start, 1 blocked', '  in progress: T-1', '  can start: T-2', '  blocked: T-5 waits for T-6 (ben S2)',
    'ben: 0 in progress, 1 can start, 0 blocked', '  can start: T-6']);
  assert.match(w.run('status', '--today', '--person', 'ben').stdout, /^today: sprint 2 .*\nben: 0 in progress, 1 can start, 0 blocked/);
  const j = w.json('status', '--today').data; assert.deepEqual(j.people.map((p: { person: string }) => p.person), ['ana', 'ben']);
  const bad = w.run('status', '--today', '--sprint', '2'); assert.equal(bad.status, 2); assert.match(bad.stderr, /^error: status --today does not take --sprint/m);
  const bare = makeWorld({ tickets: [{ key: 'T-1' }], schedule: [['T-1', 'ana', 1]] }).run('status', '--today'); assert.equal(bare.status, 2); assert.match(bare.stderr, /^error: no current sprint:/m);
});

test('status --blockers: three blocked tickets of one epic print the epic once', () => {
  const w = makeWorld({ tickets: [0, 1, 2, 3].map((n) => ({ key: `sp:demo/${n}`, epic: 'sp:demo' })), edges: [[1, 0], [2, 0], [3, 0]].map(([c, p]) => [`sp:demo/${c}`, `sp:demo/${p}`] as [string, string]), schedule: [0, 1, 2, 3].map((n) => [`sp:demo/${n}`, 'ana', 1] as [string, string, number]) });
  const r = w.run('status', '--blockers'); assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), ['3 tickets cannot start now', 'sp:demo', '  /1: waits for /0', '  /2: waits for /0', '  /3: waits for /0']);
  assert.equal(r.stdout.split('sp:demo').length - 1, 1);
});

test('status --blockers narrows by person and sprint, and defaults to the current sprint when sprint rows exist', () => {
  const w = makeWorld({
    tickets: [{ key: 'A-1' }, { key: 'A-2' }, { key: 'B-1' }, { key: 'B-2' }, { key: 'P-1' }], edges: [['A-2', 'A-1'], ['B-2', 'B-1']], people: [{ id: 'ana' }, { id: 'ben' }], sprints: SPRINTS, config: { handoff_delay: 0 },
    schedule: [['P-1', 'ana', 1], ['A-1', 'ana', 2], ['A-2', 'ana', 2], ['B-1', 'ben', 3], ['B-2', 'ben', 3]],
  });
  const cur = w.run('status', '--blockers'); assert.equal(cur.stdout.split('\n')[0], '1 ticket cannot start now (sprint 2; --sprint all for the whole plan)'); assert.match(cur.stdout, /^A-2: waits for A-1$/m);
  assert.equal(w.run('status', '--blockers', '--sprint', 'all').stdout.split('\n')[0], '2 tickets cannot start now');
  assert.equal(w.run('status', '--blockers', '--sprint', '3').stdout.split('\n')[0], '1 ticket cannot start now (sprint 3)');
  assert.equal(w.run('status', '--blockers', '--person', 'ben').stdout.split('\n')[0], '1 ticket cannot start now (ben)');
  assert.equal(w.run('status', '--blockers', '--person', 'ana', '--sprint', '2').stdout.split('\n')[0], '1 ticket cannot start now (ana, sprint 2)');
  assert.equal(w.run('status', '--blockers', '--sprint', 'soon').status, 2);
  assert.equal(w.run('status', '--sprint', 'all').status, 2, '--sprint all goes with --blockers');
});

test('status --blockers on a long chain: -v and --json are capped at 200 rows with a more line (R7)', () => {
  const n = 1200, keys = Array.from({ length: n }, (_, i) => `T-${i + 1}`);
  const w = makeWorld({ tickets: keys.map((key) => ({ key })), edges: keys.slice(1).map((k, i) => [k, keys[i] as string] as [string, string]), schedule: keys.map((k, i) => [k, i % 2 ? 'ben' : 'ana', 1 + Math.floor(i / 100)] as [string, string, number]), config: { end_sprint: 14, handoff_delay: 0 } });
  const j = w.run('status', '--blockers', '--json'); assert.equal(j.status, 0); assert.ok(j.stdout.length < 60000, `${j.stdout.length} bytes`);
  const d = JSON.parse(j.stdout).data; assert.deepEqual([d.count, d.tickets.length, d.more, d.truncated], [1199, 200, 999, true]);
  const v = w.run('status', '--blockers', '-v'); const lines = v.stdout.trimEnd().split('\n');
  assert.ok(lines.length <= 202, `${lines.length} lines`); assert.equal(lines.at(-1), 'more: 999 (use --limit, --sprint or --person)');
  const lim = JSON.parse(w.run('status', '--blockers', '--json', '--limit', '1199').stdout).data; assert.equal(lim.tickets.length, 1199); assert.equal(lim.truncated, false);
});

test('the status project view keeps hot, latest and stack differs behind -v', () => {
  const model = buildModel({ tickets: [{ key: 'T-1', sp: 1 }], schedule: [{ key: 'T-1', owner: 'ana', sprint: 1 }] });
  const extras = { decisions: [{ id: 'D-1', title: 'use postgres', date: '2026-12-01' }], modules: [{ repo: 'r', path: 'src/a.ts', hotspot: true, churn: 9, bus1: true }], repos: [{ id: 'r', cmds: { test: 'npm test' } }] } as never;
  const quiet = render(buildMap(model, { extras })).text, loud = render(buildMap(model, { extras, verbose: true })).text;
  assert.doesNotMatch(quiet, /^hot |^latest |stack differs/m);
  assert.match(loud, /^hot r:src\/a\.ts churn 9 bus1$/m); assert.match(loud, /^latest D-1 /m);
});
