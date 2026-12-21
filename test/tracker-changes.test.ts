// diffToTracker with the title in tracker.push: a differing plan title renames the issue and keeps the old one for the revert; without it nothing is renamed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { diffToTracker, DEFAULT_PUSH } from '../lib/tracker-changes.ts';
import type { DiffCfg, PlanTicket } from '../lib/tracker-changes.ts';

const T = (o: Partial<PlanTicket> & { key: string }): PlanTicket => ({ summary: o.key, epic: null, sp: null, owner: null, sprint: null, isEpic: !o.key.includes('/'), linked: null, ...o });
const CFG = (push: DiffCfg['push']): DiffCfg => ({ push, project: 'ACME', issueType: 'Task', epicType: 'Epic', closed: new Set(['Done']), closeTo: 'Done', reopenTo: 'To Do', named: { close: [], setStatus: null, violators: [], closeViolators: false, deleteKeys: [], allowDelete: false } });
const state = (summary: string, parent?: string | null) => new Map([['ACME-1', { key: 'ACME-1', summary, status: 'To Do', assignee: '', points: undefined, sprint: undefined, ...(parent !== undefined ? { parent } : {}), updated: 'x' }]]);
const tickets = [T({ key: 'sp:a', linked: 'ACME-100' }), T({ key: 'sp:a/1', summary: 'Add money helpers', epic: 'sp:a', linked: 'ACME-1' })];

test('the title is pushed only when tracker.push names it', () => {
  const on = diffToTracker({ tickets, reopened: new Set() }, state('Deliver money (part 1 of 2)'), CFG(['title']));
  assert.deepEqual(on.map((c) => [c.op, c.key, c.fields, c.before?.summary]), [['update', 'ACME-1', { summary: 'Add money helpers' }, 'Deliver money (part 1 of 2)']]);
  assert.deepEqual(diffToTracker({ tickets, reopened: new Set() }, state('Deliver money (part 1 of 2)'), CFG(DEFAULT_PUSH)), [], 'the default push never renames');
  assert.deepEqual(diffToTracker({ tickets, reopened: new Set() }, state('Add money helpers'), CFG(['title'])), [], 'the same title is no change');
});

test('a parent the tracker holds that differs from the plan epic is moved', () => {
  const r = diffToTracker({ tickets, reopened: new Set() }, state('Add money helpers', 'ACME-5'), CFG(['parent']));
  assert.deepEqual(r.map((c) => [c.fields, c.before?.parent]), [[{ parent: 'ACME-100' }, 'ACME-5']]);
});

test('an epic is created and updated without a sprint or an assignee; a task keeps both', () => {
  const tickets = [T({ key: 'sp:a', sprint: 8, owner: 'Ana', linked: null }), T({ key: 'sp:a/1', summary: 'Add x', epic: 'sp:a', sprint: 8, owner: 'Ana', linked: null })];
  const c = diffToTracker({ tickets, reopened: new Set() }, new Map(), CFG(['sprint', 'assignee']));
  const epic = c.find((x) => x.task === 'sp:a'), task = c.find((x) => x.task === 'sp:a/1');
  assert.deepEqual(Object.keys(epic?.fields ?? {}).sort(), ['issuetype', 'summary']);
  assert.equal(task?.fields.sprint, 8);
  assert.equal(task?.fields.assignee, 'Ana');
  const up = diffToTracker({ tickets: [T({ key: 'sp:a', sprint: 8, linked: 'ACME-9', isEpic: true })], reopened: new Set() }, new Map([['ACME-9', { key: 'ACME-9', summary: 'sp:a', status: 'To Do', assignee: '', points: undefined, sprint: 3, updated: 'x' }]]), CFG(['sprint']));
  assert.deepEqual(up, [], 'an epic already in Jira is never moved to a sprint');
});

test('the title push renames tasks only: an epic keeps the name it has in the tracker', () => {
  const tickets = [T({ key: 'sp:a', summary: 'Plan heading text', linked: 'ACME-9', isEpic: true })];
  const st = new Map([['ACME-9', { key: 'ACME-9', summary: 'NUG: Epic A', status: 'To Do', assignee: '', points: undefined, sprint: undefined, updated: 'x' }]]);
  assert.deepEqual(diffToTracker({ tickets, reopened: new Set() }, st, CFG(['title'])), []);
});

test('an epic the writer creates gets the configured prefix; a task and an existing epic do not', () => {
  const tickets = [T({ key: 'sp:a', summary: 'Catastro', linked: null }), T({ key: 'sp:a/1', summary: 'Add x', epic: 'sp:a', linked: null })];
  const c = diffToTracker({ tickets, reopened: new Set() }, new Map(), { ...CFG([]), epicPrefix: 'NUG: ' });
  assert.equal(c.find((x) => x.task === 'sp:a')?.fields.summary, 'NUG: Catastro');
  assert.equal(c.find((x) => x.task === 'sp:a/1')?.fields.summary, 'Add x');
});
