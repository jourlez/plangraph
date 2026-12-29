// A task the plan text takes out of the plan (**Removed:**, **Cancelled:**, **Backlog:**) leaves the plan as `record drop` would take it out; a task merged into another hands over its links;
// `check` fails while a scheduled task still needs a task that is out of the plan; a finished task is never taken out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import type { World } from './helpers/world.ts';
import { parsePlan } from '../lib/integrations/superpowers.ts';
import { marksOf, renameMarks, renameNote, withMarks } from '../lib/plan-marks.ts';
import { openStore, readStoreAt } from '../lib/planstore.ts';

const task = (n: number, body = '', sprint = n): string => `### Task ${n}: t${n}\n\n**Assignee:** Ana\n**Sprint:** ${sprint}\n${body}Points: 1\n\n**Interfaces:**\n- Consumes: none\n- Produces: nothing\n\n- [ ] **Step 1: x**\n\n`;
const plan = (...tasks: string[]): string => `# P Plan\n\n**Goal:** g\n\n${tasks.join('')}`;
const put = (w: World, name: string, text: string): string => { const d = path.join(w.root, 'docs', 'superpowers', 'plans'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${name}.md`), text); return `docs/superpowers/plans/${name}.md`; };
const ingest = async (w: World, file: string) => { const r = await w.run(['ingest', 'plan', file]); assert.equal(r.code, 0, [...r.out, ...r.err].join('\n')); return r.out.join('\n'); };
const edges = (w: World): string[] => readStoreAt(w.dir).readKind('edge', { defaults: false }).map((e) => `${String(e.consumer)} > ${String(e.producer)}`).sort();
const keys = (w: World): string[] => readStoreAt(w.dir).readKind('ticket', { defaults: false }).map((t) => String(t.key)).filter((k) => k.includes('/')).sort();
const placed = (w: World): string[] => readStoreAt(w.dir).readKind('schedule', { defaults: false }).filter((r) => (r.version ?? 'current') === 'current').map((r) => String(r.key)).sort();

test('parsePlan reads the mark of a task: its kind, its reason and the task it was merged into', () => {
  const p = parsePlan(plan(task(1, '**Removed:** Same work as ABC-12 (audit)\n'), task(2, '**Removed:** Merged into sp:other-plan/3 (audit)\n'), task(3, '**Backlog:** No work is spent there. Not scheduled.\n'), task(4, '**Cancelled:** The client cut it (Task 2).\n'), task(5, '**Removed:** Done in the tracker.\n'), task(6)), 'docs/superpowers/plans/w.md');
  assert.deepEqual(p.tasks.map((t) => t.state ?? null), [
    { kind: 'removed', reason: 'Same work as ABC-12 (audit)', into: 'ABC-12' }, { kind: 'removed', reason: 'Merged into sp:other-plan/3 (audit)', into: 'sp:other-plan/3' },
    { kind: 'parked', reason: 'No work is spent there. Not scheduled.' }, { kind: 'cancelled', reason: 'The client cut it (Task 2).' }, { kind: 'removed', reason: 'Done in the tracker.' }, null]);
});

test('a mark is one unindented line in the metadata of a task: the same words anywhere else, or with no reason, are a warning and take nothing out', async () => {
  const at = (body: string, tail = ''): ReturnType<typeof parsePlan> => parsePlan(plan(task(1), task(2, body) + tail), 'docs/superpowers/plans/w.md');
  const wrong: Array<[string, string]> = [
    ['- **Removed:** the old flag\n', ''], ['  **Removed:** the old flag\n', ''], ['> **Cancelled:** quoted\n', ''], ['1. **Parked:** listed\n', ''], // a list, an indent, a quote
    ['', '- **Removed:** `oldExport()` and its tests\n'], ['', '**Removed:** `oldExport()`\n'], ['', '- [ ] **Step 2: write the changelog**\n\n  - **Removed:** the old flag\n'], // after the interfaces and the steps
    ['**Files:**\n- Modify: `src/a.ts`\n\n**Removed:** the old flag\n', ''], ['- [ ] first\n\n**Removed:** the old flag\n', ''], ['#### Notes\n\n**Removed:** the old flag\n', ''], ['#### Task 2a: part\n\n**Removed:** the part\n', ''], ['---\n\n**Removed:** the old flag\n', ''],
    ['**Removed:** none\n', ''], ['**Removed:** None.\n', ''], ['**Cancelled:** no\n', ''], ['**Removed:** n/a (nothing goes)\n', ''], ['**Backlog:**\n', ''], ['**Parked:** -\n', ''],
    ...['nothing', 'Nothing.', '(none)', '`none`', '_none_', '**none**', 'none yet', 'Nothing yet.', 'not applicable', 'TBD', '[n/a]', '(`none`).'].map((r): [string, string] => [`**Removed:** ${r}\n`, '']),
  ];
  for (const [body, tail] of wrong) {
    const p = at(body, tail), name = JSON.stringify(body + tail);
    assert.deepEqual(p.tasks.map((t) => t.state), [undefined, undefined], name);
    assert.equal(p.warnings.filter((x) => /^task 2: the \*\*\w+:\*\* line \(line \d+\) is not a mark: /.test(x)).length, 1, `${name}: ${p.warnings.join(' | ')}`);
  }
  for (const good of ['**Removed:** No longer needed\n', '**Removed:** None of the users asked for it\n', '**Removed:** Nothing uses it any more\n', '**Removed:** `oldExport()` is gone\n', '**Removed:** (audit) not needed\n', '**Removed:** Not applicable to this brand\n', '\n**Backlog:** No work is spent there.\n']) assert.ok(at(good).tasks[1]?.state, good);
  const w = await makeWorld({ tickets: [] });
  assert.match(await ingest(w, put(w, 'w', plan(task(1), task(2) + '- **Removed:** `oldExport()` and its tests\n'))), /task 2: the \*\*Removed:\*\* line \(line \d+\) is not a mark/, 'said without -v');
  assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/2']);
});

test('a merged task is named as a task of the plan too; a merge that names none is a warning', () => {
  const into = (reason: string, id = '2'): { into: string | undefined; warned: boolean } => { const p = parsePlan(plan(task(1), task(2, `**Removed:** ${reason}\n`)).replace('Task 1:', 'Task A-1:').replace('Task 2:', `Task ${id}:`), 'docs/superpowers/plans/w.md'); return { into: p.tasks[1]?.state?.into, warned: p.warnings.some((x) => x.includes('names no other task its links can move to')) }; };
  for (const r of ['Same work as Task A-1', 'Merged into `Task A-1`.', 'Duplicate of A-1 (audit)', 'Same work as sp:w/A-1', 'Moved to task A-1, whole']) assert.deepEqual(into(r), { into: 'sp:w/A-1', warned: false }, r);
  for (const r of ['Same work as Task 9', 'Same work as Task 2', 'Merged into the export task', 'Replaced by Task 9', 'Same work as sp:w/2']) assert.deepEqual(into(r), { into: undefined, warned: true }, r);
  assert.deepEqual(into('Moved to next quarter'), { into: undefined, warned: false });
});

test('a removed task leaves the plan and its slot; check fails while a scheduled task still needs it, and names both', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(task(1), task(2), task(3)));
  await ingest(w, f);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2'])).code, 0);
  assert.equal((await w.run(['check'])).code, 0);
  put(w, 'w', plan(task(1), task(2, '**Removed:** The old page is switched off instead.\n'), task(3)));
  assert.match(await ingest(w, f), /took 1 task out of the plan/);
  assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/3']);
  assert.deepEqual(placed(w), ['sp:w/1', 'sp:w/3'], 'its slot is free');
  assert.match(await w.text(['ticket', 'sp:w/2']), /dropped .*Removed: The old page is switched off instead.*the plan file marks it/s);
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  assert.match([...c.out, ...c.err].join('\n'), /error: NEEDS_DROPPED sp:w\/3 -> sp:w\/2 \(dropped [-\d]+: .*Removed: The old page/);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2'])).code, 2, 'a new link to a task that is out of the plan is refused');
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2', '--remove'])).code, 0, 'the stored link can be taken out');
  assert.equal((await w.run(['check'])).code, 0);
  assert.match(await ingest(w, f), /ingested sp:w/, 'reading the same text again changes nothing');
  assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/3']);
});

test('a task removed as the same work as another hands its links over: the check passes with nothing to do by hand', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(task(1), task(2), task(3), task(4, '', 4).replace('Consumes: none', 'Consumes: Task 2 (its export)')));
  await ingest(w, f);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2', '--why', 'by hand'])).code, 0);
  put(w, 'w', plan(task(1), task(2, '**Removed:** Same work as sp:w/1 (audit)\n'), task(3), task(4, '', 4).replace('Consumes: none', 'Consumes: Task 2 (its export)')));
  assert.match(await ingest(w, f), /took 1 task out of the plan.*moved 2 links to the task a removed one was merged into/);
  assert.deepEqual(edges(w), ['sp:w/3 > sp:w/1', 'sp:w/4 > sp:w/1']);
  assert.equal((await w.run(['check'])).code, 0);
  await ingest(w, f); // the text still says Task 2: the link is read as a link to the task it was merged into
  assert.deepEqual(edges(w), ['sp:w/3 > sp:w/1', 'sp:w/4 > sp:w/1']);
  assert.match(await w.text(['ticket', 'sp:w/2']), /its links moved to sp:w\/1/);
});

test('a link that cannot move stays and the check lists it', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(task(1), task(2), task(3)));
  await ingest(w, f);
  for (const [c, p] of [['sp:w/3', 'sp:w/2'], ['sp:w/1', 'sp:w/3']]) assert.equal((await w.run(['record', 'link', 'needs', c as string, p as string])).code, 0);
  put(w, 'w', plan(task(1), task(2, '**Removed:** Same work as sp:w/1\n'), task(3))); // sp:w/3 needs sp:w/2 would become sp:w/3 needs sp:w/1, and sp:w/1 already needs sp:w/3
  assert.match(await ingest(w, f), /1 link could not move \(plangraph check lists it\)/);
  assert.deepEqual(edges(w), ['sp:w/1 > sp:w/3', 'sp:w/3 > sp:w/2']);
  const c = await w.run(['check']);
  assert.equal(c.code, 1);
  assert.match([...c.out, ...c.err].join('\n'), /error: NEEDS_DROPPED sp:w\/3 -> sp:w\/2/);
});

test('a parked task comes back, with its slot, when its mark is taken out of the text', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(task(1), task(2, '**Backlog:** Not now.\n')));
  await ingest(w, f);
  assert.deepEqual([keys(w), placed(w)], [['sp:w/1'], ['sp:w/1']]);
  put(w, 'w', plan(task(1), task(2)));
  assert.match(await ingest(w, f), /restored 1 task whose mark is gone/);
  assert.deepEqual([keys(w), placed(w)], [['sp:w/1', 'sp:w/2'], ['sp:w/1', 'sp:w/2']]);
  assert.equal((await w.run(['check'])).code, 0);
});

test('a finished task is never taken out, so a link to it is never reported', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 1, owner: 'Ana', sprint: 1, tracker: { xid: 'ABC-1', status: 'Done' } }, { key: 'sp:w/2', sp: 1, owner: 'Ana', sprint: 2 }] });
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1'])).code, 0);
  const f = put(w, 'w', plan(task(1, '**Removed:** Done in the tracker.\n'), task(2).replace('Consumes: none', 'Consumes: Task 1')));
  const out = await ingest(w, f);
  assert.doesNotMatch(out, /took 1 task out/);
  assert.match(out, /^mark ignored: sp:w\/1 stays in the plan \(the task is finished\)$/m);
  assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/2']);
  const c = await w.run(['check']);
  assert.doesNotMatch([...c.out, ...c.err].join('\n'), /NEEDS_DROPPED/);
});

test('a dependency the text states on a task that is out of the plan keeps failing the check on every load, until the text changes', async () => {
  const w = await makeWorld({ tickets: [] });
  const body = (mark: string, consumes: string): string => plan(task(1, mark), task(2).replace('Consumes: none', `Consumes: ${consumes}`));
  const f = put(w, 'w', body('**Cancelled:** The client cut it.\n', 'Task 1 (its table)'));
  for (let i = 0; i < 3; i++) {
    assert.match(await ingest(w, f), i === 0 ? /took 1 task out of the plan/ : /ingested sp:w/);
    assert.deepEqual(edges(w), ['sp:w/2 > sp:w/1'], `load ${i + 1}`);
    const c = await w.run(['check']);
    assert.equal(c.code, 1, `load ${i + 1}`);
    assert.match([...c.out, ...c.err].join('\n'), /error: NEEDS_DROPPED sp:w\/2 -> sp:w\/1 \(dropped [-\d]+: .*Cancelled: The client cut it/);
  }
  put(w, 'w', body('**Cancelled:** The client cut it.\n', 'none'));
  await ingest(w, f);
  assert.deepEqual(edges(w), []);
  assert.equal((await w.run(['check'])).code, 0);
});

test('a stated link that cannot move to the merged task is read again as the link to the removed one, never as a loop', async () => {
  const w = await makeWorld({ tickets: [] });
  const body = (mark: string): string => plan(task(1).replace('Consumes: none', 'Consumes: Task 3'), task(2, mark), task(3).replace('Consumes: none', 'Consumes: Task 2'));
  const f = put(w, 'w', body(''));
  await ingest(w, f);
  put(w, 'w', body('**Removed:** Same work as sp:w/1\n'));
  for (let i = 0; i < 3; i++) {
    await ingest(w, f);
    assert.deepEqual(edges(w), ['sp:w/1 > sp:w/3', 'sp:w/3 > sp:w/2'], `load ${i + 1}`);
    const c = await w.run(['check']);
    assert.equal(c.code, 1, `load ${i + 1}`);
    assert.match([...c.out, ...c.err].join('\n'), /error: NEEDS_DROPPED sp:w\/3 -> sp:w\/2/);
  }
});

test('a link to a removed task stays on it when the task it was merged into is later taken out too', async () => {
  for (const mark of ['**Cancelled:** The client cut it.\n', '**Backlog:** Not now.\n']) {
    const w = await makeWorld({ tickets: [] });
    const body = (first: string, second: string): string => plan(task(1, first), task(2, second), task(3).replace('Consumes: none', 'Consumes: Task 2'));
    const f = put(w, 'w', body('', ''));
    await ingest(w, f);
    put(w, 'w', body('', '**Removed:** Same work as sp:w/1\n'));
    await ingest(w, f);
    put(w, 'w', body(mark, '**Removed:** Same work as sp:w/1\n'));
    await ingest(w, f); // takes Task 1 out; the link moved to it is still there
    for (let i = 0; i < 2; i++) {
      await ingest(w, f);
      assert.deepEqual(edges(w), ['sp:w/3 > sp:w/2'], `load ${i + 1}: ${mark}`);
      const c = await w.run(['check']);
      assert.equal(c.code, 1, `load ${i + 1}: ${mark}`);
      assert.match([...c.out, ...c.err].join('\n'), /error: NEEDS_DROPPED sp:w\/3 -> sp:w\/2/);
    }
  }
});

const text = (n: number, o: { body?: string; consumes?: string; produces?: string } = {}): string => task(n, o.body ?? '').replace('Consumes: none', `Consumes: ${o.consumes ?? 'none'}`).replace('Produces: nothing', `Produces: ${o.produces ?? 'nothing'}`);
const failing = async (w: World): Promise<boolean> => { const c = await w.run(['check']); return /error: NEEDS_DROPPED/.test([...c.out, ...c.err].join('\n')); };
const CUT = '**Cancelled:** The client cut it.\n', SAME = '**Removed:** Same work as Task 1\n';

test('a stated dependency on a task that is out of the plan outlives every re-read, however the text states it', async () => {
  const two = { ticket: '**Ticket:** ABC-2\n', produces: '`fooBar(x)`' };
  const forms: Array<[string, { body?: string; consumes?: string }]> = [['a task number', { consumes: 'Task 2 (its table)' }], ['a backticked name', { consumes: '`fooBar`' }], ['its key', { consumes: 'sp:w/2' }], ['its tracker key', { consumes: 'ABC-2' }], ['Extends with its key', { body: '**Extends:** sp:w/2\n' }], ['Extends with its tracker key', { body: '**Extends:** ABC-2\n' }]];
  for (const [name, form] of forms) for (const mark of [CUT, SAME]) for (const other of [false, true]) {
    if (other && name !== 'its key' && name !== 'its tracker key' && !name.startsWith('Extends')) continue; // a task number and a name are read inside one plan only
    const w = await makeWorld({ tickets: [] }), label = `${name}, ${other ? 'from another plan, ' : ''}${mark}`;
    const body = (m: string): string => plan(task(1), text(2, { body: two.ticket + m, produces: two.produces }), other ? '' : text(3, form));
    const f = put(w, 'w', body('')), g = other ? put(w, 'x', plan(text(3, form))) : null, me = other ? 'sp:x/3' : 'sp:w/3';
    const load = async (): Promise<void> => { await ingest(w, f); if (g) await ingest(w, g); };
    await load();
    assert.deepEqual(edges(w), [`${me} > sp:w/2`], label);
    put(w, 'w', body(mark));
    for (let i = 1; i <= 3; i++) {
      await load();
      assert.deepEqual(edges(w), [`${me} > ${mark === CUT ? 'sp:w/2' : 'sp:w/1'}`], `${label}, load ${i}`);
      assert.equal(await failing(w), mark === CUT, `${label}, load ${i}`);
    }
  }
});

test('a name a live task produces is read from that task, not from the removed one that also produced it', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(text(1, { produces: '`fooBar`' }), text(2, { produces: '`fooBar`', body: CUT }), text(3, { consumes: '`fooBar`' })));
  await ingest(w, f); await ingest(w, f);
  assert.deepEqual(edges(w), ['sp:w/3 > sp:w/1']);
});

test('a merge that would close a loop through another plan leaves the link on the removed task, and that plan still loads', async () => {
  for (const form of [{ consumes: 'sp:w/2' }, { body: '**Extends:** sp:w/2\n' }]) {
    const w = await makeWorld({ tickets: [] });
    const f = put(w, 'w', plan(task(1), task(2))), g = put(w, 'x', plan(text(1, form)));
    await ingest(w, f); await ingest(w, g);
    assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/1', 'sp:x/1'])).code, 0);
    put(w, 'w', plan(task(1), task(2, SAME)));
    for (let i = 0; i < 2; i++) { await ingest(w, f); await ingest(w, g); assert.deepEqual(edges(w), ['sp:w/1 > sp:x/1', 'sp:x/1 > sp:w/2']); assert.equal(await failing(w), true); }
  }
});

const marked = (w: World): string[] => [...marksOf(readStoreAt(w.dir).readKind('meta', { defaults: false })).keys()];

test('a chain of merges is followed to its last task in one load; the keys taken out are named', async () => {
  const w = await makeWorld({ tickets: [] });
  const body = (first: string, second: string): string => plan(text(1, { body: first }), text(2, { body: second }), text(3, { consumes: 'Task 2' }), task(4), task(5));
  const f = put(w, 'w', body('', ''));
  await ingest(w, f);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/5', 'sp:w/2'])).code, 0);
  put(w, 'w', body('**Removed:** Same work as Task 4\n', SAME));
  assert.match(await ingest(w, f), /^out of the plan: sp:w\/1, sp:w\/2$/m);
  for (let i = 0; i < 3; i++) { assert.deepEqual(edges(w), ['sp:w/3 > sp:w/4', 'sp:w/5 > sp:w/4'], `load ${i + 1}`); assert.equal(await failing(w), false); await ingest(w, f); }
  assert.match(await w.text(['ticket', 'sp:w/2']), /its links moved to sp:w\/4/);
});

test('two tasks merged into each other keep their links, and the check fails', async () => {
  const w = await makeWorld({ tickets: [] });
  const body = (a: string, b: string): string => plan(text(1, { body: a }), text(2, { body: b }), text(3, { consumes: 'Task 2' }));
  const f = put(w, 'w', body('', ''));
  await ingest(w, f);
  put(w, 'w', body('**Removed:** Same work as Task 2\n', SAME));
  for (let i = 0; i < 3; i++) { await ingest(w, f); assert.deepEqual(edges(w), ['sp:w/3 > sp:w/2']); assert.equal(await failing(w), true); }
});

test('record drop and its undo forget the mark, so a task dropped by hand never comes back', async () => {
  for (const step of ['undo', 'drop', 'ingest']) {
    const w = await makeWorld({ tickets: [] });
    const f = put(w, 'w', plan(task(1), task(2, CUT)));
    await ingest(w, f);
    assert.deepEqual(marked(w), ['sp:w/2']);
    const stale = readStoreAt(w.dir).readKind('meta', { defaults: false }) as Array<Record<string, unknown>>;
    assert.equal((await w.run(['record', 'drop', 'sp:w/2', '--undo'])).code, 0);
    assert.deepEqual(marked(w), [], 'the undo deletes the row');
    put(w, 'w', plan(task(1), task(2)));
    if (step !== 'undo') openStore({ dir: w.dir, root: w.root }).writeKind('meta', stale as never); // a row left by an older version
    if (step === 'ingest') { await ingest(w, f); assert.deepEqual(marked(w), [], 'a live task with no mark in the text keeps no row'); assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/2']); }
    assert.equal((await w.run(['record', 'drop', 'sp:w/2', '--reason', 'by hand'])).code, 0);
    assert.deepEqual(marked(w), [], step);
    for (let i = 0; i < 2; i++) { await ingest(w, f); assert.deepEqual(keys(w), ['sp:w/1'], step); }
  }
});

test('taking a merge mark out lists every link that stays on the merge target', async () => {
  const w = await makeWorld({ tickets: [] });
  const body = (m: string): string => plan(task(1), text(2, { body: m }), task(3), text(4, { consumes: 'Task 2' }), task(5));
  const f = put(w, 'w', body(''));
  await ingest(w, f);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2', '--why', 'x'.repeat(118)])).code, 0);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/5'])).code, 0);
  put(w, 'w', body(SAME));
  await ingest(w, f);
  assert.deepEqual(edges(w), ['sp:w/1 > sp:w/5', 'sp:w/3 > sp:w/1', 'sp:w/4 > sp:w/1']);
  put(w, 'w', body(''));
  const out = await ingest(w, f);
  assert.match(out, /^restored: sp:w\/2$/m);
  assert.deepEqual(out.split('\n').filter((l) => l.startsWith('link not moved back')).sort(), [
    'link not moved back: sp:w/1 needs sp:w/5 (it was a link of sp:w/2; to move it: plangraph record link needs sp:w/2 sp:w/5, then plangraph record link needs sp:w/1 sp:w/5 --remove)',
    'link not moved back: sp:w/3 needs sp:w/1 (it was a link of sp:w/2; to move it: plangraph record link needs sp:w/3 sp:w/2, then plangraph record link needs sp:w/3 sp:w/1 --remove)']);
  assert.deepEqual(edges(w), ['sp:w/1 > sp:w/5', 'sp:w/3 > sp:w/1', 'sp:w/4 > sp:w/2'], 'the link of the text is read again in the same load');
});

test('a marked task whose row is too large for a tombstone stays, and the line says so', async () => {
  const w = await makeWorld({ tickets: [] });
  const f = put(w, 'w', plan(task(1), task(2)));
  await ingest(w, f);
  const store = openStore({ dir: w.dir, root: w.root }), rows = store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>;
  store.writeKind('ticket', rows.map((r) => (r.key === 'sp:w/2' ? { ...r, unlinked: Array.from({ length: 330 }, (_, i) => `sp:other/${1000 + i}-long`) } : r)) as never);
  put(w, 'w', plan(task(1), task(2, CUT)));
  assert.match(await ingest(w, f), /^mark ignored: sp:w\/2 stays in the plan \(its row is too large to keep as a tombstone \(over 6000 characters\)\)$/m);
  assert.deepEqual(keys(w), ['sp:w/1', 'sp:w/2']);
});

test('a renamed or renumbered plan keeps its marks: the task stays out while marked, and comes back under its new key', async () => {
  for (const how of ['--was', '--renumber', 'record rename']) {
    const w = await makeWorld({ tickets: [] });
    const body = (id: string, m: string): string => plan(task(1), text(2, { body: m }), task(3)).replace('### Task 2:', `### Task ${id}:`);
    const f = put(w, 'w', body('2', '')), other = put(w, 'x', plan(text(1, { consumes: 'sp:w/2' }), task(2)));
    await ingest(w, f); await ingest(w, other);
    assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/2'])).code, 0);
    put(w, 'w', body('2', SAME));
    await ingest(w, f);
    const renum = how === '--renumber', name = renum ? 'w' : 'v', id = renum ? '7' : '2', key = `sp:${name}/${id}`, one = `sp:${name}/1`, three = `sp:${name}/3`;
    let args: string[] = [];
    if (renum) { fs.writeFileSync(path.join(w.root, 'map.json'), '{"2":"7"}'); args = ['--renumber', 'map.json']; }
    else fs.rmSync(path.join(w.root, f));
    if (how === '--was') args = ['--was', f];
    if (how === 'record rename') assert.equal((await w.run(['record', 'rename', 'sp:w', 'sp:v'])).code, 0);
    const g = put(w, name, body(id, SAME)), r = await w.run(['ingest', 'plan', g, ...args]);
    assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
    assert.deepEqual(keys(w), [one, three, 'sp:x/1', 'sp:x/2'].sort(), how);
    assert.deepEqual(marksOf(readStoreAt(w.dir).readKind('meta', { defaults: false })), new Map([[key, { kind: 'removed', into: one }]]), how);
    assert.deepEqual(edges(w), [`${three} > ${one}`, `sp:x/1 > ${one}`].sort(), how);
    put(w, name, body(id, ''));
    const out = await ingest(w, g);
    assert.match(out, new RegExp(`^restored: ${key}$`, 'm'), how);
    assert.match(out, new RegExp(`^link not moved back: ${three} needs ${one} \\(it was a link of ${key};`, 'm'), how);
    assert.deepEqual(keys(w), [one, key, three, 'sp:x/1', 'sp:x/2'].sort(), how);
    assert.ok(placed(w).includes(key), `${how}: its slot is back`);
    assert.equal((readStoreAt(w.dir).readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>).find((t) => t.key === key)?.epic, `sp:${name}`, how);
  }
});

test('a key rename moves the marks, their merge targets and the (was KEY) notes; rows that are not marks are kept', () => {
  const rows = [{ k: 'other', v: 'kept' }, { k: 'plan_state:sp:a/2', v: '{"kind":"parked"}' }, { k: 'plan_state:sp:a/1', v: '{"kind":"removed","into":"sp:a/3"}' }];
  const marks = marksOf(rows);
  assert.equal(renameMarks(marks, new Map([['sp:b/1', 'ABC-1']])), marks, 'no mark names a renamed key');
  const renamed = renameMarks(marks, new Map([['sp:a/2', 'ABC-2'], ['sp:a/3', 'ABC-3']]));
  assert.deepEqual([...renamed], [['ABC-2', { kind: 'parked' }], ['sp:a/1', { kind: 'removed', into: 'ABC-3' }]]);
  assert.equal(renameNote('reads it (was sp:a/1) and (was sp:a/9)', new Map([['sp:a/1', 'ABC-1']])), 'reads it (was ABC-1) and (was sp:a/9)');
  assert.deepEqual(withMarks(rows, renamed), [
    { k: 'other', v: 'kept' },
    { k: 'plan_state:ABC-2', v: '{"kind":"parked"}' },
    { k: 'plan_state:sp:a/1', v: '{"kind":"removed","into":"ABC-3"}' },
  ]);
});
