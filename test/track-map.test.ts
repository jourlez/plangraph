// planTrackMap: link plan tickets to Jira keys from a map file the repository already has (id -> key), with the id format given as a pattern.
// Split tasks (several keys for one task) link the first key (ids sorted, so `.p1` before `.p2`) and report the rest. Pure; no I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planTrackMap } from '../lib/integrations/keymap.ts';

const ID = /^T:(.+)#(\d+)(?:\.p\d+)?$/, EPIC = /^E:(.+)$/;
const tickets = new Set(['sp:a', 'sp:a/1', 'sp:a/2', 'sp:b/1']);
const plan = (entries: Record<string, string>, xrefs: object[] = [], more: object = {}) => planTrackMap({ entries: Object.entries(entries), id: ID, epic: EPIC, tickets, xrefs: xrefs as never, ...more });

test('tasks and epics link by their ids', () => {
  const r = plan({ 'E:a': 'PRJ-1', 'T:a#1': 'PRJ-2', 'T:b#1': 'PRJ-3' });
  assert.deepEqual(r.add, [{ ticket: 'sp:a', key: 'PRJ-1' }, { ticket: 'sp:a/1', key: 'PRJ-2' }, { ticket: 'sp:b/1', key: 'PRJ-3' }]);
  assert.deepEqual([r.already, r.extra.length, r.missing.length, r.conflicts.length, r.ignored, r.badKey], [0, 0, 0, 0, 0, 0]);
});

test('a split task links its first part and reports the others, whatever the order in the file', () => {
  const r = plan({ 'T:a#1.p2': 'PRJ-12', 'T:a#1.p1': 'PRJ-11', 'T:a#1.p3': 'PRJ-13' });
  assert.deepEqual(r.add, [{ ticket: 'sp:a/1', key: 'PRJ-11' }]);
  assert.deepEqual(r.extra, [{ ticket: 'sp:a/1', key: 'PRJ-12' }, { ticket: 'sp:a/1', key: 'PRJ-13' }]);
});

test('a task without a part suffix comes before its parts', () => {
  const r = plan({ 'T:a#1.p1': 'PRJ-11', 'T:a#1': 'PRJ-10' });
  assert.deepEqual(r.add, [{ ticket: 'sp:a/1', key: 'PRJ-10' }]);
});

test('ids that match no plan ticket, no pattern, or no Jira key shape are counted, not linked', () => {
  const r = plan({ 'T:zzz#9': 'PRJ-5', 'X:other': 'PRJ-6', 'T:a#2': 'not a key', 'T:a#1': 'PRJ-7' });
  assert.deepEqual(r.add, [{ ticket: 'sp:a/1', key: 'PRJ-7' }]);
  assert.deepEqual(r.missing, [{ id: 'T:zzz#9', key: 'PRJ-5' }]);
  assert.equal(r.ignored, 1); assert.equal(r.badKey, 1);
});

test('what is already linked is not written again, and a different key is a conflict, never a replacement', () => {
  const x = [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'PRJ-2' }, { type: 'ticket', id: 'sp:a/2', sys: 'jira', xid: 'PRJ-9' }];
  const r = plan({ 'T:a#1': 'PRJ-2', 'T:a#2': 'PRJ-4', 'T:b#1': 'PRJ-9' }, x);
  assert.equal(r.already, 1);
  assert.deepEqual(r.add, []);
  assert.deepEqual(r.conflicts.map((c) => `${c.ticket} ${c.key}`).sort(), ['sp:a/2 PRJ-4', 'sp:b/1 PRJ-9']);
});

test('one key for two tasks is a conflict: the first task keeps it', () => {
  const r = plan({ 'T:a#1': 'PRJ-2', 'T:a#2': 'PRJ-2' });
  assert.deepEqual(r.add, [{ ticket: 'sp:a/1', key: 'PRJ-2' }]);
  assert.equal(r.conflicts.length, 1);
});

test('a slug without the plan file\'s leading date resolves when exactly one plan has it; task ids need not be numbers', () => {
  const t = new Set(['sp:2026-10-15-alpha', 'sp:2026-10-15-alpha/1', 'sp:2026-10-15-alpha/41b', 'sp:2026-10-16-beta/GEN-1', 'sp:2026-10-16-dup/1', 'sp:2026-10-17-dup/1']);
  const id = /^T:([a-z0-9-]+)#([A-Za-z0-9-]+)(?:\.p\d+)?$/;
  const r = planTrackMap({ entries: [['T:alpha#1', 'PRJ-1'], ['T:alpha#41b', 'PRJ-2'], ['T:beta#GEN-1', 'PRJ-3'], ['T:2026-10-15-alpha#1.p2', 'PRJ-4'], ['T:dup#1', 'PRJ-5']], id, tickets: t, xrefs: [] });
  assert.deepEqual(r.add.map((a) => `${a.ticket} ${a.key}`), ['sp:2026-10-15-alpha/1 PRJ-1', 'sp:2026-10-15-alpha/41b PRJ-2', 'sp:2026-10-16-beta/GEN-1 PRJ-3']);
  assert.deepEqual(r.extra, [{ ticket: 'sp:2026-10-15-alpha/1', key: 'PRJ-4' }]); // the full slug and the dateless one are the same plan
  assert.equal(r.conflicts.length, 1); assert.match(r.conflicts[0]?.why ?? '', /dup.*more than one plan/);
});

test('a long plan file name that plangraph shortened in the key still resolves by the plan file name', () => {
  const t = new Set(['sp:2026-10-31-presupuesto-formulacion-sim-533a8c3e', 'sp:2026-10-31-presupuesto-formulacion-sim-533a8c3e/7']);
  const names = new Map([['2026-10-31-presupuesto-formulacion-sim-533a8c3e', ['2026-10-31-presupuesto-formulacion-simulacion-y-compromisos']]]);
  const r = planTrackMap({ entries: [['E:presupuesto-formulacion-simulacion-y-compromisos', 'PRJ-1'], ['T:presupuesto-formulacion-simulacion-y-compromisos#7', 'PRJ-2']], id: /^T:([a-z0-9-]+)#(\d+)$/, epic: /^E:([a-z0-9-]+)$/, tickets: t, xrefs: [], names });
  assert.deepEqual(r.add.map((a) => `${a.ticket} ${a.key}`), ['sp:2026-10-31-presupuesto-formulacion-sim-533a8c3e PRJ-1', 'sp:2026-10-31-presupuesto-formulacion-sim-533a8c3e/7 PRJ-2']);
});

test('a rerun after the first key is linked reports the other parts as extra, never as conflicts', () => {
  const xrefs = [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'PRJ-11' }];
  const r = plan({ 'T:a#1.p1': 'PRJ-11', 'T:a#1.p2': 'PRJ-12' }, xrefs);
  assert.deepEqual(r.add, []);
  assert.equal(r.already, 1);
  assert.deepEqual(r.extra, [{ ticket: 'sp:a/1', key: 'PRJ-12' }]);
  assert.deepEqual(r.conflicts, []);
});

test('a different key for a linked task with no part suffix is still a conflict', () => {
  const xrefs = [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'PRJ-11' }];
  const r = plan({ 'T:a#1': 'PRJ-99' }, xrefs);
  assert.deepEqual(r.extra, []);
  assert.equal(r.conflicts.length, 1);
});

test('a part of a task whose held key is not in the map is a conflict, so a stale or manual link is never hidden', () => {
  const xrefs = [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'PRJ-50' }];
  const r = plan({ 'T:a#1.p1': 'PRJ-11', 'T:a#1.p2': 'PRJ-12' }, xrefs);
  assert.deepEqual(r.extra, []);
  assert.equal(r.conflicts.length, 2);
});
