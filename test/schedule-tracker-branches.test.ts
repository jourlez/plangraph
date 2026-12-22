// record schedule tracker, the branches the first test file leaves: schedule rows (owner, sprint) from the tracker observations of the tasks that have a tracked_by xref; dry run unless --write.
// Real runs of bin/plangraph in mkdtemp repos (removed in `after`). NOT covered: a symlinked schedule file (the shared precheck in commands.test.ts).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readPlanFile, writePlanFile } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const obs = (xid: string, f: Record<string, string>, seen = '2026-12-01', sys = 'jira:eco') => ({ sys, xid, type: 'ticket', fields: f, links: [], fp: '0123456789abcdef', seen });

function repo(tickets: object[], xrefs: object[], observed: object[], schedule: object[] = []) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-sched-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const p = path.join(d, '.plangraph');
  writePlanFile(p, 'tickets.jsonl', jl(tickets));
  writePlanFile(p, 'xrefs.jsonl', jl(xrefs));
  if (schedule.length) writePlanFile(p, 'schedule.jsonl', jl(schedule));
  fs.mkdirSync(path.join(p, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(p, 'cache/jira.jsonl'), jl(observed));
  for (const [ref, id, name] of [['jira:eco:Alex Rivera', 'alex', 'Alex Rivera'], ['jira:eco:Sam Ortiz', 'sam', 'Sam Ortiz']]) assert.equal(run(d, ['record', 'link', 'person', ref as string, id as string, '--name', name as string]).status, 0);
  return d;
}
const X = (id: string, xid: string, sys = 'jira:eco') => ({ type: 'ticket', id, sys, xid });
const sched = (d: string) => { try { return readPlanFile(path.join(d, '.plangraph'), 'schedule.jsonl').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ticketsOf = (d: string) => readPlanFile(path.join(d, '.plangraph'), 'tickets.jsonl').trim().split('\n').map((l) => JSON.parse(l));
const T = (key: string, extra: object = {}) => ({ key, title: key, ...extra });
const G = { assignee: 'Alex Rivera', sprint_name: 'Acme Sprint 5', status: 'In Progress' };


test('--sys filters the observations; a bad --sys is a usage error', () => {
  const d = repo([T('sp:a/1'), T('sp:a/2')], [X('sp:a/1', 'PRJ-1'), X('sp:a/2', 'PRJ-2', 'jira')], [obs('PRJ-1', G), obs('PRJ-2', { ...G, assignee: 'Nobody Known' }, '2026-12-01', 'jira:other')]); // another assignee: a mapping holds across aliases (test/identity-alias.test.ts), so only a name nobody mapped is unmapped
  let r = run(d, ['record', 'schedule', 'tracker', '--sys', 'jira:eco']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 to write/); assert.match(r.stdout, /1 linked task\(s\) with no fetched observation/);
  r = run(d, ['record', 'schedule', 'tracker', '--sys', 'jira']);
  assert.match(r.stdout, /1 to write.*1 unmapped assignee/);
  r = run(d, ['record', 'schedule', 'tracker', '--sys', 'Bad Sys!']);
  assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--sys needs a tracker system/);
});

test('a bare jira xref takes the newest observation of any alias; a repeated key counts once; nothing to do prints no dry-run line', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'PRJ-1', 'jira'), X('sp:a/1', 'PRJ-1', 'jira')], [obs('PRJ-1', { ...G, sprint_name: 'Acme Sprint 3' }, '2026-11-01', 'jira:other'), obs('PRJ-1', G, '2026-12-01', 'jira:eco')]);
  let r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(sched(d).map(({ key, sprint }) => ({ key, sprint })), [{ key: 'sp:a/1', sprint: 5 }]);
  r = run(d, ['record', 'schedule', 'tracker']);
  assert.match(r.stdout, /0 to write, 1 already scheduled/); assert.ok(!/dry run/.test(r.stdout), r.stdout);
});

test('-v lists each group, caps a long one with a count, and names the refs to map', () => {
  const n = 23, tickets = Array.from({ length: n }, (_, i) => T(`sp:a/${i + 1}`)), xrefs = tickets.map((t, i) => X(t.key, `ECO-${i + 1}`));
  const d = repo(tickets, xrefs, xrefs.map((x) => obs(x.xid, { assignee: 'Stranger One', sprint_name: 'Acme Sprint 5' })));
  const r = run(d, ['record', 'schedule', 'tracker', '-v']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`${n} unmapped assignee`)); assert.match(r.stdout, /3 more unmapped assignee/);
  assert.match(r.stdout, /map with plangraph record link person REF PERSON: .*Stranger One/);
});

test('--sp ignores a negative or non-numeric size and keeps a size the plan has; --status alone stores nothing (format 6: the status is derived from the tracker)', () => {
  const d = repo([T('sp:a/1'), T('sp:a/2'), T('sp:a/3', { sp: 2 })], [X('sp:a/1', 'PRJ-1'), X('sp:a/2', 'PRJ-2'), X('sp:a/3', 'PRJ-3')],
    [obs('PRJ-1', { ...G, story_points: '-1' }), obs('PRJ-2', { ...G, story_points: 'x' }), obs('PRJ-3', { ...G, story_points: '8' })],
    [{ version: 'current', key: 'sp:a/1', owner: 'alex', sprint: 5 }, { version: 'current', key: 'sp:a/2', owner: 'alex', sprint: 5 }, { version: 'current', key: 'sp:a/3', owner: 'alex', sprint: 5 }]);
  let r = run(d, ['record', 'schedule', 'tracker', '--sp', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /size from tracker: 0 set/);
  assert.deepEqual(ticketsOf(d).map((t) => t.sp ?? null), [null, null, 2]);
  r = run(d, ['record', 'schedule', 'tracker', '--status', '--write']);
  assert.match(r.stdout, /status from tracker: nothing stored; a task's status is derived from the tracker when the index is built/); assert.doesNotMatch(r.stdout, /wrote /);
  assert.deepEqual(ticketsOf(d).map((t) => t.jira_status), [undefined, undefined, undefined], 'no ticket row holds a status');
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  for (const k of ['sp:a/1', 'sp:a/2', 'sp:a/3']) assert.match(run(d, ['ticket', k]).stdout, /Jira In Progress/, `${k} reads the tracker's status once the index is built`);
});

test('an assignee the identity map does not hold leaves the plan row alone; a changed owner with --overwrite-owner is written', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'PRJ-1')], [obs('PRJ-1', { assignee: 'Sam Ortiz', sprint_name: 'Acme Sprint 5' })], [{ version: 'current', key: 'sp:a/1', owner: 'alex', sprint: 5 }]);
  let r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.match(r.stdout, /0 to write, 0 already scheduled, 1 kept/);
  r = run(d, ['record', 'schedule', 'tracker', '--overwrite-owner', '--write']);
  assert.match(r.stdout, /1 to write/); assert.equal(sched(d).find((s) => s.key === 'sp:a/1')?.owner, 'sam');
});

test('an older observation after a newer one in the file does not replace it; an archived schedule row is not the current plan; two keys on one task use the lowest', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'PRJ-9'), X('sp:a/1', 'PRJ-2')],
    [obs('PRJ-2', G, '2026-12-01'), obs('PRJ-2', { ...G, sprint_name: 'Acme Sprint 2' }, '2026-10-01'), obs('PRJ-9', { ...G, sprint_name: 'Acme Sprint 9' })],
    [{ version: 'v3', key: 'sp:a/1', owner: 'sam', sprint: 1 }]);
  const r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 to write/);
  assert.deepEqual(sched(d).filter((s) => s.version === 'current').map(({ key, owner, sprint }) => ({ key, owner, sprint })), [{ key: 'sp:a/1', owner: 'alex', sprint: 5 }]);
});

test('a linked key whose task is not a ticket row, and an observation with no assignee, give no row and no error', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'PRJ-1'), X('sp:ghost/1', 'PRJ-2')], [obs('PRJ-1', { sprint_name: 'Acme Sprint 5', status: 'To Do' }), obs('PRJ-2', { ...G, story_points: '3' })]);
  const r = run(d, ['record', 'schedule', 'tracker', '--sp', '--status']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 unmapped assignee/);
  assert.match(r.stdout, /dry run: nothing written; add --write to write 1 schedule row\(s\)\n/);
});

test('--sp reads story points stored as a number (the history tier writes numbers) as well as a numeric string, and says why when nothing is sized', () => {
  const d = repo([T('sp:a/1'), T('sp:a/2'), T('sp:a/3')], [X('sp:a/1', 'PRJ-1'), X('sp:a/2', 'PRJ-2'), X('sp:a/3', 'PRJ-3')],
    [obs('PRJ-1', { ...G, story_points: 3 as unknown as string }), obs('PRJ-2', { ...G, story_points: '5' }), obs('PRJ-3', { ...G })],
    [{ version: 'current', key: 'sp:a/1', owner: 'alex', sprint: 5 }, { version: 'current', key: 'sp:a/2', owner: 'alex', sprint: 5 }, { version: 'current', key: 'sp:a/3', owner: 'alex', sprint: 5 }]);
  const r = run(d, ['record', 'schedule', 'tracker', '--sp', '--write']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /size from tracker: 2 set \(only where the plan has none\); 1 unsized linked task\(s\) have no story points/);
  assert.deepEqual(ticketsOf(d).map((t) => t.sp ?? null), [3, 5, null]);
});
