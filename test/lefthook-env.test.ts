// The pre-commit hook runs the related tests. In a git worktree git exports GIT_DIR to hooks, and a test that runs `git init` in a temp directory
// would then re-initialize the real repository (found when a worktree commit set core.bare=true on the main checkout). The hook must scrub them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const lefthook = () => fs.readFileSync(path.join(import.meta.dirname, '..', 'lefthook.yml'), 'utf8');

test('the pre-commit and pre-push test steps unset the git environment variables before running tests', () => {
  const runs = [...lefthook().matchAll(/^\s+run: (.*node scripts\/related-tests\.ts.*)$/gm)].map((m) => m[1] ?? '');
  assert.equal(runs.length, 2, 'one related-tests command in pre-commit and one in pre-push');
  for (const run of runs) {
    for (const v of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR']) assert.match(run, new RegExp(`-u ${v}\\b`), `${v} is unset`);
    assert.match(run, /xargs node --test --test-concurrency=8( && node scripts\/tested-tree\.ts mark)?$/); // the files run 8 at a time; json-envelope's solver commands carry their own longer limit
  }
});

test('pre-commit runs its steps one after the other, and pre-push runs the tests of what is pushed', () => {
  const y = lefthook();
  assert.match(y, /^pre-commit:\n {2}parallel: false$/m, 'biome, typecheck and the tests do not compete for the machine');
  assert.match(y, /^pre-push:\n/m);
  assert.match(y, /node scripts\/related-tests\.ts \{push_files\}/);
  assert.match(y, /node scripts\/related-tests\.ts \{staged_files\}/);
});

test('pre-commit records the tree it tested and pre-push skips its tests when HEAD holds a recorded tree', () => {
  const y = lefthook();
  assert.match(y, /related-tests\.ts \{staged_files\}.* && node scripts\/tested-tree\.ts mark$/m);
  assert.match(y, /run: node scripts\/tested-tree\.ts check \|\| node scripts\/related-tests\.ts \{push_files\}/);
});
