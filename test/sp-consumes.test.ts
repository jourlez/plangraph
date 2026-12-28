// The references of a task's Consumes text: a task of the same plan (earlier or later), a task of another plan and a tracker key each become a link; the text in brackets after a reference is its
// reason; a reference that resolves to nothing is reported when the plan is read and is never dropped silently; words that say there is no dependency make no link.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parsePlan, ingestPlan } from '../lib/integrations/superpowers.ts';
import type { SpRecords } from '../lib/integrations/superpowers.ts';
import { consumesRefs } from '../lib/integrations/superpowers/consumes.ts';
import { makeWorld } from './helpers/world.ts';

const IDS = new Map([['1', 1], ['2', 1], ['3', 1], ['4', 1], ['GAD-1', 1]]);
const refs = (text: string): string[] => consumesRefs(text, IDS).map((r) => `${r.kind}:${r.ref}${r.why ? ` (${r.why})` : ''}`);
const task = (n: number, consumes: string): string => `### Task ${n}: t${n}\n\nPoints: 1\n\n**Interfaces:**\n- Consumes: ${consumes}\n- Produces: nothing\n\n- [ ] **Step 1: x**\n\n`;
const plan = (...consumes: string[]): string => `# P Plan\n\n**Goal:** g\n\n${consumes.map((c, i) => task(i + 1, c)).join('')}`;
const load = (name: string, text: string, existing: Partial<SpRecords> = {}) => ingestPlan({ plan: parsePlan(text, `docs/superpowers/plans/${name}.md`), ledger: null, existing });
const links = (r: { edges: ReadonlyArray<{ consumer: string; producer: string; note?: string | null }> }): string[] => r.edges.map((e) => `${e.consumer} > ${e.producer} | ${e.note ?? ''}`).sort();

test('consumesRefs: the three forms, the reason in brackets, and nothing read from inside brackets', () => {
  assert.deepEqual(refs('Task 4, Task 2, sp:other-plan/2 (the old writers stay until the old portal is off), Task 3'), ['task:4', 'task:2', 'plan:sp:other-plan/2 (the old writers stay until the old portal is off)', 'task:3']);
  assert.deepEqual(refs('ABC-900 (another plan, Task 13), whose branch this one is stacked on'), ['key:ABC-900 (another plan, Task 13)'], 'Task 13 inside the brackets is not a reference');
  assert.deepEqual(refs('Task 1 (TMP-28); also TMP-A07 (not scheduled)'), ['task:1 (TMP-28)', 'key:TMP-A07 (not scheduled)']);
  assert.deepEqual(refs('GAD-1 (the parser), and 2 helpers'), ['task:GAD-1 (the parser)'], 'a bare id of the plan is a task, never a key');
  assert.deepEqual(refs('Tasks 2 to 4'), ['task:2', 'task:3', 'task:4']);
  assert.deepEqual(refs('Task 2 and Task 3 (both ship first)'), ['task:2 (both ship first)', 'task:3 (both ship first)']);
  assert.deepEqual(refs('none'), []);
  assert.deepEqual(refs('`fn(a, b)` from Task 2'), ['task:2'], 'a comma inside a code span does not cut the part');
  assert.deepEqual(refs('the UTF-8 reader of docs/sp:x/1.md and a/ABC-12/b'), ['key:UTF-8'], 'a path is not a reference; the loader decides whether UTF is a tracker project');
});

test('consumesRefs: words that say there is no dependency name nothing, in that part only', () => {
  assert.deepEqual(refs('independent of Task 4'), []);
  assert.deepEqual(refs('Task 2, independent of Task 4, does not need sp:other-plan/1'), ['task:2']);
  for (const no of ['not blocked by Task 4', 'do not wait for Task 4', 'no dependency on ABC-12', 'unrelated to Task 4']) assert.deepEqual(refs(no), [], no);
});

test('a reference to a later task of the same plan is a link; one that would close a loop is reported and not made', () => {
  const r = load('fwd', plan('Task 3 (the wording it approves)', 'none', 'Task 1'));
  assert.deepEqual(links(r), ['sp:fwd/1 > sp:fwd/3 | Task 3 (the wording it approves)']);
  assert.deepEqual(r.report.warnings, ['task 3: Consumes names Task 1, which already needs Task 3 (no edge: it would close a loop)']);
});

test('a task of another plan and a tracker key written in Consumes become links, with the reason as the note', () => {
  const a = load('acme-a', plan('none', 'none'));
  const stored = { tickets: [...a.tickets, { key: 'ABC-7', summary: 'tracked', sp: 1 }] as SpRecords['tickets'], edges: a.edges, refs: a.refs, xrefs: [{ type: 'ticket', id: 'sp:acme-a/2', sys: 'jira', xid: 'ABC-12' }] as SpRecords['xrefs'] };
  const b = load('acme-b', plan('sp:acme-a/1 (its table), ABC-12, also ABC-7 (merged first)'), stored);
  assert.deepEqual(links(b).filter((l) => l.startsWith('sp:acme-b')), ['sp:acme-b/1 > ABC-7 | merged first', 'sp:acme-b/1 > sp:acme-a/1 | its table', 'sp:acme-b/1 > sp:acme-a/2 | Consumes']);
  assert.deepEqual(b.report.warnings, []);
});

test('a reference that resolves to nothing is reported with its task; a key of no known project is plain text', () => {
  const a = load('acme-a', plan('none'));
  const stored = { tickets: a.tickets, edges: a.edges, refs: a.refs, xrefs: [{ type: 'ticket', id: 'sp:acme-a/1', sys: 'jira', xid: 'ABC-12' }] as SpRecords['xrefs'] };
  const b = load('acme-b', plan('sp:nowhere/9, ABC-999, ABC-A07, the UTF-8 reader, Task 9'), stored);
  assert.deepEqual(links(b), []);
  assert.deepEqual(b.report.warnings, ['task 1: Consumes names Task 9, which is not in this plan (no edge)', 'task 1: UNRESOLVED Consumes sp:nowhere/9 (no such task or ticket; no edge)', 'task 1: UNRESOLVED Consumes ABC-999 (no such task or ticket; no edge)', 'task 1: UNRESOLVED Consumes ABC-A07 (no such task or ticket; no edge)']);
});

test('a plan named by its full file name resolves to the shortened key, in Consumes and in Extends', () => {
  const long = 'acme-9999-a-very-long-plan-file-name-that-passes-the-limit';
  const a = load(long, plan('none'));
  const key = String(a.tickets[1]?.key);
  assert.match(key, /^sp:acme-9999-a-very-long-plan-file-name-[a-z-]{1,4}-[0-9a-f]{8}\/1$/, 'the stored key is shortened');
  const stored = { tickets: a.tickets, edges: a.edges, refs: a.refs };
  assert.deepEqual(links(load('acme-b', plan(`sp:${long}/1`), stored)), [`sp:acme-b/1 > ${key} | Consumes`]);
  assert.deepEqual(links(load('acme-c', plan(`${key} (short form)`), stored)), [`sp:acme-c/1 > ${key} | short form`]);
  const ext = load('acme-d', `# D Plan\n\n**Goal:** g\n\n### Task 1: One\n\n**Extends:** sp:${long}/1\nPoints: 1\n\n- [ ] **Step 1: x**\n`, stored);
  assert.deepEqual(links(ext), [`sp:acme-d/1 > ${key} | Extends`]);
});

test('ingest plan DIR: a plan that names a task of a plan read after it gets its link in the same command, and unresolved references are always printed', async () => {
  const w = await makeWorld({ tickets: [] });
  const dir = path.join(w.root, 'docs', 'superpowers', 'plans'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a-first.md'), plan('sp:b-second/1 (reads its export), sp:b-second/7'));
  fs.writeFileSync(path.join(dir, 'b-second.md'), plan('none'));
  const r = await w.run(['ingest', 'plan', 'docs/superpowers/plans']);
  const out = r.out.join('\n');
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(out, /second pass: 1 plan with a reference that the first pass could not resolve/);
  assert.equal(out.split('UNRESOLVED Consumes sp:b-second/7').length - 1, 1, 'printed once, by the second pass, without -v');
  assert.doesNotMatch(out, /UNRESOLVED Consumes sp:b-second\/1\b/);
  assert.match(await w.text(['ticket', 'sp:a-first/1']), /needs \(1\): sp:b-second\/1/);
});
