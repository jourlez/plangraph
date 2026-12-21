// parsePlan: a Files section whose `- Create:` lines hold the paths as nested bullets lists those paths too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../lib/integrations/superpowers.ts';

const PLAN = ['# Acme', '', '### Task 1: Money', '', '**Files:**', '- Create:', '  - `src/a.ts` (labels)', '  - `src/a.test.ts`', '- Modify (complete new file given):', '  - `src/index.ts`', '- Test: `src/inline.test.ts`', '- Create / Modify: `src/both.ts`', '', 'Prose about `src/not-a-file.ts`.', '', '- [ ] **Step 1: go**', ''].join('\n');

test('nested bullets under a Create or Modify group are the task files; prose after the section is not', () => {
  assert.deepEqual(parsePlan(PLAN, '2026-01-01-acme.md').tasks[0]?.files, ['src/a.ts', 'src/a.test.ts', 'src/index.ts', 'src/inline.test.ts', 'src/both.ts']);
});
