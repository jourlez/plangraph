// drift: DRIFT_PARENT (the issue sits under another epic than its plan's) and DRIFT_TITLE (the plan title differs, reported only when titles are pushed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { drift } from '../lib/graph/drift.ts';
import type { DriftInput } from '../lib/graph/drift.ts';

const EPIC = { sys: 'jira:x', xid: 'E-100', type: 'ticket', fields: { status: 'To Do', title: 'Plan A' }, links: [], seen: '2026-12-20' };
const IN = (o: Partial<DriftInput> = {}): DriftInput => ({
  tickets: [{ key: 'sp:a', summary: 'Plan A' }, { key: 'sp:a/1', summary: 'Add money helpers', epic: 'sp:a', jira_status: '' }] as never,
  schedule: [], edges: [],
  xrefs: [{ type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'E-100' }, { type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'E-1' }],
  obs: [EPIC, { sys: 'jira:x', xid: 'E-1', type: 'ticket', fields: { status: 'To Do', title: 'Deliver money (part 1 of 2)', summary: 'Deliver money (part 1 of 2)', parent: 'E-5' }, links: [], seen: '2026-12-20' }],
  closed: new Set(['Done']), staleDays: 14, today: '2026-12-21', ...o,
});
const codes = (i: DriftInput) => drift(i).map((f) => `${f.code} ${f.key} ${f.plan} ${f.ext}`);

test('off unless asked: no check option, no parent or title finding', () => {
  assert.deepEqual(codes(IN()), []);
});

test('DRIFT_PARENT names the plan epic issue and the parent the tracker holds; DRIFT_TITLE only with the title check', () => {
  assert.deepEqual(codes(IN({ check: { title: false, parent: true } })), ['DRIFT_PARENT sp:a/1 E-100 E-5']);
  assert.deepEqual(codes(IN({ check: { title: true, parent: true } })), ['DRIFT_PARENT sp:a/1 E-100 E-5', 'DRIFT_TITLE sp:a/1 Add money helpers Deliver money (part 1 of 2)']);
});

test('the right parent, an observation with no parent, and an epic with no issue are no drift', () => {
  const fields = (f: object) => [EPIC, { sys: 'jira:x', xid: 'E-1', type: 'ticket', fields: { status: 'To Do', title: 'Add money helpers', ...f }, links: [], seen: '2026-12-20' }];
  const on = { check: { title: true, parent: true } };
  assert.deepEqual(codes(IN({ ...on, obs: fields({ parent: 'E-100' }) })), []);
  assert.deepEqual(codes(IN({ ...on, obs: fields({}) })), []);
  assert.deepEqual(codes(IN({ ...on, obs: fields({ parent: 'E-5' }), xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'E-1' }] })), []);
});
