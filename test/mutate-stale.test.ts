// Guard of scripts/mutate.ts against drift of the source text it records: every mutation's `from` text must occur exactly once in its file.
// The mutation run itself stops with exit 2 at the first stale entry, and it runs only in CI (about 25 minutes); `--stale` lists every stale
// entry at once and runs no test, so an entry left behind by an edited line fails here, in the local suite.
// NOT covered here: whether a mutant is killed (the CI mutation job).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');

test('every mutation of scripts/mutate.ts still matches exactly one place in its file', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/mutate.ts'), '--stale'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.stderr, '', 'rewrite each listed entry to the current text (and keep a test that kills it), or delete it');
  assert.equal(r.status, 0);
});
