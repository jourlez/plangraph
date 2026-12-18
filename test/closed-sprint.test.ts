import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { currentSprint, sprintDates, sprintLength, trackerSprintStates, mergeSprintRows, carriedOver } from '../lib/sprint-now.ts';
import { buildModel } from '../lib/model.ts';

after(() => cleanupWorlds());
const obs = (xid: string, f: Record<string, string>) => ({ sys: 'jira:alpha', xid, type: 'ticket', fields: { summary: `about ${xid}`, ...f }, links: [], fp: Buffer.from(xid).toString('hex').padEnd(16, '0').slice(0, 16), seen: '2026-12-04' });
const CACHE = [
  obs('E-1', { status: 'Done', sprint_name: 'Team Sprint 1', sprint_state: 'closed', sprint: '11', story_points: '3' }),
  obs('E-2', { status: 'To Do', sprint_name: 'Team Sprint 2', sprint_state: 'closed', sprint: '12' }),
  obs('E-3', { status: 'In Progress', sprint_name: 'Team Sprint 3', sprint_state: 'active', sprint: '13' }),
  obs('E-4', { status: 'To Do', sprint_name: 'Team Sprint 4', sprint_state: 'future', sprint: '14' }),
];
const T = (key: string, sp = 1, extra: Record<string, unknown> = {}) => ({ key, sp, ...extra });

// ---------- lib/sprint-now.ts ----------
test('currentSprint: active first (lowest), then dates, then after the last closed, then config, else null', () => {
  const rows = [{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }, { n: 3, state: 'ACTIVE' }, { n: 4, state: 'active' }];
  assert.deepEqual(currentSprint(rows, '2026-12-09'), { n: 3, source: 'active' });
  const dated = [{ n: 1, state: 'closed', start: '2026-11-02', end: '2026-11-15' }, { n: 2, state: 'future', start: '2026-12-07', end: '2026-12-20' }];
  assert.deepEqual(currentSprint(dated, '2026-12-09'), { n: 2, source: 'dates' });
  assert.deepEqual(currentSprint([{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }], '2026-12-09'), { n: 3, source: 'after-closed' });
  assert.deepEqual(currentSprint([], '2026-12-09', { current_sprint: 6 }), { n: 6, source: 'config' });
  assert.equal(currentSprint([], '2026-12-09', { current_sprint: 'six' }), null);
  assert.equal(currentSprint([{ n: 5, state: 'future' }], '2026-12-09'), null);
});
test('sprintDates: own dates, forward extrapolation by sprint_length_days, nothing before the first dated sprint', () => {
  const rows = [{ n: 1, start: '2026-11-02', end: '2026-11-15' }, { n: 2, start: '2026-11-16', end: '2026-11-29' }];
  assert.deepEqual(sprintDates(rows, 2, 14), { start: '2026-11-16', end: '2026-11-29', extrapolated: false, anchor: null });
  assert.deepEqual(sprintDates(rows, 4, 14), { start: '2026-12-14', end: '2026-12-27', extrapolated: true, anchor: 2 });
  assert.deepEqual(sprintDates(rows, 3, 7), { start: '2026-11-30', end: '2026-12-06', extrapolated: true, anchor: 2 });
  assert.equal(sprintDates([{ n: 3, start: '2026-12-01', end: '2026-12-14' }], 2, 14), null);
  assert.equal(sprintDates([{ n: 1 }], 2, 14), null);
  assert.equal(sprintLength({ sprint_length_days: 0 }), 14); assert.equal(sprintLength({ sprint_length_days: 10 }), 10); assert.equal(sprintLength(undefined), 14);
});
test('trackerSprintStates: the highest tracker sprint id of a number wins; unnumbered and odd states are skipped', () => {
  const m = trackerSprintStates([
    { sprint_name: 'Team Sprint 1', sprint_state: 'closed', sprint: '11' }, { sprint_name: 'Board B Sprint 1', sprint_state: 'active', sprint: '21' },
    { sprint_name: 'Backlog', sprint_state: 'active', sprint: '31' }, { sprint_name: 'Sprint 2', sprint_state: 'weird', sprint: '41' }, { sprint_name: 'Sprint 3', sprint_state: 'future' },
  ]);
  assert.deepEqual([...m], [[1, { state: 'active', id: '21' }], [3, { state: 'future', id: null }]]);
});
test('mergeSprintRows: the tracker state wins, dates stay, a new number gets {n, state}', () => {
  const r = mergeSprintRows([{ n: 1, state: 'active', start: '2026-11-02', end: '2026-11-15' }, { n: 2, state: 'closed' }], new Map([[1, { state: 'closed' as const }], [2, { state: 'closed' as const }], [3, { state: 'future' as const }]]));
  assert.deepEqual(r, { rows: [{ n: 1, state: 'closed', start: '2026-11-02', end: '2026-11-15' }, { n: 3, state: 'future' }], added: 1, changed: 1 });
});
test('carriedOver counts only open, free tickets placed in a closed sprint', () => {
  const m = buildModel({ tickets: [T('T-1', 3), T('T-2', 2), { key: 'T-3', sp: 5, jira_status: 'Done' }], schedule: [{ key: 'T-1', owner: 'ana', sprint: 1 }, { key: 'T-2', owner: 'ana', sprint: 2 }, { key: 'T-3', owner: 'ana', sprint: 1 }], sprints: [{ n: 1, state: 'closed' }] });
  assert.deepEqual(carriedOver(m), { keys: ['T-1'], sp: 3, sprints: [1] });
});

// ---------- the tracker cache writes the rows ----------
test('record history --write records the tracker sprints; a dry run writes nothing', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2')], schedule: [['T-1', 'ana', 3], ['T-2', 'ana', 3]], cache: CACHE });
  const dry = w.run('record', 'history'); assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^sprints from tracker: 4 known \(2 closed, 1 active, 1 future\): 4 new, 0 changed \(dry run: add --write\)$/m);
  assert.deepEqual(w.rows('sprints.jsonl'), []);
  const r = w.run('record', 'history', '--write'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^sprints from tracker: 4 known \(2 closed, 1 active, 1 future\): 4 new, 0 changed \(written; run plangraph maintain build\)$/m);
  assert.deepEqual(w.rows('sprints.jsonl'), [{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }, { n: 3, state: 'active' }, { n: 4, state: 'future' }]);
  assert.equal(w.run('maintain', 'build').status, 0); // the sprint rows are plan text: the index follows after a build
  assert.equal(w.run('record', 'history', '--write').stdout.includes('0 new, 0 changed'), true, 'a second run changes nothing');
});
test('after the rows exist, try refuses a closed sprint (S7)', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2')], schedule: [['T-1', 'ana', 3], ['T-2', 'ben', 3]], cache: CACHE });
  assert.equal(w.run('try', 'T-2', '--sprint', '1').status, 0, 'before: no rows, so sprint 1 is open');
  assert.equal(w.run('record', 'history', '--write').status, 0); assert.equal(w.run('maintain', 'build').status, 0);
  const r = w.run('try', 'T-2', '--sprint', '1'); assert.equal(r.status, 1); assert.match(r.stdout, /SPRINT_CLOSED S1/);
});
test('record schedule tracker --write also records the sprints', () => {
  const w = makeWorld({ tickets: [T('T-1')], cache: CACHE });
  const r = w.run('record', 'schedule', 'tracker', '--write'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^sprints from tracker: 4 known .*: 4 new, 0 changed \(written; run plangraph maintain build\)$/m);
  assert.equal(w.rows('sprints.jsonl').length, 4);
});

// ---------- check ----------
test('check names the open tickets in closed sprints and exits 1; done tickets and open sprints do not count', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2), T('T-3', 5, { jira_status: 'Done' })], schedule: [['T-1', 'ana', 1], ['T-2', 'ana', 2], ['T-3', 'ana', 1]], sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'active' }] });
  const r = w.run('check'); assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^error: OPEN_IN_CLOSED_SPRINT 1 open ticket \(3 SP\) is placed in closed sprint S1; first: T-1; next: `plangraph try T-1 --find` lists the sprints it can move to and `plangraph record repair T-1 --sprint N` applies one \(`--dry-run` previews\); to re-plan them all, set first_sprint in config.json to the next open sprint and run plangraph-solve-run \(the plan skill\)$/m);
  const ok = makeWorld({ tickets: [T('T-1', 3)], schedule: [['T-1', 'ana', 1]] });
  assert.equal(ok.run('check').status, 0, 'a plan with no sprint rows has no closed sprint');
});
test('check lists the closed sprints and at most five keys for many tickets', () => {
  const keys = Array.from({ length: 7 }, (_, i) => `T-${i + 1}`);
  const w = makeWorld({ tickets: keys.map((k) => T(k)), schedule: keys.map((k, i) => [k, 'ana', 1 + (i % 2)] as [string, string, number]), sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }] });
  assert.match(w.run('check').stdout, /^error: OPEN_IN_CLOSED_SPRINT 7 open tickets \(7 SP\) are placed in closed sprints S1, S2; first: T-1 T-2 T-3 T-4 T-5; next: `plangraph try T-1 --find` /m);
});
test('the next step named by check works: try KEY --find lists slots and record repair --dry-run previews a move', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], schedule: [['T-1', 'ana', 1], ['T-2', 'ana', 3]], sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }, { n: 3, state: 'active' }] });
  const f = w.run('try', 'T-1', '--find');
  assert.equal(f.status, 0, f.stdout + f.stderr); assert.match(f.stdout, /^FIND T-1 /m); assert.match(f.stdout, /plangraph try T-1 --sprint 3/);
  const d = w.run('record', 'repair', 'T-1', '--sprint', '3', '--dry-run');
  assert.equal(d.status, 0, d.stdout + d.stderr); assert.match(d.stdout, /^PLAN: 1 move\(s\)/m); assert.match(d.stdout, /dry run/);
});
test('status says once that open tasks sit in closed sprints and where to look', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], schedule: [['T-1', 'ana', 1], ['T-2', 'ana', 3]], sprints: [{ n: 1, state: 'closed' }, { n: 3, state: 'active' }] });
  const r = w.run('status');
  assert.equal((r.stdout.match(/in closed sprints/g) ?? []).length, 1, r.stdout);
  assert.match(r.stdout, /^1 open task \(3 SP\) sits in closed sprints \(S1\): plangraph check names the next step$/m);
  assert.doesNotMatch(makeWorld({ tickets: [T('T-1', 3)], schedule: [['T-1', 'ana', 1]] }).run('status').stdout, /closed sprints/);
});

// ---------- current ----------
test('status --sprint current is the active sprint; config.current_sprint is the fallback; neither is exit 2', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], schedule: [['T-1', 'ana', 3], ['T-2', 'ben', 2]], sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'closed' }, { n: 3, state: 'active' }] });
  const cur = w.run('status', '--sprint', 'current'), three = w.run('status', '--sprint', '3');
  assert.equal(cur.status, 0, cur.stderr); assert.equal(cur.stdout, three.stdout); assert.match(cur.stdout, /^ana: 3 SP/m);
  const bare = makeWorld({ tickets: [T('T-1')], schedule: [['T-1', 'ana', 1]] });
  const none = bare.run('status', '--sprint', 'current'); assert.equal(none.status, 2);
  assert.match(none.stderr, /^error: no current sprint: record sprint N --state active, or set current_sprint in config.json$/m);
  const cfg = makeWorld({ tickets: [T('T-1')], schedule: [['T-1', 'ana', 6]], config: { current_sprint: 6, end_sprint: 8 } });
  assert.match(cfg.run('status', '--sprint', 'current').stdout, /^ana: 1 SP/m);
  assert.equal(w.run('status', '--sprint', 'soon').status, 2);
});
test('try and record repair accept --sprint current', () => {
  const w = makeWorld({ tickets: [T('T-1', 3)], schedule: [['T-1', 'ana', 1]], sprints: [{ n: 1, state: 'closed' }, { n: 2, state: 'active' }], config: { end_sprint: 8 } });
  const r = w.run('try', 'T-1', '--sprint', 'current'); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /^OK: T-1 -> ana S2\./);
  assert.equal(w.run('record', 'repair', 'T-1', '--sprint', 'current').status, 0);
  assert.equal(w.run('maintain', 'build').status, 0);
  assert.match(w.run('status', '--sprint', '2').stdout, /^ana: 3 SP/m);
});

// ---------- record sprint, dates ----------
test('record sprint writes a row, merges with an existing one and validates its input', () => {
  const w = makeWorld({ tickets: [T('T-1')], schedule: [['T-1', 'ana', 1]] });
  const r = w.run('record', 'sprint', '4', '--start', '2026-12-14', '--end', '2026-12-27'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^sprint 4: start 2026-12-14, end 2026-12-27$/m); assert.match(r.stdout, /^run plangraph maintain build: sprint rows are plan text$/m);
  assert.equal(w.run('record', 'sprint', '4', '--state', 'active').status, 0);
  assert.deepEqual(w.rows('sprints.jsonl'), [{ n: 4, state: 'active', start: '2026-12-14', end: '2026-12-27' }]);
  for (const bad of [['5'], ['0', '--state', 'closed'], ['x', '--state', 'closed'], ['5', '--start', '2026-12-14'], ['5', '--start', '2026-12-30', '--end', '2026-12-27'], ['5', '--start', '2026-02-30', '--end', '2026-03-02'], ['5', '--state', 'over']]) {
    assert.equal(w.run('record', 'sprint', ...bad).status, 2, bad.join(' '));
  }
});
test('forecast and status --line print the end date when sprints are dated', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], schedule: [['T-1', 'ana', 3], ['T-2', 'ana', 4]], sprints: [{ n: 1, state: 'closed', start: '2026-11-02', end: '2026-11-15' }, { n: 2, state: 'closed', start: '2026-11-16', end: '2026-11-29' }, { n: 3, state: 'active' }] });
  const f = w.run('forecast', '--risk', '--runs', '20'); assert.equal(f.status, 0, f.stderr);
  assert.match(f.stdout, /^plan end: sprint 4 ends 2026-12-27 \(extrapolated from sprint 2: sprint_length_days 14\)$/m);
  assert.match(w.run('status', '--line').stdout, /last sprint 4 \(ends 2026-12-27\)/);
  const undated = makeWorld({ tickets: [T('T-1')], schedule: [['T-1', 'ana', 2]] });
  assert.doesNotMatch(undated.run('forecast', '--risk', '--runs', '20').stdout, /plan end:/);
  assert.doesNotMatch(undated.run('status', '--line').stdout, /ends/);
});

// ---------- carry-over ----------
test('maintain schedule says how many open tickets left closed sprints (F2)', () => {
  const w = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], people: [{ id: 'ana' }, { id: 'ben' }], schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 2]], sprints: [{ n: 1, state: 'closed' }] });
  const refused = w.run('maintain', 'schedule', w.file('stay.json', [{ item: 'T-1', owner: 'ana', sprint: 1 }, { item: 'T-2', owner: 'ben', sprint: 2 }]), 'old');
  assert.equal(refused.status, 4); assert.match(refused.stderr, /SPRINT_CLOSED 1/);
  const f = w.file('move.json', [{ item: 'T-1', owner: 'ana', sprint: 2 }, { item: 'T-2', owner: 'ben', sprint: 2 }]);
  const r = w.run('maintain', 'schedule', f, 'old'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^carried over: 1 open ticket \(3 SP\) left closed sprints$/m);
  const w2 = makeWorld({ tickets: [T('T-1', 3), T('T-2', 2)], people: [{ id: 'ana' }, { id: 'ben' }], schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 2]], sprints: [{ n: 1, state: 'closed' }] });
  assert.equal(w2.json('maintain', 'schedule', w2.file('m.json', [{ item: 'T-1', owner: 'ana', sprint: 2 }, { item: 'T-2', owner: 'ben', sprint: 2 }]), 'old').data.carried_over, 1);
});
