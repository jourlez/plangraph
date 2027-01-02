// Packing a workspace graph of thousands of loose objects, and a packing that fails (test/graph-size.test.ts says the whole).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupWorlds } from './helpers/delivery-world.ts';
import { counts, MANY_FILES, git, world, load, junk, reads, index, ok } from './helpers/graph-size.ts';

after(() => { cleanupWorlds(); });

test('a workspace graph with 7,000 loose objects is packed by the next writing command, which says so; a hook never packs', MANY_FILES, () => {
  const w = world({ workspace: true }), twin = world(); // the twin is not its own repository: nothing commits or packs there
  junk(w.dir, 7000); junk(twin.dir, 7000);
  const hook = ok(w.run('maintain', 'refresh', '--quiet')); ok(twin.run('maintain', 'refresh', '--quiet'));
  assert.equal(hook.stderr, '');
  assert.equal(counts(w.dir).packs, 0, 'a hook has seconds: it commits and leaves the packing to a command that may take longer');
  const r = ok(load(w, 1)); ok(load(twin, 1));
  assert.match(r.stderr, /^plangraph: packing the graph repository \(7\d\d\d loose objects, 0 packs\): one batch now, the rest after the next commands that write$/m);
  const n = counts(w.dir);
  assert.ok(n.loose < 6700 && n.packs === 1, JSON.stringify(n));
  assert.equal(git(w.dir, 'fsck', '--full', '--strict', '--no-dangling'), '');
  assert.equal(git(w.dir, 'status', '--porcelain'), '', 'everything the command wrote is committed, and every committed file reads back');
  const a = index(w), b = index(twin);
  assert.ok(a.digest.length === 64 && a.fingerprint.length > 0);
  assert.deepEqual(a, b, 'the content digest, the fingerprint of the files and every row of the index are those of the project that was never packed');
  assert.equal(reads(w), reads(twin));
  assert.match(reads(w), /^0\nscheduled 6 of 6 tickets/, 'check passes');
  const again = ok(load(w, 2));
  assert.doesNotMatch(again.stderr, /packing/, 'under the limit: no packing, no line');
  assert.match(git(w.dir, 'log', '-1', '--format=%s'), /^plangraph: maintain schedule \(/);
});

test('a packing that fails is one warning: the command succeeds and its commit is made', MANY_FILES, () => {
  const w = world({ workspace: true });
  junk(w.dir, 7000);
  ok(w.run('maintain', 'refresh', '--quiet'));
  const id = git(w.dir, 'rev-parse', 'HEAD:attachments/n0.txt'), file = path.join(w.dir, '.git', 'objects', id.slice(0, 2), id.slice(2));
  fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'not an object'); // git cannot read this one, so it cannot pack the batch
  const r = ok(load(w, 1));
  assert.match(r.stderr, /^plangraph: packing the graph repository \(7\d\d\d loose objects, 0 packs\)/m);
  assert.match(r.stderr, /^warning: packing the graph repository failed \(nothing was lost; see `git -C <graph directory> fsck`\)$/m);
  assert.equal(counts(w.dir).packs, 0);
  assert.match(git(w.dir, 'log', '-1', '--format=%s'), /^plangraph: maintain schedule \(/);
  assert.equal(git(w.dir, 'status', '--porcelain'), '');
});
