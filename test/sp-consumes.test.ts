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

test('consumesRefs: a part with no reference outside its brackets is read inside them; an unclosed bracket hides nothing', () => {
  assert.deepEqual(refs('the parser (Task 1)'), ['task:1']);
  assert.deepEqual(refs('the parsers (Tasks 1, 2 and 3), the store (sp:acme-a/2; it ships first)'), ['task:1', 'task:2', 'task:3', 'plan:sp:acme-a/2']);
  assert.deepEqual(refs('the UTF-8 reader (Task 1)'), ['key:UTF-8', 'task:1'], 'the name of a standard is not a reference that turns the brackets into a reason');
  assert.deepEqual(refs('the parser (Task 1 (its table))'), ['task:1 (its table)']);
  for (const no of ['the parser (not Task 4)', 'independent of the parser (Task 4)', 'the parser (Task 4) is not needed', 'none (Task 1 ships first)', 'nothing (independent of Task 1)']) assert.deepEqual(refs(no), [], no);
  assert.deepEqual(refs('the parser (Task 1, not Task 2)'), ['task:1']);
  assert.deepEqual(refs('independent of Task 4 (Task 2 has it)'), [], 'the reference outside is negated: the brackets are still its reason');
  assert.deepEqual(refs('Task 1 (the parser, Task 2, Task 3 (its table)'), ['task:1', 'task:2', 'task:3 (its table)']);
  assert.deepEqual(refs('the `parser, (Task 1), Task 2'), ['task:1', 'task:2'], 'nor does an unclosed code span');
  assert.deepEqual(refs(`${'('.repeat(50000)}Task 1${')'.repeat(50000)}`), ['task:1'], 'deep brackets end');
});

test('consumesRefs: the whole list after Tasks is read; a dash range needs the plural', () => {
  assert.deepEqual(refs('Tasks 1 and 2'), ['task:1', 'task:2']);
  assert.deepEqual(refs('Tasks 1, 2 and 3 (all ship first), ABC-7'), ['task:1 (all ship first)', 'task:2 (all ship first)', 'task:3 (all ship first)', 'key:ABC-7']);
  assert.deepEqual(refs('Tasks 1 to 3 and 5'), ['task:1', 'task:2', 'task:3', 'task:5']);
  assert.deepEqual(refs('Tasks 1, 3-5, & 7'), ['task:1', 'task:3', 'task:4', 'task:5', 'task:7']);
  assert.deepEqual(refs('Tasks 1 (the parser), 2 (the writer) and the docs'), ['task:1 (the parser; the writer)', 'task:2 (the parser; the writer)']);
  assert.deepEqual(refs('Tasks GAD-1, GAD-9 and ABC-12'), ['task:GAD-1', 'task:GAD-9', 'key:ABC-12'], 'an id shaped like the first one is a task even when the plan has none; a tracker key is a key');
  assert.deepEqual(refs('Tasks 1 and 2, and the 3 helpers'), ['task:1', 'task:2']);
  assert.deepEqual(refs('Tasks 1 to 900'), ['task:1', 'task:900', 'unsure:1 to 900'], 'a range too long to write out names its ends and says so');
  assert.deepEqual(consumesRefs('Tasks 1-2 and 3', new Map([['1-2', 1], ['3', 1]])).map((r) => r.ref), ['1-2', '3'], 'an id of the plan is not a range');
  assert.deepEqual(refs('Task 2 - 3 helpers'), ['task:2', 'unsure:3'], 'a count or a task: said, not guessed');
  assert.deepEqual(refs('Task 2, 3 helpers'), ['task:2', 'unsure:3']);
  assert.deepEqual(refs('Task 2, 5% faster'), ['task:2']);
  assert.deepEqual(refs('Task 2, 40 rows'), ['task:2'], 'a number that is no task of the plan, before a word, is a count');
  assert.deepEqual(refs('Task 2 to 4'), ['task:2', 'task:3', 'task:4']);
});

test('consumesRefs: a negation drops the references it governs and no other', () => {
  for (const no of ['nothing from Task 5', 'nothing new from Tasks 4 and 5', 'not Task 4', 'not sp:acme-a/1', 'Task 4 is not needed', "Task 4 isn't required", 'Task 4 is no longer needed', 'Tasks 4 and 5 are not needed', 'Task 4 and Task 5 are not needed', 'independent of Tasks 4, 5 and 6', "doesn't need Task 4"]) assert.deepEqual(refs(no), [], no);
  assert.deepEqual(refs('Task 2 and is independent of Task 4'), ['task:2']);
  assert.deepEqual(refs('Task 2 and Task 4 is not needed'), ['task:2']);
  assert.deepEqual(refs('Task 2, not Task 4'), ['task:2']);
  assert.deepEqual(refs('Task 2 and not Task 4'), ['task:2']);
  assert.deepEqual(refs('independent of Task 4 but needs Task 2'), ['task:2']);
  assert.deepEqual(refs('independent of Task 4 and needs Task 2'), ['task:2']);
  assert.deepEqual(refs('nothing but Task 2'), ['task:2']);
  assert.deepEqual(refs('Does not need Task 4. Task 2 is required'), ['task:2']);
  assert.deepEqual(refs('Task 2 is not needed until the second step'), ['task:2']);
  assert.deepEqual(refs('Task 2 is not blocked by Task 4'), ['task:2']);
  assert.deepEqual(refs('Task 2 so the cache is not needed'), ['task:2'], 'only the words right before it');
  assert.deepEqual(refs('Task 2 for Task 3 (its table) and Task 4 are not needed'), ['task:2 (its table)']);
  assert.deepEqual(refs('Task 2, the table is not needed by Task 4'), ['task:2']);
  assert.deepEqual(refs('not GAD-1, not UTF-8 text of Task 2'), ['key:UTF-8', 'task:2']);
});

test('consumesRefs: every item of a list or a range is linked or reported, after Task as after Tasks', () => {
  const t = (...n: Array<number | string>): string[] => n.map((x) => `task:${x}`);
  for (const text of ['Tasks 1/2', 'Tasks 1 or 2', 'Task 1 and 2', 'Task 1/2', 'Task 1, 2', 'Tasks 1 as well as 2']) assert.deepEqual(refs(text), t(1, 2), text);
  for (const text of ['Tasks 1, 2, or 3', 'Task 1, 2 and 3', 'Tasks 1, 2/3', 'Tasks 1 and/or 2, then 3', 'Tasks 3 to 1']) assert.deepEqual(refs(text), t(1, 2, 3), text);
  for (const text of ['Task 2\u20134', 'Task 2 - 4', 'Task 2-4']) assert.deepEqual(refs(text), t(2, 3, 4), text);
  assert.deepEqual(refs('Task 3-9'), t(3, 9), 'an end that is no task of the plan is reported by the loader');
  assert.deepEqual(refs('Tasks GAD-1 to GAD-3'), t('GAD-1', 'GAD-2', 'GAD-3'));
  assert.deepEqual(refs('Task 1 (a), GAD-1 (b); 2'), [...t('1 (a)', 'GAD-1 (b)'), 'unsure:2'], 'a number alone in its part');
  assert.deepEqual(refs('Task 1 and 2 are not needed'), []);
  const r = load('acme-a', plan('Task 2 - 3 helpers, Task 4\u20139', 'none', 'none', 'none'));
  assert.deepEqual(links(r), ['sp:acme-a/1 > sp:acme-a/2 | Task 2', 'sp:acme-a/1 > sp:acme-a/4 | Task 4']);
  assert.deepEqual(r.report.warnings, ['task 1: Consumes may also name Task 3 (no edge: write `Task` before each task it needs)', 'task 1: Consumes names Task 9, which is not in this plan (no edge)']);
});

test('consumesRefs: a part that holds only references inherits the negation before its comma', () => {
  for (const no of ['independent of Task 1, Task 2', 'does not need Task 1, Task 2 or Task 3', 'does not need Task 1, Task 2, or sp:acme-a/3.', 'independent of Task 1, 2 and 3', 'independent of Tasks 1, 2 and 3']) assert.deepEqual(refs(no), [], no);
  assert.deepEqual(refs('independent of Task 1, Task 2 ships first'), ['task:2']);
  assert.deepEqual(refs('independent of Task 1; Task 2'), ['task:2']);
  assert.deepEqual(refs('independent of Task 1 but needs Task 3, Task 2'), ['task:3', 'task:2']);
  assert.deepEqual(refs('none, Task 2'), ['task:2'], 'nothing was negated before the comma');
  assert.deepEqual(refs('not Task 4, Task 2'), ['unsure:2'], 'after a bare `not` it may be either: said, not guessed');
  assert.deepEqual(refs('independent of Task 4, Task 2 (its table)'), ['unsure:2']);
});

test('consumesRefs: until, because and since start a new clause', () => {
  assert.deepEqual(refs('nothing until Task 2 lands'), ['task:2']);
  assert.deepEqual(refs('does not need a flag because it uses Task 1'), ['task:1']);
  assert.deepEqual(refs('independent of Task 4 since Task 1 has it'), ['task:1']);
});

test('the tracker key of a task of the same plan is that task: a loop through it is reported once and the plan is still read', () => {
  const ticketed = (text: string): string => text.replace('### Task 1: t1\n\n', '### Task 1: t1\n\n**Ticket:** ABC-12\n');
  const r = load('acme-a', ticketed(plan('Task 2', 'ABC-12 (its table), Task 1, sp:acme-a/1')));
  assert.deepEqual(links(r), ['sp:acme-a/1 > sp:acme-a/2 | Task 2']);
  assert.deepEqual(r.report.warnings, ['task 2: Consumes names Task 1, which already needs Task 2 (no edge: it would close a loop)']);
  assert.deepEqual(links(load('acme-a', ticketed(plan('none', 'ABC-12 (its table)')))), ['sp:acme-a/2 > sp:acme-a/1 | Task 1 (its table)']);
  const ext = load('acme-a', ticketed(plan('Task 2', 'none')).replace('### Task 2: t2\n\n', '### Task 2: t2\n\n**Extends:** ABC-12\n'));
  assert.deepEqual(ext.report.warnings, ['task 2: Extends names Task 1, which already needs Task 2 (no edge: it would close a loop)']);
});

test('a task of the plan itself written as sp:THIS-PLAN/ID is the same as Task ID', () => {
  const r = load('own', plan('sp:own/2 (its table), sp:own/1, sp:own/9', 'sp:own/1'));
  assert.deepEqual(links(r), ['sp:own/1 > sp:own/2 | Task 2 (its table)']);
  assert.deepEqual(r.report.warnings, ['task 1: Consumes names Task 9, which is not in this plan (no edge)', 'task 2: Consumes names Task 1, which already needs Task 2 (no edge: it would close a loop)']);
  const long = 'acme-9999-a-very-long-plan-file-name-that-passes-the-limit';
  assert.equal(load(long, plan(`sp:${long}/2`, 'none')).edges[0]?.note, 'Task 2');
});

test('a reference to a later task of the same plan is a link; one that would close a loop is reported and not made', () => {
  const r = load('fwd', plan('Task 3 (the wording it approves)', 'none', 'Task 1'));
  assert.deepEqual(links(r), ['sp:fwd/1 > sp:fwd/3 | Task 3 (the wording it approves)']);
  assert.deepEqual(r.report.warnings, ['task 3: Consumes names Task 1, which already needs Task 3 (no edge: it would close a loop)']);
});

const named = (...tasks: Array<[string, string]>): string => `# P Plan\n\n**Goal:** g\n\n${tasks.map(([consumes, produces], i) => task(i + 1, consumes).replace('Produces: nothing', `Produces: ${produces}`)).join('')}`;

test('explicit references are linked before backticked names, and a name that would close a loop is reported and not linked', () => {
  const r = load('loop', named(['Task 2', '`makeThing`'], ['`makeThing`', 'nothing']));
  assert.deepEqual(links(r), ['sp:loop/1 > sp:loop/2 | Task 2']);
  assert.deepEqual(r.report.warnings, ['task 2: makeThing is produced by Task 1, which already needs Task 2 (no edge: it would close a loop)']);
  const late = load('late', named(['Task 3', '`makeThing`'], ['`makeThing`', 'nothing'], ['Task 2', 'nothing']));
  assert.deepEqual(links(late), ['sp:late/1 > sp:late/3 | Task 3', 'sp:late/3 > sp:late/2 | Task 2'], 'the explicit reference of a later task wins over the name');
  assert.equal(late.report.warnings.filter((w) => w.includes('(no edge')).length, 1);
});

test('a reference that would close a loop with a stored link the plan did not write is reported and not linked', () => {
  const text = plan('Task 2', 'none'), a = load('acme-a', plan('none', 'none')), base = { tickets: a.tickets, refs: a.refs };
  const hand = [{ consumer: 'sp:acme-a/2', producer: 'sp:acme-a/1', kind: 'needs', note: 'by hand' }] as SpRecords['edges'];
  const r = load('acme-a', text, { ...base, edges: hand });
  assert.deepEqual(links(r), ['sp:acme-a/2 > sp:acme-a/1 | by hand']);
  assert.deepEqual(r.report.warnings, ['task 1: Consumes names Task 2, which already needs Task 1 (no edge: it would close a loop)']);
  const far = [{ consumer: 'sp:acme-a/2', producer: 'ABC-7', kind: 'needs' }, { consumer: 'ABC-7', producer: 'sp:acme-a/1', kind: 'needs' }] as SpRecords['edges'];
  const s = load('acme-a', text, { ...base, tickets: [...a.tickets, { key: 'ABC-7', summary: 'x', sp: 1 }] as SpRecords['tickets'], edges: far });
  assert.equal(s.edges.length, 2, 'through a ticket outside the plan too');
  assert.match(s.report.warnings.join(), /\(no edge: it would close a loop\)/);
  const name = load('acme-a', named(['none', '`makeThing`'], ['`makeThing`', 'nothing']), { ...base, edges: [{ consumer: 'sp:acme-a/1', producer: 'sp:acme-a/2', kind: 'needs' }] as SpRecords['edges'] });
  assert.equal(name.edges.length, 1); assert.match(name.report.warnings.join(), /makeThing is produced by Task 1, which already needs Task 2 \(no edge/);
});

test('a link of an earlier read of the plan is not kept, so turning a dependency around is no loop; a restated stored link is linked', () => {
  const a = load('acme-a', plan('none', 'Task 1'));
  const r = load('acme-a', plan('Task 2', 'none'), { tickets: a.tickets, refs: a.refs, edges: a.edges });
  assert.deepEqual(links(r), ['sp:acme-a/1 > sp:acme-a/2 | Task 2']);
  assert.deepEqual(r.report.warnings, []);
  const both = [{ consumer: 'sp:acme-a/1', producer: 'sp:acme-a/2', kind: 'needs' }, { consumer: 'sp:acme-a/2', producer: 'sp:acme-a/1', kind: 'needs' }] as SpRecords['edges'];
  const old = load('acme-a', plan('Task 2', 'none'), { tickets: a.tickets, refs: a.refs, edges: both });
  assert.deepEqual([old.edges.length, old.report.warnings.length], [2, 0], 'the loop was stored before: the plan adds no link to it');
});

test('a backticked name that would close a loop with a link to another plan is left out, and the plan is still read', () => {
  const a = load('acme-a', plan('none', 'none')), stored = { refs: a.refs, tickets: [...a.tickets, { key: 'ABC-7', summary: 'x', sp: 1 }] as SpRecords['tickets'], edges: [{ consumer: 'ABC-7', producer: 'sp:acme-a/2', kind: 'needs' }] as SpRecords['edges'] };
  const r = load('acme-a', named(['ABC-7', '`makeThing`'], ['`makeThing`', 'nothing']), stored);
  assert.deepEqual(links(r), ['ABC-7 > sp:acme-a/2 | ', 'sp:acme-a/1 > ABC-7 | Consumes']);
  assert.match(r.report.warnings.join(), /\(no edge: it would close a loop\)/);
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

test('ingest plan DIR through a symlinked folder runs the second pass too', async () => {
  const w = await makeWorld({ tickets: [] });
  const dir = path.join(w.root, 'docs', 'superpowers', 'plans'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a-first.md'), plan('sp:b-second/1, sp:b-second/7'));
  fs.writeFileSync(path.join(dir, 'b-second.md'), plan('none'));
  fs.symlinkSync(dir, path.join(w.root, 'plans'), 'dir');
  const r = await w.run(['ingest', 'plan', 'plans']);
  const out = r.out.join('\n');
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(out, /second pass: 1 plan with/);
  assert.equal(out.split('UNRESOLVED Consumes sp:b-second/7').length - 1, 1);
  assert.match(await w.text(['ticket', 'sp:a-first/1']), /needs \(1\): sp:b-second\/1/);
});
