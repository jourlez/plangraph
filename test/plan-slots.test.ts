// The plan documents follow the schedule: a command that changes the schedule rewrites the Assignee and Sprint lines of the tasks it moved, a task that leaves the schedule loses both lines
// and keeps its reason, `check` reports a document that disagrees with the schedule, and a move never makes a task stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import type { World } from './helpers/world.ts';
import { setSlots, slotsOf, withoutSlotLines } from '../lib/plan-slots.ts';
import { DEFAULT_HEADING, fingerprintTicket, planSection, normalizePlanText } from '../lib/stale.ts';

const NAME = 'docs/superpowers/plans/w.md';
const task = (n: number, lines: string): string => `### Task ${n}: t${n}\n\n${lines}Points: 1\n\n**Interfaces:**\n- Consumes: none\n- Produces: nothing\n\n- [ ] **Step 1: x**\n\n`;
const plan = (...tasks: string[]): string => `# P Plan\n\n**Goal:** g\n\n${tasks.join('')}`;
const slot = (owner: string, sprint: number): string => `**Assignee:** ${owner}\n**Sprint:** ${sprint}\n`;
const put = (w: World, text: string): string => { const f = path.join(w.root, NAME); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };

test('setSlots: replaces both lines, adds the missing one beside the other, adds both under the heading, removes both, and keeps every other byte', () => {
  const text = plan(task(1, slot('Ana', 1)), task(2, '**Assignee:** Ana\n**Ticket:** ABC-2\n'), task(3, '**Ticket:** ABC-3\n'), task(4, ''), task(5, `${slot('Ben', 2)}**Removed:** cut\n`), task(6, slot('Ana', 3)));
  const r = setSlots(text, NAME, new Map([['1', { owner: 'Ben', sprint: 4 }], ['2', { owner: 'Ana', sprint: 2 }], ['3', { owner: 'Cy', sprint: 5 }], ['4', { owner: 'Cy', sprint: 6 }], ['5', null]]));
  assert.equal(r.changed, 5);
  assert.equal(r.text, plan(task(1, slot('Ben', 4)), task(2, '**Assignee:** Ana\n**Sprint:** 2\n**Ticket:** ABC-2\n'), task(3, `${slot('Cy', 5)}**Ticket:** ABC-3\n`), task(4, `${slot('Cy', 6)}\n`), task(5, '**Removed:** cut\n'), task(6, slot('Ana', 3))));
  assert.deepEqual([...slotsOf(r.text, NAME)].map(([id, s]) => `${id}:${s.owner}:${s.sprint}`), ['1:Ben:4', '2:Ana:2', '3:Cy:5', '4:Cy:6', '5:null:null', '6:Ana:3']);
  assert.deepEqual(setSlots(r.text, NAME, new Map([['1', { owner: 'Ben', sprint: 4 }], ['5', null]])), { text: r.text, changed: 0 }, 'the same slots change nothing');
  assert.equal(setSlots(text.replace(/\n/g, '\r\n'), NAME, new Map([['1', { owner: 'Ben', sprint: 4 }]])).text, plan(task(1, slot('Ben', 4)), ...[2, 3, 4, 5, 6].map((n) => text.split('### Task ').find((p) => p.startsWith(`${n}:`)) as string).map((p) => `### Task ${p}`)).replace(/\n/g, '\r\n'), 'the line endings of the document are kept');
  assert.throws(() => setSlots(text, NAME, new Map([['9', null]])), /task 9 is not in/);
  const fenced = plan(task(1, `${slot('Ana', 1)}\`\`\`md\n**Sprint:** 9\n\`\`\`\n`));
  assert.match(setSlots(fenced, NAME, new Map([['1', null]])).text, /```md\n\*\*Sprint:\*\* 9\n```/, 'a line inside a code fence is not a slot line');
});

test('the section fingerprint leaves the two lines out, and a stamp taken over the whole section stays valid while the section is the same', () => {
  const a = plan(task(1, slot('Ana', 1))), b = plan(task(1, slot('Ben', 4)));
  const deps = (text: string) => ({ readPlanText: () => text, listFiles: () => ({}) }) as never;
  const fresh = (text: string, stored?: string) => (fingerprintTicket({ key: 'sp:w/1', plans: [{ plan: NAME, task: '1', ...(stored !== undefined ? { fp: stored } : {}) }], files: {} } as never, deps(text)).plans[0] as { fp: string }).fp;
  assert.equal(fresh(a), fresh(b), 'a move does not change the fingerprint');
  assert.notEqual(fresh(a), fresh(a.replace('Points: 1', 'Points: 3')), 'any other line does');
  assert.equal(withoutSlotLines('### Task 1: t\n**Assignee:** Ana\nbody'), '### Task 1: t\nbody');
  // a stamp as it was taken before this rule: the same digest over the whole section, lines included
  const old = process.getBuiltinModule('node:crypto').createHash('sha256').update(`${DEFAULT_HEADING}\0${normalizePlanText(planSection(normalizePlanText(a), '1') as string)}`).digest('hex').slice(0, fresh(a).length);
  assert.notEqual(old, fresh(a));
  assert.equal(fresh(a, old), old, 'an old stamp is kept as it is while the text is the same');
  assert.equal(fresh(b, old), fresh(b), 'and the new rule takes over once the text moved');
});

test('a move rewrites the document, a dropped task loses both lines and keeps its reason, and check reports a document edited by hand', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, plan(task(1, slot('Ana', 1)), task(2, slot('Ana', 2)), task(3, slot('Ana', 3))));
  assert.equal((await w.run(['ingest', 'plan', NAME])).code, 0);
  assert.equal((await w.run(['check'])).code, 0);
  const move = await w.run(['record', 'repair', 'sp:w/2', '--sprint', '3', '--reason', 'waits for the review']);
  assert.equal(move.code, 0, [...move.out, ...move.err].join('\n'));
  assert.match(move.out.join('\n'), /plan documents: owner and sprint lines of 1 task updated in 1 file/);
  assert.equal(fs.readFileSync(f, 'utf8'), plan(task(1, slot('Ana', 1)), task(2, slot('Ana', 3)), task(3, slot('Ana', 3))));
  assert.equal((await w.run(['ingest', 'plan', NAME])).code, 0, 'the document can be read again: it states what the schedule holds');
  assert.equal((await w.run(['check'])).code, 0);
  const drop = await w.run(['record', 'drop', 'sp:w/3', '--reason', 'client cut']);
  assert.equal(drop.code, 0, [...drop.out, ...drop.err].join('\n'));
  assert.equal(fs.readFileSync(f, 'utf8'), plan(task(1, slot('Ana', 1)), task(2, slot('Ana', 3)), task(3, '')), 'no owner and no sprint for a task that left the schedule');
  put(w, fs.readFileSync(f, 'utf8').replace('**Sprint:** 1', '**Sprint:** 2'));
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  assert.match([...c.out, ...c.err].join('\n'), /error: PLAN_SLOT_MISMATCH sp:w\/1: the plan document says Ana, sprint 2, the schedule says Ana, sprint 1/);
});
