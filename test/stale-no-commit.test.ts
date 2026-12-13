// `check --stale` in a repository with no commit says so, instead of printing git's own error.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-nocommit-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const BIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
const env = { ...process.env, PLANGRAPH_AUTO: 'off', CI: '' };
const pg = (...a: string[]) => spawnSync('node', [BIN, ...a], { cwd: dir, env, encoding: 'utf8' });

test('check --stale with no commit names the problem and the two ways out', () => {
  spawnSync('git', ['init', '-q', '.'], { cwd: dir });
  assert.equal(pg('setup', 'init').status, 0);
  assert.equal(pg('maintain', 'build').status, 0);
  const r = pg('check', '--stale');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^error: this repository has no commit yet, so there is nothing to compare with$/m);
  assert.match(r.stderr, /commit once, or pass --ref REF/);
  assert.doesNotMatch(r.stderr, /Not a valid object name/);
});
