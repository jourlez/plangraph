// record split and record retitle: every refusal, --from-tracker, --files none, and the reopening note.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { obsRow } from './helpers/tracker-world.ts';
import type { World } from './helpers/world.ts';

const PLAN = ['# Acme Plan', '', '### Task 1: Money helpers', '', '**Points:** 8', '', '**Files:**', '- Create: `src/money.ts`', '', '- [ ] **Step 1: a** — `src/a.ts`', '- [ ] **Step 2: b** — `src/b.ts`', '', '### Task 2: Budget rules', '', '**Points:** 3', '', '**Files:** none (read-only check).', ''].join('\n');
const REL = 'docs/superpowers/plans/2026-01-01-acme.md', K1 = 'sp:2026-01-01-acme/1', K2 = 'sp:2026-01-01-acme/2';

async function world(): Promise<World> {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  fs.mkdirSync(path.join(w.root, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(w.root, REL), PLAN);
  assert.equal((await w.run(['ingest', 'plan', REL, '--owner', 'ana', '--sprint', '1'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  return w;
}
const put = (w: World, name: string, v: unknown): void => fs.writeFileSync(path.join(w.root, name), typeof v === 'string' ? v : JSON.stringify(v));

test('record split refuses a missing, doubled or malformed list and says why', async () => {
  const w = await world();
  const code = async (args: string[]) => (await w.run(['record', 'split', ...args])).code;
  assert.equal(await code([]), 2, 'no --from');
  assert.equal(await code(['--from', 'x.json', '--from-tracker']), 2, 'both');
  put(w, 'bad.json', 'not json'); assert.equal(await code(['--from', 'bad.json']), 2);
  put(w, 'obj.json', { a: 1 }); assert.equal(await code(['--from', 'obj.json']), 2, 'not a list');
  put(w, 'nodoc.json', [{ task: 'sp:nope/1', parts: [{ title: 'A' }, { title: 'B' }] }]); assert.equal(await code(['--from', 'nodoc.json']), 2, 'no plan document');
  put(w, 'one.json', [{ task: K1, parts: [{ title: 'A' }] }]); assert.equal(await code(['--from', 'one.json']), 2, 'one part');
  put(w, 'notitle.json', [{ task: K1, parts: [{ title: 'A' }, { title: ' ' }] }]); assert.equal(await code(['--from', 'notitle.json']), 2, 'a part with no title');
  put(w, 'ok.json', [{ task: K1, parts: [{ title: 'A', points: 5 }, { title: 'B', points: 3 }] }]);
  assert.equal(await code(['--from', 'ok.json', '--files', 'bogus']), 2, 'bad --files');
  assert.notEqual(await code(['--from', 'missing.json']), 0);
  put(w, 'bad-steps.json', [{ task: K1, parts: [{ title: 'A', points: 5, steps: [1, 1] }, { title: 'B', points: 3, steps: [1, 2] }] }]); assert.equal(await code(['--from', 'bad-steps.json']), 2, 'overlapping ranges');
  const dry = await w.run(['record', 'split', '--from', 'ok.json', '--files', 'none']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.match(dry.out.join('\n'), /would become 2 tasks/);
});

test('record split with step ranges moves each step and its files; a split task that carries a reopening is named', async () => {
  const w = await world();
  assert.equal((await w.run(['record', 'reopen', K1, '--reason', 'split in Jira: a later part is open'])).code, 0);
  put(w, 'steps.json', [{ task: K1, parts: [{ title: 'Add a', points: 5, jira: 'ACM-1', steps: [1, 1] }, { title: 'Add b', points: 3, jira: 'ACM-2', steps: [2, 2] }] }]);
  const done = await w.run(['record', 'split', '--from', 'steps.json', '--write']), t = done.out.join('\n');
  assert.equal(done.code, 0, done.err.join('\n'));
  assert.match(t, /split 1 task\(s\) into 2/);
  assert.match(t, /carry a reopening/);
  const doc = fs.readFileSync(path.join(w.root, REL), 'utf8');
  assert.match(doc, /### Task 1\.p2: Add b[\s\S]*src\/b\.ts/);
});

test('record split --from-tracker builds the list from tracker issues titled (part n of m); a group with no linked issue is skipped', async () => {
  const w = await world();
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.appendFileSync(path.join(w.dir, 'cache/jira.jsonl'), `${[
    obsRow('ECO-1', { status: 'To Do', title: 'Money helpers (part 1 of 2)', parent: 'ECO-100', story_points: 5 }), obsRow('ECO-2', { status: 'To Do', title: 'Money helpers (part 2 of 2)', parent: 'ECO-100', story_points: 3 }),
    obsRow('ECO-5', { status: 'To Do', title: 'Orphan (part 1 of 2)', parent: 'ECO-100', story_points: 1 }), obsRow('ECO-6', { status: 'To Do', title: 'Orphan (part 2 of 2)', parent: 'ECO-100', story_points: 1 }),
  ].map((r) => JSON.stringify(r)).join('\n')}\n`);
  assert.equal((await w.run(['record', 'link', 'plan', K1, '--track', 'ECO-1'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const dry = await w.run(['record', 'split', '--from-tracker']), t = dry.out.join('\n');
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.match(t, /skipped Orphan: 0 of its 2 issues are linked/);
  assert.match(t, /1 task\(s\) in 1 plan\(s\) would become 2 tasks/);
  const done = await w.run(['record', 'split', '--from-tracker', '--files', 'none', '--write']);
  assert.equal(done.code, 0, done.err.join('\n'));
  assert.match(fs.readFileSync(path.join(w.root, REL), 'utf8'), /### Task 1\.p2: Money helpers/);
});

test('record retitle refuses a missing, malformed or unknown list; a task with a Files none marker keeps it', async () => {
  const w = await world();
  const code = async (args: string[]) => (await w.run(['record', 'retitle', ...args])).code;
  assert.equal(await code([]), 2);
  put(w, 'bad.json', 'nope'); assert.equal(await code(['--from', 'bad.json']), 2);
  put(w, 'arr.json', []); assert.equal(await code(['--from', 'arr.json']), 2);
  put(w, 'unknown.json', { 'sp:nope/1': 'Add x' }); assert.equal(await code(['--from', 'unknown.json']), 2);
  put(w, 'num.json', { [K1]: 5 }); assert.equal(await code(['--from', 'num.json']), 2);
  put(w, 'same.json', { [K2]: 'Budget rules' });
  assert.match((await w.run(['record', 'retitle', '--from', 'same.json'])).out.join('\n'), /0 title\(s\) would change/);
  assert.equal(await code(['--from', 'same.json', '--write']), 0, 'nothing to change writes nothing and succeeds');
  put(w, 'new.json', { [K2]: 'Add budget rules' });
  assert.equal(await code(['--from', 'new.json', '--write']), 0);
  assert.match(fs.readFileSync(path.join(w.root, REL), 'utf8'), /### Task 2: Add budget rules\n[\s\S]*\*\*Files:\*\* none \(read-only check\)/);
});
