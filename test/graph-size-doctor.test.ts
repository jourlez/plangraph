// setup doctor on a graph repository with twice the loose objects packing starts at (test/graph-size.test.ts says the whole).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanupWorlds } from './helpers/delivery-world.ts';
import { counts, MANY_FILES, world, load, junk, ok } from './helpers/graph-size.ts';

after(() => { cleanupWorlds(); });

test('setup doctor warns when the graph repository holds twice the loose objects packing starts at', MANY_FILES, () => {
  const w = world({ workspace: true });
  junk(w.dir, 13400);
  ok(w.run('maintain', 'refresh', '--quiet'));
  assert.ok(counts(w.dir).loose >= 13400);
  assert.match(w.run('setup', 'doctor').stdout, /^warning: graph size: 134\d\d loose objects in the graph repository \(they are packed from 6700 on\): the next writing command that is not a hook packs them and says so; if this line stays, run `git fsck` in the graph directory$/m);
  ok(load(w, 1));
  assert.doesNotMatch(w.run('setup', 'doctor').stdout, /loose objects/);
});
