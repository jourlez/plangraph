// `plangraph --version` names the running build, so a session whose PATH still holds an older plugin version is told apart from the installed one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const run = (args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'bin/plangraph'), ...args], { encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });
const version = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

test('--version prints the package version and exits 0', () => {
  const r = run(['--version']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `plangraph ${version}\n`);
});

test('--version after a command is still an unknown option, not a version line', () => {
  const r = run(['status', '--version']);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /^plangraph \d/);
});
