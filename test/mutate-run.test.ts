// scripts/mutate-run.ts and scripts/mutate-reporter.ts: how the run of one mutant ends, on throwaway test files.
// Covered: the run stops at the first test that fails by itself, also when it sits in the second file while the first one still runs, and names it; a nested failure is
// named by the inner test; a test that ran past its own time limit, and a run past the limit, are `timeout` and never `killed`; a real failure after such a timeout still
// kills; a run that names no failed test is `error`, and so is a test file that does not load, exits or is killed by a signal, unless a test of it, or of another file, failed by itself; passing, skipped and todo tests leave the mutant alive; the limit follows the recorded times.
// NOT covered: the full mutation run (`npm run mutate`).
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kindOf, limitMs, runTests } from '../scripts/mutate-run.ts';
import type { Failure } from '../scripts/mutate-reporter.ts';

const HEAD = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n";
function dir(t: TestContext, files: Record<string, string>): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-mrun-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(d, f), HEAD + body);
  return d;
}
const SLOW = "test('slow', async () => { await sleep(60000); });\n";

// before Node 26.3.0 the runner holds the events of a later file back until the files before it have ended, so a failure there is seen only then
const [MAJOR = 0, MINOR = 0] = process.versions.node.split('.').map(Number);
const HELD_BACK = MAJOR === 26 && MINOR < 3 ? 'this Node reports the events of the files in file order' : false;

test('killed: stops at the first failing test, in whichever file, and names it', { skip: HELD_BACK }, async (t) => {
  const d = dir(t, { 'a.test.mjs': SLOW, 'b.test.mjs': "test('outer', async (t) => { await t.test('inner', () => { assert.equal(1, 2, 'one is not two'); }); });\n" });
  const r = await runTests(d, ['a.test.mjs', 'b.test.mjs'], 50000, d);
  assert.equal(r.verdict, 'killed');
  assert.deepEqual([r.by?.file, r.by?.name, r.by?.message], ['b.test.mjs', 'inner', 'one is not two']);
  assert.ok(r.ms < 40000, `${r.ms} ms: it did not wait for the slow file`);
});

test('timeout: the limit of the run, and a test past its own limit, are not kills; a real failure beside one is', async (t) => {
  const own = "test('own limit', { timeout: 100 }, async () => { await sleep(3000); });\n";
  const d = dir(t, { 'a.test.mjs': SLOW, 'b.test.mjs': own, 'c.test.mjs': `${own}test('real', () => { assert.fail('x'); });\n` });
  const a = await runTests(d, ['a.test.mjs'], 1500, d);
  assert.deepEqual([a.verdict, a.by], ['timeout', null]);
  const b = await runTests(d, ['b.test.mjs'], 50000, d);
  assert.deepEqual([b.verdict, b.by?.name], ['timeout', 'own limit']);
  const c = await runTests(d, ['c.test.mjs'], 50000, d);
  assert.deepEqual([c.verdict, c.by?.name], ['killed', 'real']);
});

test('survived: passing, skipped and todo tests; error: a run that names no failed test', async (t) => {
  const d = dir(t, { 'a.test.mjs': "test('ok', () => {});\ntest('skipped', { skip: true }, () => { throw new Error('no'); });\ntest('later', { todo: true }, () => { throw new Error('no'); });\n" });
  assert.equal((await runTests(d, ['a.test.mjs'], 50000, d)).verdict, 'survived');
  const e = await runTests(d, ['missing.test.mjs'], 50000, d);
  assert.equal(e.verdict, 'error');
  assert.equal(e.by, null);
});

test('error: a test file that does not load, exits, or whose process is killed proves nothing', async (t) => {
  const d = dir(t, {
    'load.test.mjs': "throw new Error('broken');\n", 'syntax.test.mjs': 'const x = ;\n', 'exit.test.mjs': "test('ok', () => {});\ntest('leaves', () => { process.exit(7); });\n",
    'signal.test.mjs': "test('ok', () => {});\ntest('dies', async () => { process.kill(process.pid, 'SIGKILL'); await sleep(60000); });\n",
  });
  const run = async (f: string) => { const r = await runTests(d, [f], 50000, d); return [r.verdict, r.by?.file, r.by?.exitCode, r.by?.signal]; };
  assert.deepEqual(await run('load.test.mjs'), ['error', 'load.test.mjs', 1, null]);
  assert.deepEqual(await run('syntax.test.mjs'), ['error', 'syntax.test.mjs', 1, null]);
  assert.deepEqual(await run('exit.test.mjs'), ['error', 'exit.test.mjs', 7, null]);
  if (process.platform !== 'win32') assert.deepEqual(await run('signal.test.mjs'), ['error', 'signal.test.mjs', null, 'SIGKILL']);
});

test('a crash beside a real failure: the failing test kills, in the same file or in another one', async (t) => {
  const real = "test('real', () => { assert.fail('x'); });\n";
  const d = dir(t, { 'a.test.mjs': "throw new Error('broken');\n", 'b.test.mjs': `test('wait', async () => { await sleep(1500); });\n${real}`, 'c.test.mjs': `${real}test('leaves', async () => { await sleep(200); process.exit(7); });\n` });
  const two = await runTests(d, ['a.test.mjs', 'b.test.mjs'], 50000, d), one = await runTests(d, ['c.test.mjs'], 50000, d);
  assert.deepEqual([two.verdict, two.by?.file, two.by?.name], ['killed', 'b.test.mjs', 'real']);
  assert.deepEqual([one.verdict, one.by?.file, one.by?.name], ['killed', 'c.test.mjs', 'real']);
});

test('kindOf and limitMs', () => {
  const f = (type: string, message = '', more: Partial<Failure> = {}) => kindOf({ file: 'f', name: 'n', type, message, exitCode: null, signal: null, ...more });
  assert.deepEqual([f('testCodeFailure'), f('hookFailed'), f('subtestsFailed'), f('testTimeoutFailure'), f('cancelledByParent', 'test did not finish before its parent and was cancelled')], ['fail', 'fail', 'echo', 'timeout', 'echo']);
  assert.equal(f('cancelledByParent', 'Promise resolution is still pending but the event loop has already resolved'), 'fail');
  assert.deepEqual([f('testCodeFailure', 'test failed', { exitCode: 1 }), f('testCodeFailure', 'test failed', { signal: 'SIGKILL' }), f('testCodeFailure', '', { name: 'f' }), f('subtestsFailed', '', { name: 'f', exitCode: 1 })], ['crash', 'crash', 'crash', 'echo']);
  assert.equal(limitMs(['a', 'new'], { a: 5 }), 180000);
  assert.equal(limitMs(['a', 'b'], { a: 100, b: 20 }), 360000);
});
