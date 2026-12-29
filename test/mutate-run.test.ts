// scripts/mutate-run.ts and scripts/mutate-reporter.ts: how the run of one mutant ends, on throwaway test files.
// Covered: the run stops at the first test that fails by itself, also when it sits in the second file while the first one still runs, and names it; a nested failure is
// named by the inner test; a test that ran past its own time limit, and a run past the limit, are `timeout` and never `killed`; a real failure after such a timeout still
// kills; a run that names no failed test is `error`; passing, skipped and todo tests leave the mutant alive; the limit follows the recorded times.
// NOT covered: the full mutation run (`npm run mutate`).
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kindOf, limitMs, runTests } from '../scripts/mutate-run.ts';

const HEAD = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n";
function dir(t: TestContext, files: Record<string, string>): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-mrun-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(d, f), HEAD + body);
  return d;
}
const SLOW = "test('slow', async () => { await sleep(60000); });\n";

test('killed: stops at the first failing test, in whichever file, and names it', async (t) => {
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

test('a file that cannot load is killed by the file itself', async (t) => {
  const d = dir(t, { 'a.test.mjs': "throw new Error('broken');\n" });
  const r = await runTests(d, ['a.test.mjs'], 50000, d);
  assert.deepEqual([r.verdict, r.by?.file, r.by?.name], ['killed', 'a.test.mjs', 'a.test.mjs']);
});

test('kindOf and limitMs', () => {
  const f = (type: string, message = '') => kindOf({ file: 'f', name: 'n', type, message });
  assert.deepEqual([f('testCodeFailure'), f('hookFailed'), f('subtestsFailed'), f('testTimeoutFailure'), f('cancelledByParent', 'test did not finish before its parent and was cancelled')], ['fail', 'fail', 'echo', 'timeout', 'echo']);
  assert.equal(f('cancelledByParent', 'Promise resolution is still pending but the event loop has already resolved'), 'fail');
  assert.equal(limitMs(['a', 'new'], { a: 5 }), 180000);
  assert.equal(limitMs(['a', 'b'], { a: 100, b: 20 }), 360000);
});
