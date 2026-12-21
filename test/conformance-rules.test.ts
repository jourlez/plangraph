// lib/conformance.ts: each rule is an exact check over plain rows; a rule the config does not name does not run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { conformance } from '../lib/conformance.ts';
import type { ConfInput, ConfTask } from '../lib/conformance.ts';

const T = (o: Partial<ConfTask> & { key: string }): ConfTask => ({ title: 'Add x', sp: 3, owner: 'ana', sprint: 1, open: true, epic: 'sp:a', plan: 'a.md', files: 1, issues: [], ...o });
const IN = (o: Partial<ConfInput> = {}): ConfInput => ({ tasks: [], epicIssue: new Map(), edges: [], parentOf: new Map(), unownedIssues: [], caps: { ana: 10, bo: 10 }, minPerSprint: {}, requirements: null, doneOverOpen: [], ...o });
const run = (i: ConfInput, cfg: unknown) => Object.fromEntries(conformance(i, cfg).map((r) => [r.rule, r.violations]));

test('no rule named: nothing runs; an unknown rule name is refused', () => {
  assert.deepEqual(conformance(IN(), {}), []);
  assert.throws(() => conformance(IN(), { nope: true }), /not a rule/);
});

test('load: above cap plus the window fails; below the minimum fails except in the last sprint', () => {
  const tasks = [T({ key: 'sp:a/1', sp: 10, sprint: 1 }), T({ key: 'sp:a/2', sp: 2, sprint: 2 }), T({ key: 'sp:a/3', sp: 12, owner: 'bo', sprint: 1 }), T({ key: 'sp:a/4', sp: 6, owner: 'bo', sprint: 2 })];
  const v = run(IN({ tasks, minPerSprint: { ana: 8, bo: 5 } }), { load: { above: 1 } }).load as string[];
  assert.deepEqual(v, ['bo sprint 1: 12 is above 11'], 'ana sprint 2 is the last sprint: exempt from the minimum');
  assert.deepEqual(run(IN({ tasks, minPerSprint: { ana: 8 } }), { load: { above: 5, min: false } }).load, []);
});

test('handoff: the same sprint is allowed for one person only', () => {
  const tasks = [T({ key: 'sp:a/1', owner: 'ana' }), T({ key: 'sp:a/2', owner: 'ana' }), T({ key: 'sp:a/3', owner: 'bo' }), T({ key: 'sp:a/4', owner: 'bo', sprint: 2 })];
  const edges = [{ consumer: 'sp:a/2', producer: 'sp:a/1' }, { consumer: 'sp:a/3', producer: 'sp:a/1' }, { consumer: 'sp:a/4', producer: 'sp:a/1' }];
  assert.deepEqual(run(IN({ tasks, edges }), { handoff: true }).handoff, ['sp:a/3 (bo, sprint 1) needs sp:a/1 (ana, sprint 1)']);
});

test('epics, parent and one_to_one', () => {
  const tasks = [T({ key: 'sp:a/1', issues: ['E-1'] }), T({ key: 'sp:a/2', plan: 'b.md', epic: 'sp:a', issues: ['E-1'] }), T({ key: 'sp:a/3', issues: ['E-3', 'E-4'] })];
  const i = IN({ tasks, epicIssue: new Map([['sp:a', 'E-100'], ['sp:z', null]]), parentOf: new Map([['E-1', 'E-100'], ['E-3', 'E-999']]), unownedIssues: ['E-7'] });
  const r = run(i, { epics: { require_tracker: true }, parent: true, one_to_one: true });
  assert.deepEqual(run(i, { epics: true }).epics, ['epic sp:a holds 2 plans'], 'without require_tracker an epic with no tracker epic is not a violation');
  assert.deepEqual(r.epics, ['epic sp:a holds 2 plans', 'epic sp:z has no tracker epic']);
  assert.deepEqual(r.parent, ['sp:a/3 E-3: parent E-999, its plan epic is E-100']);
  assert.deepEqual(r.one_to_one, ['sp:a/3 is linked to 2 issues: E-3, E-4', 'issue E-1 is claimed by sp:a/1, sp:a/2', 'issue E-7 has no plan task']);
});

test('max_points, titles and files', () => {
  const tasks = [T({ key: 'sp:a/1', sp: 9 }), T({ key: 'sp:a/2', title: 'Deliver x (part 1 of 2)' }), T({ key: 'sp:a/3', title: 'Budget rules' }), T({ key: 'sp:a/4', files: 0 }), T({ key: 'sp:a/5', files: 0 }), T({ key: 'sp:a/6', files: 0, noFiles: 'read-only check' })];
  const r = run(IN({ tasks }), { max_points: 8, titles: { verbs: ['add', 'deliver'] }, files: { exempt: { 'sp:a/5': 'docs only' } } });
  assert.deepEqual(r.max_points, ['sp:a/1: 9 points']);
  assert.deepEqual(r.titles, ['sp:a/2 "Deliver x (part 1 of 2)" holds a forbidden pattern', 'sp:a/3 "Budget rules" starts with "budget", not a listed verb']);
  assert.deepEqual(r.files, ['sp:a/4 lists no file and has no exemption']);
});

test('requirements and done_over_open', () => {
  const r = run(IN({ requirements: { uncovered: ['R1'], fragments: ['R2'], suspect: [] }, doneOverOpen: ['sp:a/1 needs sp:a/2'] }), { requirements: true, done_over_open: true });
  assert.deepEqual(r.requirements, ['R1 has no task', 'R2 is a fragment nobody waived']);
  assert.deepEqual(r.done_over_open, ['sp:a/1 needs sp:a/2']);
  assert.deepEqual(run(IN({ doneOverOpen: ['sp:a/1 needs sp:a/2'] }), { done_over_open: { accepted: { 'sp:a/1 needs sp:a/2': 'built and read before its producer' } } }).done_over_open, []);
  assert.deepEqual(run(IN({ doneOverOpen: ['sp:a/1 needs sp:a/2'] }), { done_over_open: { accepted: { 'sp:a/1 needs sp:a/2': ' ' } } }).done_over_open, ['sp:a/1 needs sp:a/2'], 'a reason is required');
});
