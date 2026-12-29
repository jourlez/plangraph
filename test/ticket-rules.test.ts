// The team's ticket rules in `plangraph check`: the most points one ticket may have, the first word of a title, and the words a title may not hold, set in config `conformance` and checked for
// every scheduled ticket that is still open. A task with an owner and no sprint (or a sprint and no owner) in its plan document is listed too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { conformance, ticketRules } from '../lib/conformance.ts';
import { openStore } from '../lib/planstore.ts';
import type { World } from './helpers/world.ts';

const T = (key: string, title: string, sp: number | null = 3) => ({ key, title, sp });
const lines = (cfg: unknown, ...t: Array<ReturnType<typeof T>>): string[] => ticketRules(t, cfg).results.flatMap((r) => r.violations.map((v) => `${r.rule}: ${v}`));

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

test('ticketRules: a leading ticket key is skipped for the verb, and verbs_except leaves the listed tickets out of the verb rule only', () => {
  const cfg = { titles: { verbs: ['add'], forbid_words: ['Ana'], verbs_except: ['A-3', 'A-4'] } };
  assert.deepEqual(lines(cfg, T('A-1', 'SE-355 Add the export'), T('A-2', 'TMP-A10: Export the rows'), T('A-3', 'Export the columns'), T('A-4', 'Show what Ana found'), T('A-5', 'AES keys are rotated')), [
    'titles: A-2 "TMP-A10: Export the rows" starts with "export", not a listed verb', 'titles: A-4 "Show what Ana found" holds the word "Ana", which may not appear in a title',
    'titles: A-5 "AES keys are rotated" starts with "aes", not a listed verb']);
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

const NAME = 'docs/superpowers/plans/w.md';
const put = (w: World, ...tasks: string[]): void => { const f = path.join(w.root, NAME); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `# P Plan\n\n**Goal:** g\n\n${tasks.join('')}`); };
const configure = (w: World, conformanceCfg: unknown): void => { const f = path.join(w.dir, 'config.json'); fs.writeFileSync(f, JSON.stringify({ ...(JSON.parse(fs.readFileSync(f, 'utf8')) as object), conformance: conformanceCfg })); };
const errors = (r: { out: string[]; err: string[] }, code: RegExp): string[] => [...r.out, ...r.err].join('\n').split('\n').filter((l) => code.test(l));

test('a finished task the schedule does not hold is not listed, whether its document states one line or both', async () => {
  const body = (one: string, two: string, three: string): string[] => [task(1, 'Add one', 1, one), task(2, 'Add two', 1, two), task(3, 'Add three', 1, three)];
  const w = await makeWorld({ tickets: [] }); // finished by the ledger; the third task is open
  put(w, ...body('', '', '')); fs.writeFileSync(path.join(w.root, 'ledger.md'), 'Task 1: complete\nTask 2: complete\n');
  const r = await w.run(['ingest', 'plan', NAME, '--ledger', 'ledger.md']); assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  put(w, ...body('**Assignee:** Ana\n', SLOT, '**Assignee:** Ana\n'));
  assert.deepEqual(errors(await w.run(['check']), /PLAN_SLOT_MISMATCH/).map((l) => l.split(':').slice(0, 3).join(':')), ['error: PLAN_SLOT_MISMATCH sp:w/3']);

  const t = await makeWorld({ tickets: [1, 2, 3].map((n) => ({ key: `sp:w/${n}`, tracker: { xid: `ABC-${n}`, status: n < 3 ? 'Done' : 'To Do' } })) }); // finished by the tracker
  put(t, ...body('', '', ''));
  assert.equal((await t.run(['ingest', 'plan', NAME, '--ledger', 'none'])).code, 0);
  openStore({ dir: t.dir, root: t.root }).writeKind('schedule', []);
  assert.equal((await t.run(['maintain', 'build'])).code, 0);
  put(t, ...body('**Sprint:** 1\n', SLOT, SLOT));
  assert.deepEqual(errors(await t.run(['check']), /PLAN_SLOT_MISMATCH/).map((l) => l.split(':').slice(0, 3).join(':')), ['error: PLAN_SLOT_MISMATCH sp:w/3']);
});

test('ticketRules: an option that cannot be read is named, and what can be read is still checked', () => {
  const bad = ticketRules([T('A-1', 'Fix what Ana found', 40), T('A-2', 'Add v2')], { max_points: { max: '8' }, titles: { verbs: 'add', forbid_words: ['Ana'], forbid: ['(', 'v\\d'], max_length: '9' } });
  assert.deepEqual(bad.results.flatMap((r) => r.violations), ['A-1 "Fix what Ana found" holds the word "Ana", which may not appear in a title', 'A-2 "Add v2" holds a forbidden pattern']);
  assert.deepEqual(bad.problems.map((p) => p.replace(/pattern: .*/, 'pattern')), [
    'conformance.max_points.max "8" is not a number', 'conformance.titles.verbs "add" is not a list of texts', 'conformance.titles.forbid "(" is not a valid pattern', 'conformance.titles.max_length "9" is not a number']);
  const of = (cfg: unknown): string[] => ticketRules([], cfg).problems;
  assert.deepEqual(of({ titles: { forbid_words: 'Ana' } }), ['conformance.titles.forbid_words "Ana" is not a list of texts']);
  assert.deepEqual(of({ titles: { forbid_words: [null] } }), ['conformance.titles.forbid_words [null] is not a list of texts']);
  assert.deepEqual(of({ titles: { forbid: '(' } }), ['conformance.titles.forbid "(" is not a list of texts']);
  assert.deepEqual(of({ titles: ['add'] }), ['conformance.titles ["add"] is not an object of options']);
  assert.deepEqual(of({ max_points: '8' }), ['conformance.max_points "8" is not a number']);
  for (const ok of [{ max_points: true }, { max_points: {} }, { max_points: 5 }, { max_points: false, titles: false }, { titles: true }, { titles: {} }, undefined]) assert.deepEqual(of(ok), []);
  assert.throws(() => conformance({ tasks: [], epicIssue: new Map(), edges: [], parentOf: new Map(), unownedIssues: [], caps: {}, minPerSprint: {}, requirements: null, doneOverOpen: [] }, { titles: { verbs: 'add' } }), /^Error: config conformance\.titles\.verbs "add" is not a list of texts$/);
});

test('ticketRules: spaces around a listed verb do not count, and composed and decomposed letters are the same', () => {
  assert.deepEqual(lines({ titles: { verbs: [' Add ', ''] } }, T('A-1', 'Add x')), []);
  assert.deepEqual(lines({ titles: { verbs: ['a\u0301dd'] } }, T('A-1', '\u00e1dd x')), []);
  for (const [word, name] of [['Jose\u0301', 'Jos\u00e9'], ['Jos\u00e9', 'Jose\u0301']] as const) assert.match(lines({ titles: { forbid_words: [word] } }, T('A-1', `Fix what ${name} found`)).join('\n'), /holds the word "Jos\u00e9"/);
  assert.deepEqual(lines({ titles: { forbid_words: ['Jose'] } }, T('A-1', 'Fix what Jose\u0301 found')), [], 'another name');
});

test('check names a rule option it cannot read on one line, runs the rest and exits 1; --conformance refuses it', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 13 }] });
  configure(w, { max_points: { max: 8 }, titles: { forbid: ['('] } });
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  const got = errors(c, /CONFIG|TICKET_RULE|^scheduled /);
  assert.equal(got.length, 3, got.join('\n'));
  assert.match(got[0] as string, /^error: CONFIG conformance\.titles\.forbid "\(" is not a valid pattern: /);
  assert.equal(got[1], 'error: TICKET_RULE max_points: sp:w/1: 13 points');
  const strict = await w.run(['check', '--conformance']);
  assert.equal(strict.code, 2);
  assert.match(strict.err.join('\n'), /conformance\.titles\.forbid "\(" is not a valid pattern/);
  configure(w, { titles: { forbid_words: 'Ana' } });
  assert.equal((await w.run(['check'])).code, 1);
  assert.equal((await w.run(['check', '--conformance'])).code, 2, 'not a rule that is silently off');
});

test('check --json carries the lines that make it fail', async () => {
  const w = await makeWorld({ tickets: [] });
  put(w, task(1, 'Add one', 13, SLOT), task(2, 'Add two', 1, '**Assignee:** Ana\n'));
  assert.equal((await w.run(['ingest', 'plan', NAME])).code, 0);
  const data = async (): Promise<Record<string, unknown>> => (JSON.parse((await w.run(['check', '--json'])).out.join('\n')) as { data: Record<string, unknown> }).data;
  configure(w, { max_points: 8, titles: { verbs: 'add' } });
  const d = await data();
  assert.deepEqual([d.slotMismatches, d.ticketRules, d.configErrors], [1, 1, 1]);
  assert.match((d.slotMismatchList as string[]).join('\n'), /^PLAN_SLOT_MISMATCH sp:w\/2: the plan document says Ana, no sprint/);
  assert.deepEqual(d.ticketRuleList, ['TICKET_RULE max_points: sp:w/1: 13 points']);
  assert.deepEqual(d.configErrorList, ['CONFIG conformance.titles.verbs "add" is not a list of texts']);
  configure(w, {}); put(w, task(1, 'Add one', 13, SLOT), task(2, 'Add two', 1, ''));
  assert.deepEqual(Object.keys(await data()).filter((k) => /slotMis|ticketRule|configError/.test(k)), []);
});

test('ticketRules: a forbid that is not a list is named and the default pattern still counts; the length limit counts the composed letters', () => {
  const r = ticketRules([T('A-1', 'Add x (part 1 of 2)')], { titles: { forbid: 'v2' } });
  assert.deepEqual([r.problems, r.results.flatMap((x) => x.violations)], [['conformance.titles.forbid "v2" is not a list of texts'], ['A-1 "Add x (part 1 of 2)" holds a forbidden pattern']]);
  assert.deepEqual(lines({ titles: { forbid: [] } }, T('A-1', 'Add x (part 1 of 2)')), [], 'a list, also an empty one, replaces the default');
  const ten = `Add ${'e\u0301'.repeat(6)}`; // 10 letters as a person counts them, 16 code units
  assert.deepEqual(lines({ titles: { max_length: 10 } }, T('A-1', ten)), []);
  assert.deepEqual(lines({ titles: { max_length: 9 } }, T('A-1', ten)), [`titles: A-1 "${ten}" is 10 characters, the limit is 9`]);
});
