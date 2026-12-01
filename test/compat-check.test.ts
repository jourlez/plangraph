// scripts/compat-check.ts: the previous-release choice (highest vX.Y.Z tag below the version, pre-release tags ignored) and one real run of
// both directions against v2.3.4 on the fixtures (skipped where no tags exist, for example a tarball checkout or a shallow clone).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { previousTag } from '../scripts/compat-check.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('previousTag: the highest release tag strictly below the version', () => {
  assert.equal(previousTag(['v2.1.0', 'v2.3.4', 'v2.3.3', 'v2.2.0'], '2.4.0'), 'v2.3.4');
  assert.equal(previousTag(['v2.3.4', 'v2.4.0', 'v2.10.0'], '2.4.0'), 'v2.3.4', 'the same version and a higher one are not previous; 2.10 is above 2.4');
  assert.equal(previousTag(['v2.3.9', 'v2.3.10'], '2.4.0'), 'v2.3.10', 'numeric, not text order');
  assert.equal(previousTag(['v1.9.9', 'v2.0.0'], '2.0.1'), 'v2.0.0');
});
test('previousTag: no tag below, pre-release and malformed tags ignored', () => {
  assert.equal(previousTag([], '2.4.0'), null);
  assert.equal(previousTag(['v2.4.0', 'v3.0.0'], '2.4.0'), null);
  assert.equal(previousTag(['v2.4.0-rc.1', 'v2.3.5-beta', 'release-2.3.0', '2.3.0', 'v2.3', ' v2.3.1 '], '2.4.0'), 'v2.3.1');
  assert.equal(previousTag(['v2.3.4'], 'not-a-version'), null);
});

const hasTag = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'v2.3.4^{commit}'], { cwd: ROOT }).status === 0
  && spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() !== 'true';
test('both directions against v2.3.4 on the fixtures: exit 0, no BAD_SCHEMA, the store unchanged by the reader', { skip: hasTag ? false : 'no v2.3.4 tag in this checkout' }, () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--tag', 'v2.3.4'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const out = r.stdout.trim().split('\n');
  assert.equal(out.filter((l) => / reads: ok \(\d+ commands\)$/.test(l)).length, 4, r.stdout);
  assert.match(out.at(-1) ?? '', /^compat with v2\.3\.4: ok \(\d+ commands, 2 projects, both directions\)$/);
});
test('a bad argument is a usage error', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--nope'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: node scripts\/compat-check\.ts/);
});
