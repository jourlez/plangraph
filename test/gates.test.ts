// scripts/gates.ts, every local gate in one command.
// Covered: the RAM disk is used only when it is a tmpfs with room, and is handed over empty and private; the list of gates; a bad argument runs nothing.
// NOT covered: a whole run of the gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GATES, NEED, ramDir } from '../scripts/gates.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('gates: the RAM disk is optional: only a tmpfs with room, enough memory and programs that run', () => {
  const none = ramDir(os.tmpdir(), 0);
  assert.equal(none.dir, null);
  assert.notEqual(none.why, '');
  assert.equal(ramDir('/nonexistent-ram-disk', Infinity).dir, null);
  const r = ramDir('/dev/shm', Infinity, { disk: 0, memory: 0 });
  if (r.dir === null) { assert.notEqual(r.why, ''); return; } // no usable RAM disk on this machine: that is the fallback
  try { assert.deepEqual(fs.readdirSync(r.dir), []); assert.equal(fs.statSync(r.dir).mode & 0o777, 0o700); } finally { fs.rmSync(r.dir, { recursive: true }); }
  assert.match(ramDir('/dev/shm', Infinity, { disk: Infinity, memory: 0 }).why, /GB free/);
  assert.ok(NEED.disk > 2.2 * 1024 ** 3);
});

test('gates: the whole list, each an npm script', () => {
  assert.deepEqual(GATES, ['lint:check', 'typecheck', 'knip', 'test', 'assure', 'mutate']);
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  for (const s of GATES) assert.ok(scripts[s], s);
});

test('gates: a bad argument is refused before any gate starts', () => {
  for (const args of [['--quick'], ['--logs'], ['--logs', '--no-ram-disk']]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/gates.ts'), ...args], { encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [2, ''], args.join(' '));
    assert.match(r.stderr, /usage/);
  }
});
