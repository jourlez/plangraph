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
