// lib/split-plan.ts: a plan task becomes several sections, the first keeps the id and the body.
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPlanText } from '../lib/split-plan.ts';
import { parsePlan } from '../lib/integrations/superpowers.ts';

const PLAN = ['# Acme Plan', '', '**Goal:** x', '', '### Task 1: Money helpers', '', '**Points:** 8', '', '**Files:**', '- Create: `src/money.ts`', '- Modify: `src/index.ts`', '', '- [ ] **Step 1: do it**', '', '### Task 2: Budget rules', '', '**Points:** 3', '- [ ] **Step 1: x**', ''].join('\n');

test('splitPlanText: the first part keeps the id and body, later parts follow as id.pN, points are set, files are inherited', () => {
  const r = splitPlanText(PLAN, '2026-01-01-acme.md', [{ id: '1', parts: [{ title: 'Add money helpers', points: 5 }, { title: 'Add money docs', points: 3 }] }], { files: 'inherit' });
  const t = parsePlan(r.text, '2026-01-01-acme.md').tasks;
  assert.deepEqual(t.map((x) => [x.id, x.title, x.points]), [['1', 'Add money helpers', 5], ['1.p2', 'Add money docs', 3], ['2', 'Budget rules', 3]]);
  assert.deepEqual(t[1]?.files, ['src/money.ts', 'src/index.ts']);
  assert.deepEqual([...r.ids], [['1', ['1', '1.p2']]]);
  assert.equal(splitPlanText(r.text, 'x.md', [], { files: 'none' }).text, r.text, 'no split, no change');
});

test('splitPlanText: files none leaves the part without files; bad input is refused', () => {
  const r = splitPlanText(PLAN, 'a.md', [{ id: '2', parts: [{ title: 'A', points: 1 }, { title: 'B', points: 2 }, { title: 'C', points: 0 }] }], { files: 'none' });
  const t = parsePlan(r.text, 'a.md').tasks;
  assert.deepEqual(t.map((x) => x.id), ['1', '2', '2.p2', '2.p3']);
  assert.deepEqual(t[2]?.files, []);
  assert.throws(() => splitPlanText(PLAN, 'a.md', [{ id: '9', parts: [{ title: 'A', points: 1 }, { title: 'B', points: 1 }] }], { files: 'none' }), /not in a.md/);
  assert.throws(() => splitPlanText(PLAN, 'a.md', [{ id: '1', parts: [{ title: 'A', points: 1 }] }], { files: 'none' }), /at least two parts/);
});

const STEPS = ['# Acme', '', '### Task 1: Admin UI', '', '**Points:** 8', '', '**Files:**', '- Create: `src/a.ts`', '- Create: `src/b.ts`', '', '- [ ] **Step 1: Test** — `src/a.test.ts`', '', '```ts', '// **Step 99 inside a fence is not a step**', '```', '', '- [ ] **Step 2: Build a** — `src/a.ts`', '- [ ] **Step 3: Build b** — `src/b.ts`', '- [ ] **Step 4: Commit**', '', '### Task 2: Next', ''].join('\n');

test('splitPlanText with step ranges: each part carries its steps and the files they name; the head stays with the first part', () => {
  const r = splitPlanText(STEPS, 'a.md', [{ id: '1', parts: [{ title: 'Add a', points: 5, steps: [1, 2] }, { title: 'Add b', points: 3, steps: [3, 4] }] }], { files: 'inherit' });
  const t = parsePlan(r.text, 'a.md').tasks;
  assert.deepEqual(t.map((x) => [x.id, x.points, x.steps]), [['1', 5, 2], ['1.p2', 3, 2], ['2', null, 0]]);
  assert.deepEqual(t[0]?.files, ['src/a.test.ts', 'src/a.ts']);
  assert.deepEqual(t[1]?.files, ['src/b.ts']);
  assert.match(r.text, /Step 99 inside a fence/);
});

test('splitPlanText with step ranges: an overlap and a reversed range are refused; a range inside the span with no step is refused', () => {
  const go = (a: [number, number], b: [number, number]) => splitPlanText(STEPS, 'a.md', [{ id: '1', parts: [{ title: 'A', points: 1, steps: a }, { title: 'B', points: 1, steps: b }] }], { files: 'none' });
  assert.throws(() => go([1, 2], [2, 4]), /overlap/);
  assert.throws(() => go([3, 2], [4, 4]), /step range 3-2/);
  const gap = ['# A', '', '### Task 1: X', '', '- [ ] **Step 1: a**', '- [ ] **Step 5: b**', ''].join('\n');
  assert.throws(() => splitPlanText(gap, 'a.md', [{ id: '1', parts: [{ title: 'A', points: 1, steps: [1, 1] }, { title: 'B', points: 1, steps: [3, 4] }] }], { files: 'none' }), /covers steps 3-4, which the task does not have/);
});

test('splitPlanText with step ranges: step 0 and steps after the last range go to a neighbour; a range above the last step carries no step', () => {
  const plan = ['# Acme', '', '### Task 1: Admin UI', '', '**Points:** 8', '', '- [ ] **Step 0: Guard** — `src/g.ts`', '- [ ] **Step 1: A** — `src/a.ts`', '- [ ] **Step 2: B** — `src/b.ts`', '- [ ] **Step 3: C** — `src/c.ts`', ''].join('\n');
  const r = splitPlanText(plan, 'a.md', [{ id: '1', parts: [{ title: 'A', points: 1, steps: [1, 1] }, { title: 'B', points: 1, steps: [2, 2] }, { title: 'C', points: 1, steps: [9, 10] }] }], { files: 'none' });
  const t = parsePlan(r.text, 'a.md').tasks;
  assert.deepEqual(t.map((x) => [x.id, x.files]), [['1', ['src/g.ts', 'src/a.ts']], ['1.p2', ['src/b.ts', 'src/c.ts']], ['1.p3', []]], 'step 0 joins the first range, step 3 the range that ends before it');
});
