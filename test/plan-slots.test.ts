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

test('setSlots: replaces both lines, adds the missing one beside the other, adds both under the heading (no blank line of its own), removes both, and keeps every other byte', () => {
  const text = plan(task(1, slot('Ana', 1)), task(2, '**Assignee:** Ana\n**Ticket:** ABC-2\n'), task(3, '**Ticket:** ABC-3\n'), task(4, ''), task(5, `${slot('Ben', 2)}**Removed:** cut\n`), task(6, slot('Ana', 3)));
  const r = setSlots(text, NAME, new Map([['1', { owner: 'Ben', sprint: 4 }], ['2', { owner: 'Ana', sprint: 2 }], ['3', { owner: 'Cy', sprint: 5 }], ['4', { owner: 'Cy', sprint: 6 }], ['5', null]]));
  assert.equal(r.changed, 5);
  assert.equal(r.text, plan(task(1, slot('Ben', 4)), task(2, '**Assignee:** Ana\n**Sprint:** 2\n**Ticket:** ABC-2\n'), task(3, `${slot('Cy', 5)}**Ticket:** ABC-3\n`), task(4, '').replace('t4\n', `t4\n${slot('Cy', 6)}`), task(5, '**Removed:** cut\n'), task(6, slot('Ana', 3))));
  assert.deepEqual([...slotsOf(r.text, NAME)].map(([id, s]) => `${id}:${s.owner}:${s.sprint}`), ['1:Ben:4', '2:Ana:2', '3:Cy:5', '4:Cy:6', '5:null:null', '6:Ana:3']);
  assert.deepEqual(setSlots(r.text, NAME, new Map([['1', { owner: 'Ben', sprint: 4 }], ['5', null]])), { text: r.text, changed: 0, refused: [] }, 'the same slots change nothing');
  assert.equal(setSlots(text.replace(/\n/g, '\r\n'), NAME, new Map([['1', { owner: 'Ben', sprint: 4 }]])).text, plan(task(1, slot('Ben', 4)), ...[2, 3, 4, 5, 6].map((n) => text.split('### Task ').find((p) => p.startsWith(`${n}:`)) as string).map((p) => `### Task ${p}`)).replace(/\n/g, '\r\n'), 'the line endings of the document are kept');
  assert.throws(() => setSlots(text, NAME, new Map([['9', null]])), /task 9 is not in/);
  const fenced = plan(task(1, `${slot('Ana', 1)}\`\`\`md\n**Sprint:** 9\n\`\`\`\n`));
  assert.match(setSlots(fenced, NAME, new Map([['1', null]])).text, /```md\n\*\*Sprint:\*\* 9\n```/, 'a line inside a code fence is not a slot line');
});

const set = (text: string, id: string, s: { owner: string; sprint: number } | null): ReturnType<typeof setSlots> => setSlots(text, NAME, new Map([[id, s]]));
const BEN = { owner: 'Ben', sprint: 4 };

test('setSlots: every line keeps its own ending, an inserted line takes the one beside it, and the byte order mark and the missing final newline stay', () => {
  const mixed = '\uFEFF# P Plan\r\n\n### Task 1: a\r\n\n**Assignee:** Ana\n**Sprint:** 1\r\n\r\ntext\n### Task 2: b\n\r\n**Ticket:** ABC-2\r\nlast';
  assert.equal(set(mixed, '1', BEN).text, mixed.replace('Ana', 'Ben').replace('**Sprint:** 1', '**Sprint:** 4'));
  assert.equal(set(mixed, '2', BEN).text, mixed.replace('**Ticket:**', '**Assignee:** Ben\r\n**Sprint:** 4\r\n**Ticket:**'));
  assert.equal(set(mixed, '1', null).text, mixed.replace('**Assignee:** Ana\n**Sprint:** 1\r\n', ''));
  const tail = '# P Plan\n\n### Task 1: a\n\n**Assignee:** Ana\n**Sprint:** 1'; // the last line of the file, with no newline
  assert.equal(set(tail, '1', BEN).text, tail.replace('Ana', 'Ben').replace(/1$/, '4'));
  assert.equal(set(tail, '1', null).text, '# P Plan\n\n### Task 1: a\n', 'still no line after the last one');
});

test('setSlots: a task that is only a heading gets its lines right under it, before the blank lines and with the final newline kept', () => {
  const two = '# P Plan\n\n### Task 1: a\n\n### Task 2: b\n', lines = '**Assignee:** Ben\n**Sprint:** 4\n';
  assert.equal(set(two, '1', BEN).text, `# P Plan\n\n### Task 1: a\n${lines}\n### Task 2: b\n`);
  assert.equal(set(two, '2', BEN).text, `${two}${lines}`);
  assert.equal(set(two.trimEnd(), '2', BEN).text, `${two}${lines}`.trimEnd());
  assert.equal(set(two.trimEnd().replace(/\n/g, '\r\n'), '2', BEN).text, `${two}${lines}`.trimEnd().replace(/\n/g, '\r\n'));
  assert.equal(set('### Task 1: a', '1', BEN).text, `### Task 1: a\n${lines}`.trimEnd(), 'a file of one line');
  for (const t of [two, two.trimEnd()]) for (const id of ['1', '2']) assert.equal(set(set(t, id, BEN).text, id, null).text, t, 'placed and taken out again: the same bytes');
});

test('setSlots: only the lines the plan reader takes as the slot of the task are touched', () => {
  const at = (body: string, tail = ''): string => plan(task(1, `${slot('Ana', 1)}${body}`), task(2, '')) + tail;
  for (const t of [at('<!--\n**Assignee:** Zed\n**Sprint:** 9\n-->\n'), at('```x```\n'), at('```md\n**Sprint:** 9\n```\n'), at('**Sprint:** when the review is over\n'), at('', '## Notes\n\n**Assignee:** Zed\n**Sprint:** 9\n')]) {
    assert.equal(set(t, '1', BEN).text, t.replace(slot('Ana', 1), slot('Ben', 4)), t);
    assert.equal(set(t, '1', null).text, t.replace(slot('Ana', 1), ''), t);
    assert.equal(set(t, '2', null).text, t, t);
  }
  const after = plan(task(1, `\`\`\`x\`\`\`\n${slot('Ana', 1)}`)); // an inline fence opens nothing: the lines after it are the slot
  assert.equal(set(after, '1', BEN).text, after.replace(slot('Ana', 1), slot('Ben', 4)));
  const shaped = plan(task(1, '- **Assignee:** `Ana`  \n'));
  assert.equal(set(shaped, '1', BEN).text, shaped.replace('- **Assignee:** `Ana`  \n', '- **Assignee:** Ben  \n- **Sprint:** 4\n'), 'the bullet and the hard line break stay');
  assert.equal(set(plan(task(1, '**Assignee:**\n**Sprint:**\n')), '1', BEN).text, plan(task(1, slot('Ben', 4))), 'empty lines are filled in');
  const header = plan(task(1, '**Assignee:** Ana\n')).replace('**Goal:** g', '**Sprint:** 4');
  assert.equal(set(header, '1', BEN).text, header.replace('Ana', 'Ben'), 'the sprint of the plan header is not repeated');
  assert.throws(() => set('# P Plan\n\n### Task 1: a <!-- from here\nto here -->\n', '1', BEN), /cannot be rewritten safely/, 'lines that would land inside a comment');
});

test('setSlots: a repeated or nested line, a line with a comment, and a value the plan reader would refuse are left alone and named', () => {
  const refused = (text: string, s: { owner: string; sprint: number } | null, why: RegExp): void => { const r = set(text, '1', s); assert.equal(r.text, text); assert.equal(r.changed, 0); assert.deepEqual(r.refused.map((x) => x.id), ['1']); assert.match((r.refused[0] as { why: string }).why, why); };
  const nested = plan(task(1, `#### Task 1a: part\n\n${slot('Ana', 1)}`)), both = plan(task(1, `${slot('Ana', 1)}#### Task 1a: part\n\n**Sprint:** 2\n`));
  for (const s of [BEN, null]) { refused(plan(task(1, `${slot('Ana', 1)}**Sprint:** 2\n`)), s, /repeated/); refused(nested, s, /nested/); refused(both, s, /repeated/); refused(plan(task(1, '**Assignee:** Ana <!-- asked -->\n**Sprint:** 1\n')), s, /comment/); }
  const text = plan(task(1, slot('Ana', 1)));
  for (const owner of ['Ana\n## Injected', 'Ana\n', ' Ana', '**Ana**', '[x](http://e)', '<!-- x', '', 'x'.repeat(81)]) refused(text, { owner, sprint: 1 }, /owner/);
  for (const sprint of [-1, 1.5, 10000, Number.NaN]) refused(text, { owner: 'Ana', sprint }, /sprint/);
  assert.equal(set(text, '1', { owner: 'Zoë O.', sprint: 0 }).refused.length, 0);
});

test('the section fingerprint leaves the two lines out, and a stamp taken over the whole section stays valid while the section is the same', () => {
  const a = plan(task(1, slot('Ana', 1))), b = plan(task(1, slot('Ben', 4)));
  const deps = (text: string) => ({ readPlanText: () => text, listFiles: () => ({}) }) as never;
  const fresh = (text: string, stored?: string) => (fingerprintTicket({ key: 'sp:w/1', plans: [{ plan: NAME, task: '1', ...(stored !== undefined ? { fp: stored } : {}) }], files: {} } as never, deps(text)).plans[0] as { fp: string }).fp;
  assert.equal(fresh(a), fresh(b), 'a move does not change the fingerprint');
  assert.notEqual(fresh(a), fresh(a.replace('Points: 1', 'Points: 3')), 'any other line does');
  assert.equal(withoutSlotLines('### Task 1: t\n**Assignee:** Ana\nbody'), '### Task 1: t\nbody');
  const whole = (text: string): string => process.getBuiltinModule('node:crypto').createHash('sha256').update(`${DEFAULT_HEADING}\0${normalizePlanText(planSection(normalizePlanText(text), '1') as string)}`).digest('hex').slice(0, fresh(a).length);
  for (const bare of [plan(task(1, '')), plan(task(1, '**Ticket:** ABC-1\n')), '# P Plan\n\n### Task 1: a\n\n### Task 2: b\n', '# P Plan\n\n### Task 1: a']) {
    const placed = setSlots(bare, NAME, new Map([['1', { owner: 'Ana', sprint: 1 }]])).text;
    assert.equal(fresh(placed, whole(bare)), whole(bare), 'a first placement keeps a stamp taken before it, also one of an older plangraph');
    assert.equal(fresh(setSlots(placed, NAME, new Map([['1', null]])).text), fresh(bare), 'and taking it out again');
  }
  const outside = (n: string): string => `${plan(task(1, slot('Ana', 1)))}## Notes\n\n**Sprint:** ${n}\n<!--\n**Assignee:** ${n}\n-->\n`;
  assert.notEqual(fresh(outside('1')), fresh(outside('2')), 'a line that is not the slot of the task is a part of the section');
  const cut = (owner: string): string => plan(task(1, `${slot(owner, 1)}\`\`\`md\n### Task 9: inside a fence\n\`\`\`\n`)), broken = (owner: string): string => `${plan(task(1, slot(owner, 1)), task(2, ''))}\`\`\`md\n`;
  assert.equal(fresh(cut('Ana')), fresh(cut('Ben')), 'a section that ends inside a code fence');
  assert.equal(fresh(broken('Ana')), fresh(broken('Ben')), 'a document that no longer parses elsewhere');
  // a stamp as it was taken before this rule: the same digest over the whole section, lines included
  const old = whole(a);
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

test('a move of a task whose slot lines are repeated leaves the document as it is and names the task', async () => {
  const w = await makeWorld({ tickets: [] });
  const text = plan(task(1, `${slot('Ana', 1)}**Sprint:** 2\n`), task(2, slot('Ana', 3))), f = put(w, text);
  assert.equal((await w.run(['ingest', 'plan', NAME])).code, 0);
  const move = await w.run(['record', 'repair', 'sp:w/1', '--sprint', '3', '--reason', 'waits']);
  assert.equal(move.code, 0, [...move.out, ...move.err].join('\n'));
  assert.match(move.out.join('\n'), /^plan documents: nothing updated; 1 task to edit by hand: sp:w\/1 \(its Assignee or Sprint line is repeated\)$/m);
  assert.equal(fs.readFileSync(f, 'utf8'), text);
  assert.match(await w.text(['check']), /PLAN_SLOT_MISMATCH sp:w\/1/);
});
