// scripts/compat-check.ts: the previous-release choice (highest vX.Y.Z tag below the version, pre-release tags ignored) and one real run of
// both directions against v2.3.4 on the fixtures (skipped where no tags exist, for example a tarball checkout or a shallow clone).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { freeze } from '../scripts/freeze-release.ts';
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

// The full run takes about 15 s: it runs where PLANGRAPH_COMPAT_FULL=1 (the compat-release CI job sets it; locally `PLANGRAPH_COMPAT_FULL=1 node
// --test test/compat-check.test.ts`, or `npm run compat`), so the unit, macOS and portable jobs do not repeat it.
const full = process.env.PLANGRAPH_COMPAT_FULL === '1';
const hasTag = full && spawnSync('git', ['rev-parse', '--verify', '--quiet', 'v2.3.4^{commit}'], { cwd: ROOT }).status === 0
  && spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() !== 'true';
test('both directions against v2.3.4 on the fixtures: exit 0, no BAD_SCHEMA, the store unchanged by the reader', { skip: hasTag ? false : full ? 'no v2.3.4 tag in this checkout' : 'set PLANGRAPH_COMPAT_FULL=1 to run it (the compat-release CI job does)' }, () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--tag', 'v2.3.4'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const out = r.stdout.trim().split('\n');
  assert.equal(out.filter((l) => / reads: ok \(\d+ commands\)$/.test(l)).length, 4, r.stdout);
  assert.match(out.at(-1) ?? '', /^compat with v2\.3\.4: ok \(\d+ commands, 2 projects, both directions\)$/);
});
const has211 = full && spawnSync('git', ['rev-parse', '--verify', '--quiet', 'v2.1.1^{commit}'], { cwd: ROOT }).status === 0;
test('a 2.1.1 reader keeps what 2.4.0 writes, `fp_reqs` stamps (also the empty ones) included, through its own record fingerprints', { skip: has211 ? false : 'set PLANGRAPH_COMPAT_FULL=1 in a checkout with the v2.1.1 tag' }, () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--tag', 'v2.1.1'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
  const ok = r.stdout.split('\n').filter((l) => /: \d+\.\d+\.\d+ writes, v2\.1\.1 reads: ok \(\d+ commands\)$/.test(l));
  assert.equal(ok.length, 2, r.stdout); // the other direction needs `ingest rules`, which 2.1.1 does not have
});
test('a previous release that drops a field the new release writes (fp_reqs) makes the check FAIL', { skip: hasTag ? false : 'set PLANGRAPH_COMPAT_FULL=1 in a checkout with the v2.3.4 tag' }, () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-bad-release-'));
  try {
    freeze(ROOT, 'v2.3.4', bad);
    const f = path.join(bad, 'lib', 'stale.ts'), t = fs.readFileSync(f, 'utf8'), at = 'const out: RefsRow = { ...r, plans: fp.plans';
    assert.ok(t.includes(at), 'the patch point exists in v2.3.4');
    fs.writeFileSync(f, t.replace(at, "const out: RefsRow = { ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'fp_reqs')), plans: fp.plans"));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--prev-dir', bad], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /reader record fingerprints \S+ lost what the store held:\n\s+ref key:\S+: field fp_reqs dropped/, r.stdout);
  } finally { fs.rmSync(bad, { recursive: true, force: true }); }
});

test('under CI a skip is a failure; locally it is exit 0', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts')], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true', GIT_DIR: path.join(os.tmpdir(), 'no-such-git-dir') } });
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^compat: FAILED under CI: not a git checkout/);
  const l = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts')], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', GIT_DIR: path.join(os.tmpdir(), 'no-such-git-dir') } });
  assert.equal(l.status, 0);
  assert.match(l.stdout, /^compat: skipped \(not a git checkout/);
});

test('a --prev-dir whose version cannot be read fails with a clear message, never a guessed version', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-no-version-'));
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--prev-dir', d], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /^compat: cannot read the version of /);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('a bad argument is a usage error', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compat-check.ts'), '--nope'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: node scripts\/compat-check\.ts/);
});
