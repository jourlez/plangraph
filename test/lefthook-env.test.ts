// The pre-commit hook runs the related tests. In a git worktree git exports GIT_DIR to hooks, and a test that runs `git init` in a temp directory
// would then re-initialize the real repository (found when a worktree commit set core.bare=true on the main checkout). The hook must scrub them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const lefthook = () => fs.readFileSync(path.join(import.meta.dirname, '..', 'lefthook.yml'), 'utf8');

test('the pre-push test step unsets the git environment variables before running tests', () => {
  const runs = [...lefthook().matchAll(/^\s+run: (.*node scripts\/related-tests\.ts.*)$/gm)].map((m) => m[1] ?? '');
  assert.equal(runs.length, 1, 'one related-tests command, in pre-push');
  for (const run of runs) {
    for (const v of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR']) assert.match(run, new RegExp(`-u ${v}\\b`), `${v} is unset`);
    assert.match(run, /xargs node --test --test-concurrency=8( && node scripts\/tested-tree\.ts mark)?$/); // the files run 8 at a time; json-envelope's solver commands carry their own longer limit
  }
});

test('pre-commit is biome then typecheck, one after the other and with no tests; pre-push runs the tests of what is pushed', () => {
  const y = lefthook(), pre = y.slice(y.indexOf('\npre-commit:\n'), y.indexOf('\npre-push:\n'));
  assert.match(pre, /^pre-commit:\n {2}parallel: false$/m, 'biome and typecheck do not compete for the machine');
  assert.match(pre, /biome:/);
  assert.match(pre, /typecheck:/);
  assert.equal(/related-tests|node --test/.test(pre), false, 'a commit gate runs no tests: they cost minutes and run at push and in CI');
  assert.match(y, /^pre-push:\n/m);
  assert.match(y, /node scripts\/related-tests\.ts \{push_files\}/);
});

test('pre-push records the tree it tested and skips its tests when HEAD holds a recorded tree', () => {
  const y = lefthook();
  assert.match(y, /run: node scripts\/tested-tree\.ts check \|\| node scripts\/related-tests\.ts \{push_files\}.* && node scripts\/tested-tree\.ts mark$/m);
});
