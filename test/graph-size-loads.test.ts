// Twelve schedule loads over thousands of files: versions and loose objects stay bounded (test/graph-size.test.ts says the whole).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanupWorlds } from './helpers/delivery-world.ts';
import { counts, MANY_FILES, git, world, load, versions, junk, reads, index, ok } from './helpers/graph-size.ts';

after(() => { cleanupWorlds(); });

test('twelve schedule loads: the versions on disk and the loose objects stay under their bounds, and the plan reads as in a project that keeps everything', MANY_FILES, () => {
  const w = world({ workspace: true, keep: 3 }), twin = world({ keep: 0 });
  junk(w.dir, 7000);
  assert.equal(versions(w).length, 1, 'the version the project starts with');
  for (let v = 1; v <= 12; v++) {
    const r = ok(load(w, v)); ok(load(twin, v));
    const n = counts(w.dir);
    assert.ok(versions(w).length <= 4, `load ${v}: ${versions(w).length} version files (the current one and the 3 newest at most)`);
    assert.ok(n.loose < 6700 && n.packs <= 50, `load ${v}: ${JSON.stringify(n)}`);
    if (v >= 4) assert.equal(/^plangraph: removed 2 old schedule versions from disk \(git holds them; schedules\.keep_versions in config\.json sets how many stay\)$/m.test(r.stderr), v % 2 === 0, `load ${v}: ${r.stderr}`); // at 5 files the 2 oldest go
  }
  assert.equal(versions(twin).length, 13, 'keep_versions 0 keeps every version');
  assert.equal(versions(w).length, 3);
  assert.equal(reads(w), reads(twin), 'check, the version list, the changes and the current schedule are the same');
  assert.equal(index(w).rows, index(twin).rows, 'every row of the index is the same: nothing reads a version file that is not the current one');
  assert.equal(git(w.dir, 'fsck', '--full', '--strict', '--no-dangling'), '');
  assert.equal(git(w.dir, 'status', '--porcelain'), '');
  let onDisk = 0, inGit = 0; // every version the twin holds is here too, byte for byte: on disk, or in the commit that added it
  for (const f of versions(twin)) {
    const bytes = fs.readFileSync(path.join(twin.dir, 'schedules', f), 'utf8');
    if (fs.existsSync(path.join(w.dir, 'schedules', f))) { assert.equal(fs.readFileSync(path.join(w.dir, 'schedules', f), 'utf8'), bytes); onDisk++; continue; }
    const added = git(w.dir, 'log', '--diff-filter=A', '--format=%H', '--', `schedules/${f}`);
    assert.equal(execFileSync('git', ['show', `${added}:schedules/${f}`], { cwd: w.dir, encoding: 'utf8' }), bytes, f); inGit++;
  }
  assert.deepEqual([onDisk, inGit], [3, 10]);
});
