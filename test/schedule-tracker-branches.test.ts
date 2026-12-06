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
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-sched-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const p = path.join(d, '.plangraph');
  writePlanFile(p, 'tickets.jsonl', jl(tickets));
  writePlanFile(p, 'xrefs.jsonl', jl(xrefs));
  if (schedule.length) writePlanFile(p, 'schedule.jsonl', jl(schedule));
  fs.mkdirSync(path.join(p, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(p, 'cache/jira.jsonl'), jl(observed));
  for (const [ref, id, name] of [['jira:eco:Gabriel Carranza', 'gabriel', 'Gabriel Carranza'], ['jira:eco:Nalyd Costa', 'nalyd', 'Nalyd Costa']]) assert.equal(run(d, ['record', 'link', 'person', ref as string, id as string, '--name', name as string]).status, 0);
  return d;
}
const X = (id: string, xid: string, sys = 'jira:eco') => ({ type: 'ticket', id, sys, xid });
const sched = (d: string) => { try { return readPlanFile(path.join(d, '.plangraph'), 'schedule.jsonl').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ticketsOf = (d: string) => readPlanFile(path.join(d, '.plangraph'), 'tickets.jsonl').trim().split('\n').map((l) => JSON.parse(l));
const T = (key: string, extra: object = {}) => ({ key, title: key, ...extra });
const G = { assignee: 'Gabriel Carranza', sprint_name: 'Nugora Sprint 5', status: 'In Progress' };


test('--sys filters the observations; a bad --sys is a usage error', () => {
  const d = repo([T('sp:a/1'), T('sp:a/2')], [X('sp:a/1', 'ECO-1'), X('sp:a/2', 'ECO-2', 'jira')], [obs('ECO-1', G), obs('ECO-2', { ...G, assignee: 'Nobody Known' }, '2026-12-01', 'jira:other')]); // another assignee: a mapping holds across aliases (test/identity-alias.test.ts), so only a name nobody mapped is unmapped
  let r = run(d, ['record', 'schedule', 'tracker', '--sys', 'jira:eco']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 to write/); assert.match(r.stdout, /1 linked task\(s\) with no fetched observation/);
  r = run(d, ['record', 'schedule', 'tracker', '--sys', 'jira']);
  assert.match(r.stdout, /1 to write.*1 unmapped assignee/);
  r = run(d, ['record', 'schedule', 'tracker', '--sys', 'Bad Sys!']);
  assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--sys needs a tracker system/);
});

test('a bare jira xref takes the newest observation of any alias; a repeated key counts once; nothing to do prints no dry-run line', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'ECO-1', 'jira'), X('sp:a/1', 'ECO-1', 'jira')], [obs('ECO-1', { ...G, sprint_name: 'Nugora Sprint 3' }, '2026-11-01', 'jira:other'), obs('ECO-1', G, '2026-12-01', 'jira:eco')]);
  let r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(sched(d).map(({ key, sprint }) => ({ key, sprint })), [{ key: 'sp:a/1', sprint: 5 }]);
  r = run(d, ['record', 'schedule', 'tracker']);
  assert.match(r.stdout, /0 to write, 1 already scheduled/); assert.ok(!/dry run/.test(r.stdout), r.stdout);
});

test('-v lists each group, caps a long one with a count, and names the refs to map', () => {
  const n = 23, tickets = Array.from({ length: n }, (_, i) => T(`sp:a/${i + 1}`)), xrefs = tickets.map((t, i) => X(t.key, `ECO-${i + 1}`));
  const d = repo(tickets, xrefs, xrefs.map((x) => obs(x.xid, { assignee: 'Stranger One', sprint_name: 'Nugora Sprint 5' })));
  const r = run(d, ['record', 'schedule', 'tracker', '-v']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`${n} unmapped assignee`)); assert.match(r.stdout, /3 more unmapped assignee/);
  assert.match(r.stdout, /map with plangraph record link person REF PERSON: .*Stranger One/);
});

test('--sp ignores a negative or non-numeric size and keeps a size the plan has; --status alone updates tickets without schedule rows', () => {
  const d = repo([T('sp:a/1'), T('sp:a/2'), T('sp:a/3', { sp: 2 })], [X('sp:a/1', 'ECO-1'), X('sp:a/2', 'ECO-2'), X('sp:a/3', 'ECO-3')],
    [obs('ECO-1', { ...G, story_points: '-1' }), obs('ECO-2', { ...G, story_points: 'x' }), obs('ECO-3', { ...G, story_points: '8' })],
    [{ version: 'current', key: 'sp:a/1', owner: 'gabriel', sprint: 5 }, { version: 'current', key: 'sp:a/2', owner: 'gabriel', sprint: 5 }, { version: 'current', key: 'sp:a/3', owner: 'gabriel', sprint: 5 }]);
  let r = run(d, ['record', 'schedule', 'tracker', '--sp', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /size from tracker: 0 set/);
  assert.deepEqual(ticketsOf(d).map((t) => t.sp ?? null), [null, null, 2]);
  r = run(d, ['record', 'schedule', 'tracker', '--status', '--write']);
  assert.match(r.stdout, /jira_status from tracker: 3 set/); assert.match(r.stdout, /wrote 0 schedule row\(s\) and updated 3 ticket\(s\)/);
  assert.deepEqual(ticketsOf(d).map((t) => t.jira_status), ['In Progress', 'In Progress', 'In Progress']);
});

test('an assignee the identity map does not hold leaves the plan row alone; a changed owner with --overwrite-owner is written', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'ECO-1')], [obs('ECO-1', { assignee: 'Nalyd Costa', sprint_name: 'Nugora Sprint 5' })], [{ version: 'current', key: 'sp:a/1', owner: 'gabriel', sprint: 5 }]);
  let r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.match(r.stdout, /0 to write, 0 already scheduled, 1 kept/);
  r = run(d, ['record', 'schedule', 'tracker', '--overwrite-owner', '--write']);
  assert.match(r.stdout, /1 to write/); assert.equal(sched(d).find((s) => s.key === 'sp:a/1')?.owner, 'nalyd');
});

test('an older observation after a newer one in the file does not replace it; an archived schedule row is not the current plan; two keys on one task use the lowest', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'ECO-9'), X('sp:a/1', 'ECO-2')],
    [obs('ECO-2', G, '2026-12-01'), obs('ECO-2', { ...G, sprint_name: 'Nugora Sprint 2' }, '2026-10-01'), obs('ECO-9', { ...G, sprint_name: 'Nugora Sprint 9' })],
    [{ version: 'v3', key: 'sp:a/1', owner: 'nalyd', sprint: 1 }]);
  const r = run(d, ['record', 'schedule', 'tracker', '--write']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 to write/);
  assert.deepEqual(sched(d).filter((s) => s.version === 'current').map(({ key, owner, sprint }) => ({ key, owner, sprint })), [{ key: 'sp:a/1', owner: 'gabriel', sprint: 5 }]);
});

test('a linked key whose task is not a ticket row, and an observation with no assignee, give no row and no error', () => {
  const d = repo([T('sp:a/1')], [X('sp:a/1', 'ECO-1'), X('sp:ghost/1', 'ECO-2')], [obs('ECO-1', { sprint_name: 'Nugora Sprint 5', status: 'To Do' }), obs('ECO-2', { ...G, story_points: '3' })]);
  const r = run(d, ['record', 'schedule', 'tracker', '--sp', '--status']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 unmapped assignee/);
  assert.match(r.stdout, /dry run: nothing written; add --write to write 1 schedule row\(s\) and update 1 ticket\(s\)/);
});
