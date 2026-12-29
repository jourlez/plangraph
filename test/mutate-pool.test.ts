// Tests for scripts/mutate-pool.ts (the bounded worker pool `npm run mutate` uses to run its mutants in parallel) and the CLI surface of
// scripts/mutate.ts that does not need a full mutation run (--list, --jobs validation).
// Covered: results come back in input order whatever order the work finishes in; never more than `jobs` calls run at once; every item runs
// exactly once; each worker index is in [0, jobs) and one worker never runs two items at once (each worker owns one repository copy);
// an error stops new work and rejects; jobs is clamped to [1, items]; an empty list; `--jobs` rejects non-integers and values below 1.
// NOT covered: the full mutation run (`npm run mutate`, the CI mutation job, runs every mutant and must kill all of them).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultJobs, pool, parseJobs } from '../scripts/mutate-pool.ts';

const ROOT = path.join(import.meta.dirname, '..');
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('pool: results are in input order even when later items finish first', async () => {
  const delays = [40, 5, 30, 1, 20, 2, 10, 0];
  const done = ([] as number[]);
  const out = await pool(delays, 3, async (d, k) => { await tick(d); done.push(k); return `r${k}`; });
  assert.deepEqual(out, delays.map((_, k) => `r${k}`));
  assert.notDeepEqual(done, delays.map((_, k) => k), 'the work really finished out of order');
});

test('pool: at most `jobs` calls run at once, each item exactly once, one item per worker at a time', async () => {
  for (const jobs of [1, 2, 4, 7]) {
    let live = 0, peak = 0;
    const seen = ([] as number[]);
    const busy = new Set();
    const items = Array.from({ length: 23 }, (_, k) => k);
    await pool(items, jobs, async (x, k, w) => {
      assert.equal(x, k);
      assert.ok(Number.isInteger(w) && w >= 0 && w < jobs, `worker ${w} out of range for jobs ${jobs}`);
      assert.ok(!busy.has(w), `worker ${w} ran two items at once`);
      busy.add(w); live++; peak = Math.max(peak, live);
      await tick((k * 7) % 5);
      live--; busy.delete(w); seen.push(k);
    });
    assert.deepEqual([...seen].sort((a, b) => a - b), items, `jobs ${jobs}: every item once`);
    assert.equal(peak, Math.min(jobs, items.length), `jobs ${jobs}: peak concurrency`);
  }
});

test('pool: jobs is clamped to [1, items]; an empty list resolves to []', async () => {
  assert.deepEqual(await pool([], 4, async () => 1), []);
  let peak = 0, live = 0;
  await pool([1, 2], 50, async (_x, _k, w) => { assert.ok(w < 2); live++; peak = Math.max(peak, live); await tick(5); live--; });
  assert.equal(peak, 2);
  const ws = new Set();
  await pool([1, 2, 3], 0, async (_x, _k, w) => { ws.add(w); });
  assert.deepEqual([...ws], [0]);
});

test('pool: an error rejects and no new item starts after it', async () => {
  const started = ([] as number[]);
  await assert.rejects(pool(Array.from({ length: 20 }, (_, k) => k), 2, async (k) => {
    started.push(k);
    if (k === 3) throw new Error('boom');
    await tick(5);
  }), /boom/);
  await tick(50);
  assert.ok(started.length <= 5, `started after the error: ${started}`);
});

test('parseJobs: a positive integer, else the default; bad values throw', () => {
  assert.equal(parseJobs([], 3), 3);
  assert.equal(parseJobs(['--jobs', '2'], 3), 2);
  assert.equal(parseJobs(['--list', '--jobs', '1'], 4), 1);
  for (const bad of ['0', '-1', '1.5', 'x', '']) assert.throws(() => parseJobs(['--jobs', bad], 3), /--jobs/);
  assert.throws(() => parseJobs(['--jobs'], 3), /--jobs/);
});

test('defaultJobs: half the processors up to 16, never fewer than a small machine had; MUTATE_JOBS overrides', () => {
  assert.deepEqual([1, 2, 4, 8, 12, 32, 64].map((c) => defaultJobs(c, undefined)), [1, 2, 4, 4, 6, 16, 16]);
  assert.equal(defaultJobs(32, '5'), 5);
  assert.equal(defaultJobs(4, ''), 4);
  for (const bad of ['0', '-1', 'x', '1.5']) assert.throws(() => defaultJobs(4, bad), /MUTATE_JOBS/);
});

test('mutate.ts: --list prints one line per mutant and runs nothing; a bad --jobs exits 2 before copying anything', () => {
  const l = spawnSync(process.execPath, ['scripts/mutate.ts', '--list'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(l.status, 0);
  // a mutant whose text spans lines prints over several lines, so count the lines that start a mutant
  const rows = l.stdout.split('\n').filter((r) => /^(lib|src)\/[^:]+\.ts: .+ -> /.test(r));
  assert.ok(rows.length >= 60, `only ${rows.length} mutants listed`);
  const b = spawnSync(process.execPath, ['scripts/mutate.ts', '--jobs', '0'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(b.status, 2);
  assert.match(b.stderr, /--jobs/);
});

// ---- selecting mutants: --files and --shard ----
import { parseSelect, selectMutants } from '../scripts/mutate-pool.ts';

const M = (file: string, n: number, tests: string[]): [string, string, string, string[]] => [file, `from${n}`, `to${n}`, tests];
const MUTANTS = [M('lib/a.ts', 1, ['test/a.test.ts']), M('lib/a.ts', 2, ['test/a.test.ts']), M('lib/b.ts', 3, ['test/big.test.ts']), M('lib/c.ts', 4, ['test/c.test.ts']), M('lib/d.ts', 5, ['test/c.test.ts', 'test/a.test.ts']), M('lib/e.ts', 6, ['test/new.test.ts'])];
const TIMES = { 'test/a.test.ts': 2, 'test/big.test.ts': 100, 'test/c.test.ts': 5 };

test('selectMutants: --files keeps the mutants of those files, in order', () => {
  assert.deepEqual(selectMutants(MUTANTS, { files: ['lib/a.ts', 'lib/d.ts'] }).map((m) => m[1]), ['from1', 'from2', 'from5']);
  assert.deepEqual(selectMutants(MUTANTS, { files: ['lib/none.ts'] }), []);
  assert.equal(selectMutants(MUTANTS, {}).length, MUTANTS.length);
});

test('selectMutants: the shards are disjoint, together exactly the mutants of the full run, and balanced by test time', () => {
  for (const total of [2, 3, 4]) {
    const slices = Array.from({ length: total }, (_, i) => selectMutants(MUTANTS, { shard: { index: i + 1, total }, timings: TIMES }));
    const all = slices.flat().map((m) => m[1]).sort();
    assert.deepEqual(all, MUTANTS.map((m) => m[1]).sort(), `${total} shards cover each mutant once`);
    assert.deepEqual(slices.map((s) => s.map((m) => m[1])), slices.map((_, i) => selectMutants(MUTANTS, { shard: { index: i + 1, total }, timings: TIMES }).map((m) => m[1])), 'deterministic');
  }
  const heavy = selectMutants(MUTANTS, { shard: { index: 1, total: 2 }, timings: TIMES }).map((m) => m[1]);
  assert.deepEqual(heavy, ['from3'], 'the 100 s mutant sits alone against all the others (about 17 s)');
});

test('parseSelect: --files and --shard values are checked', () => {
  assert.deepEqual(parseSelect(['--files', 'lib/a.ts, lib/b.ts', '--shard', '2/3']), { files: ['lib/a.ts', 'lib/b.ts'], shard: { index: 2, total: 3 } });
  assert.deepEqual(parseSelect([]), { files: null, shard: null });
  for (const bad of [['--files'], ['--files', '--shard'], ['--shard', '0/2'], ['--shard', '3/2'], ['--shard', 'x'], ['--shard']]) assert.throws(() => parseSelect(bad), /--files|--shard/);
});
