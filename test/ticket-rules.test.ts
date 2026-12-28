// The team's ticket rules in `plangraph check`: the most points one ticket may have, the first word of a title, and the words a title may not hold, set in config `conformance` and checked for
// every scheduled ticket that is still open. A task with an owner and no sprint (or a sprint and no owner) in its plan document is listed too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { ticketRules } from '../lib/conformance.ts';

const T = (key: string, title: string, sp: number | null = 3) => ({ key, title, sp });
const lines = (cfg: unknown, ...t: Array<ReturnType<typeof T>>): string[] => ticketRules(t, cfg).flatMap((r) => r.violations.map((v) => `${r.rule}: ${v}`));

test('ticketRules: the point limit, the first word, the forbidden words and patterns; no section, no rule', () => {
  assert.deepEqual(lines(undefined, T('A-1', 'anything', 40)), []);
  assert.deepEqual(lines({ load: {} }, T('A-1', 'anything', 40)), [], 'the other rules stay with check --conformance');
  assert.deepEqual(lines({ max_points: {} }, T('A-1', 'Add x', 8), T('A-2', 'Add y', 13), T('A-3', 'Add z', null)), ['max_points: A-2: 13 points']);
  assert.deepEqual(lines({ max_points: { max: 5 } }, T('A-1', 'Add x', 8)), ['max_points: A-1: 8 points']);
  const titles = { titles: { verbs: ['add', 'fix'], forbid_words: ['Ana', 'v2'], forbid: ['\\d+\\.\\d+\\.\\d+'] } };
  assert.deepEqual(lines(titles, T('A-1', 'Add the export'), T('A-2', 'Export the rows'), T('A-3', 'Fix what Ana found'), T('A-4', 'Add the banana split'), T('A-5', 'Fix the V2 reader'), T('A-6', 'Add 4.6.2 notes')), [
    'titles: A-2 "Export the rows" starts with "export", not a listed verb', 'titles: A-3 "Fix what Ana found" holds the word "Ana", which may not appear in a title',
    'titles: A-5 "Fix the V2 reader" holds the word "v2", which may not appear in a title', 'titles: A-6 "Add 4.6.2 notes" holds a forbidden pattern'], 'banana does not hold the word Ana');
});

const task = (n: number, title: string, points: number, slot: string): string => `### Task ${n}: ${title}\n\n${slot}Points: ${points}\n\n**Interfaces:**\n- Consumes: none\n- Produces: nothing\n\n- [ ] **Step 1: x**\n\n`;
const SLOT = '**Assignee:** Ana\n**Sprint:** 1\n';

test('check lists every scheduled open ticket that breaks a rule and exits 1; a ticket with no slot or a finished one is not judged', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/4', sp: 21, owner: 'Ana', sprint: 1, tracker: { xid: 'ABC-4', status: 'Done' } }] });
  const file = path.join(w.root, 'docs', 'superpowers', 'plans', 'w.md'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# P Plan\n\n**Goal:** g\n\n${task(1, 'Add the export', 13, SLOT)}${task(2, 'The export of rows', 3, SLOT)}${task(3, 'Unscheduled work', 21, '')}${task(4, 'Old work', 21, SLOT)}`);
  assert.equal((await w.run(['ingest', 'plan', 'docs/superpowers/plans/w.md'])).code, 0);
  assert.equal((await w.run(['check'])).code, 0, 'no conformance section: no rule');
  const f = path.join(w.dir, 'config.json'), cfg = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(f, JSON.stringify({ ...cfg, conformance: { max_points: { max: 8 }, titles: { verbs: ['add', 'fix'] } } }));
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  assert.deepEqual([...c.out, ...c.err].join('\n').split('\n').filter((l) => l.includes('TICKET_RULE')), ['error: TICKET_RULE max_points: sp:w/1: 13 points', 'error: TICKET_RULE titles: sp:w/2 "The export of rows" starts with "the", not a listed verb']);
});

test('a plan task with an owner and no sprint, or a sprint and no owner, is listed by check', async () => {
  const w = await makeWorld({ tickets: [] });
  const file = path.join(w.root, 'docs', 'superpowers', 'plans', 'w.md'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# P Plan\n\n**Goal:** g\n\n${task(1, 'Add one', 1, SLOT)}${task(2, 'Add two', 1, '**Assignee:** Ana\n')}${task(3, 'Add three', 1, '**Sprint:** 2\n')}`);
  assert.equal((await w.run(['ingest', 'plan', 'docs/superpowers/plans/w.md'])).code, 0);
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  const out = [...c.out, ...c.err].join('\n').split('\n').filter((l) => l.includes('PLAN_SLOT_MISMATCH')).join('\n');
  assert.match(out, /PLAN_SLOT_MISMATCH sp:w\/2: the plan document says Ana, no sprint, the schedule does not hold the task/);
  assert.match(out, /PLAN_SLOT_MISMATCH sp:w\/3: the plan document says no owner, sprint 2, the schedule does not hold the task/);
  assert.doesNotMatch(out, /sp:w\/1/);
});
