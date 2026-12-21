// parsePlan: a Files section whose `- Create:` lines hold the paths as nested bullets lists those paths too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../lib/integrations/superpowers.ts';

const PLAN = ['# Acme', '', '### Task 1: Money', '', '**Files:**', '- Create:', '  - `src/a.ts` (labels)', '  - `src/a.test.ts`', '- Modify (complete new file given):', '  - `src/index.ts`', '- Test: `src/inline.test.ts`', '- Create / Modify: `src/both.ts`', '', 'Prose about `src/not-a-file.ts`.', '', '- [ ] **Step 1: go**', ''].join('\n');

test('nested bullets under a Create or Modify group are the task files; prose after the section is not', () => {
  assert.deepEqual(parsePlan(PLAN, '2026-01-01-acme.md').tasks[0]?.files, ['src/a.ts', 'src/a.test.ts', 'src/index.ts', 'src/inline.test.ts', 'src/both.ts']);
});

test('a conditional verb and `**Files:** none (reason)` are read; the marker carries the reason', () => {
  const p = parsePlan(['# Acme', '', '### Task 1: Guard', '', '**Files:** none (read-only check).', '', '### Task 2: Walk', '', '**Files:**', '- Create (only if the guard is absent): `src/g.test.ts`', ''].join('\n'), '2026-01-01-acme.md').tasks;
  assert.equal(p[0]?.noFiles, 'read-only check');
  assert.deepEqual(p[0]?.files, []);
  assert.deepEqual(p[1]?.files, ['src/g.test.ts']);
  assert.equal(p[1]?.noFiles, undefined);
});

test('a dynamic route segment is a file path; a real glob is not', () => {
  const p = parsePlan(['# Acme', '', '### Task 1: Page', '', '**Files:**', '- Create: `apps/web/app/compras/[id]/page.tsx`', '- Modify: `apps/web/app/[...slug]/route.ts`', '- Modify: `src/*.ts`', '- Modify: `src/[ab].ts`', ''].join('\n'), '2026-01-01-acme.md').tasks;
  assert.deepEqual(p[0]?.files, ['apps/web/app/compras/[id]/page.tsx', 'apps/web/app/[...slug]/route.ts', 'src/[ab].ts'], 'src/[ab].ts reads as a segment name; only * and ? are certain globs');
});

test('a Files header with a note, and bullets that name paths after any label', () => {
  const p = parsePlan(['# Acme', '', '### Task 1: Wire', '', '**Files (only those that exist when this task runs):**', '- Concejo: `apps/a.ts` (takes the id), `apps/b.ts`', '- Activos: `apps/c/[id]/page.tsx`; the `createAgreementFromVote` helper', '', 'Prose `apps/not.ts`.', ''].join('\n'), '2026-01-01-acme.md').tasks;
  assert.deepEqual(p[0]?.files, ['apps/a.ts', 'apps/b.ts', 'apps/c/[id]/page.tsx']);
});
