// Tests for scripts/ci-tests.ts, which splits test/*.test.mjs and test/*.test.ts into the groups the parallel CI jobs run.
// Covered: the coverage and no-coverage groups are disjoint and together are every test file (no test is dropped from CI); the no-coverage
// group is exactly the measured list (a file joins it only by editing this test, after re-measuring that the coverage floors still hold
// without it); every listed file exists; the portable group is every test file but the solver one; a new test file lands in the coverage
// group by default; output is sorted, one file per line; an unknown group exits 2. Task 21A: the timing files (test/*-timing.test.*) are their
// own group and in no other; only timing files import the clocked helpers of test/helpers/perf.ts; no test file calls the retired budget().
// NOT covered: that the floors still hold on the coverage group (the CI unit job enforces them on every run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NO_COVERAGE, POSIX_ONLY, WINDOWS_SMOKE, groups, GROUP_NAMES, shardOf, windowsWeights } from '../scripts/ci-tests.ts';
import type { GroupName } from '../scripts/ci-tests.ts';

const ROOT = path.join(import.meta.dirname, '..');
const ls = (d: string) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /\.test\.(mjs|ts)$/.test(f)).map((f) => `${d}/${f}`);
const all = [...ls('test'), ...ls('test/differential')].sort();
const run = (args: string[]) => spawnSync(process.execPath, ['scripts/ci-tests.ts', ...args], { cwd: ROOT, encoding: 'utf8' });

test('coverage, no-coverage and timing groups partition every test file', () => {
  const g = groups(all);
  assert.deepEqual([...g.coverage, ...g.nocoverage, ...g.timing].sort(), all, 'every test file runs in exactly one of the three groups');
  assert.equal(new Set([...g.coverage, ...g.nocoverage, ...g.timing]).size, all.length, 'disjoint');
  assert.deepEqual([...g.nontiming, ...g.timing].sort(), all, 'nontiming is every file but the timing ones');
  assert.ok(g.coverage.length > all.length / 2);
});

test('the no-coverage group is exactly the measured list, and every entry exists', () => {
  // measured 2026-11-23: the coverage group alone gives lines 99.68, branches 96.04, functions 98.61, the same as the whole suite
  // (99.68 / 96.01 / 98.61): these files reach no lib/ or src/ line, branch or function that the coverage group does not
  // (evals-truth-1..4 hold the truth cross-check that was a test of evals-schema.test.ts, a file already outside the coverage group: the same code, split in four)
  assert.deepEqual([...NO_COVERAGE].sort(), [
    'test/evals-bashwrite.test.ts', 'test/evals-native.test.ts', 'test/evals-real.test.ts', 'test/evals-report.test.ts',
    'test/evals-runp.test.ts', 'test/evals-schema.test.ts', 'test/evals-truth-1.test.ts', 'test/evals-truth-2.test.ts', 'test/evals-truth-3.test.ts', 'test/evals-truth-4.test.ts',
    'test/icon.test.ts', 'test/solver.test.ts',
  ]);
  for (const f of NO_COVERAGE) assert.ok(all.includes(f), `stale entry: ${f}`);
});

test('portable is every test file but the solver one and the timing ones (the solver needs uv and runs on Linux only)', () => {
  assert.deepEqual(groups(all).portable, all.filter((f) => f !== 'test/solver.test.ts' && !f.endsWith('-timing.test.ts')));
});

test('timing tests are their own group and no other group contains them', () => {
  const g = groups(all), timing = all.filter((f) => /-timing\.test\.(mjs|ts)$/.test(f));
  assert.ok(timing.length >= 6, `timing files found: ${timing.length}`);
  assert.deepEqual(g.timing, timing);
  for (const name of ['coverage', 'nocoverage', 'portable', 'nontiming'] as const) for (const f of timing) assert.ok(!g[name].includes(f), `${f} is in ${name}`);
  assert.ok(!NO_COVERAGE.some((f) => timing.includes(f)));
  // a timing file is recognized by its name alone, in the top test directory only
  const x = groups(['test/a-timing.test.ts', 'test/a.test.ts', 'test/helpers/b-timing.test.ts']);
  assert.deepEqual(x.timing, ['test/a-timing.test.ts']); assert.deepEqual(x.coverage, ['test/a.test.ts', 'test/helpers/b-timing.test.ts']);
});

const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// this file and test/perf-helper.test.ts (the helper's own test, injected clock) name the helper without using a real clock
const SELF = ['test/ci-tests.test.ts', 'test/perf-helper.test.ts'];
const perfImporters = all.filter((f) => !SELF.includes(f) && /helpers\/perf\.ts/.test(read(f)));

test('every file that imports helpers/perf.ts is a -timing.test.ts file, except files that use only workScaling or builtinWork (deterministic, no clock)', () => {
  assert.ok(perfImporters.length >= 8, `perf importers: ${perfImporters.length}`);
  for (const f of perfImporters) {
    if (/-timing\.test\.(mjs|ts)$/.test(f)) continue;
    const code = read(f);
    assert.ok(!/(?<![A-Za-z])scaling\(|baselineMs|\bratio\(|\bfactor\(/.test(code), `${f} reads a clock through helpers/perf.ts: move it to a -timing.test.ts file`);
    assert.ok(/workScaling|builtinWork/.test(code), `${f} imports helpers/perf.ts but uses nothing from it`);
  }
});

test('timing files read no clock limit and never read node_modules (the slow job runs them without npm ci)', () => {
  for (const f of groups(all).timing) {
    const code = read(f);
    assert.ok(!code.includes('node_modules'), `${f} reads node_modules`);
    assert.ok(!/budget\(/.test(code), `${f} uses an absolute budget`);
  }
});

test('no test file calls budget() from helpers/perf.ts (absolute millisecond bounds are retired)', () => {
  const perf = read('test/helpers/perf.ts');
  assert.ok(!/export (function|const) (budget|baselineMs|ratio)\b/.test(perf), 'helpers/perf.ts exports no absolute-bound helper');
  for (const f of all) {
    const code = read(f);
    if (SELF.includes(f) || !/helpers\/perf/.test(code)) continue;
    assert.ok(!/\bbudget\b/.test(code.replace(/\/\/.*$/gm, '')), `${f} uses budget from helpers/perf.ts`);
  }
});

test('a new test file lands in the coverage group by default', () => {
  const g = groups([...all, 'test/zz-new.test.mjs']);
  assert.ok(g.coverage.includes('test/zz-new.test.mjs'));
  assert.ok(g.portable.includes('test/zz-new.test.mjs'));
  assert.ok(!g.nocoverage.includes('test/zz-new.test.mjs'));
});

test('windows is the portable group minus the listed POSIX-only files, each of which exists and has a reason', () => {
  assert.deepEqual(groups(all).windows, groups(all).portable.filter((f) => !Object.hasOwn(POSIX_ONLY, f)));
  for (const [f, why] of Object.entries(POSIX_ONLY)) { assert.ok(all.includes(f), `${f} exists`); assert.ok(why.length > 20, `${f} has a reason`); assert.ok(groups(all).portable.includes(f), `${f} stays in the portable group`); }
});

test('windows-smoke is the listed platform-specific files that exist, none of them POSIX-only, all inside the windows group', () => {
  const g = groups(all);
  assert.deepEqual(g['windows-smoke'], WINDOWS_SMOKE.filter((f) => all.includes(f)).sort());
  assert.deepEqual(WINDOWS_SMOKE.filter((f) => !all.includes(f)), [], 'every listed file exists');
  for (const f of g['windows-smoke']) assert.ok(g.windows.includes(f), `${f} is also in the full Windows group`);
  assert.ok(g['windows-smoke'].length >= 20 && g['windows-smoke'].length < g.windows.length / 3, 'a small subset');
});

test('CLI: prints a group one file per line, sorted; an unknown or missing group exits 2', () => {
  for (const name of GROUP_NAMES) {
    const r = run([name]);
    assert.equal(r.status, 0, r.stderr);
    const ls = r.stdout.trimEnd().split('\n');
    assert.deepEqual(ls, groups(all)[name as GroupName]); // as: name is one of the group names
    assert.deepEqual(ls, [...ls].sort());
  }
  for (const bad of [[], ['all'], ['coverage', 'extra']]) {
    const r = run(bad);
    assert.equal(r.status, 2, `args ${JSON.stringify(bad)}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /usage/);
  }
});

test('CI_SLOW=1 is set only in the serial slow group: found by content, run alone in npm run test:slow and in its own CI step, never in a parallel run', () => {
  const gated = all.filter((f) => !SELF.includes(f) && /process\.env\.CI_SLOW/.test(read(f)));
  assert.ok(gated.length >= 6, `files gated by CI_SLOW: ${gated.length}`);
  assert.deepEqual(groups(all).slow, gated, 'the slow group is exactly the files that read the CI_SLOW variable');
  assert.deepEqual(groups(['test/a.test.ts', 'test/b.test.ts'], (f) => (f === 'test/b.test.ts' ? 'x = process.env' + '.CI_SLOW' : '')).slow, ['test/b.test.ts'], 'found by content, not by a list');
  const ci = read('.github/workflows/ci.yml'), pkg = JSON.parse(read('package.json')).scripts as Record<string, string>;
  assert.match(ci, /files=\$\(node scripts\/ci-tests\.ts slow\)\n\s+test -n "\$files"\n(?:\s+#.*\n)?\s+CI_SLOW=1 node --test --test-concurrency=1 \$files/, 'the slow job has its own CI_SLOW step');
  assert.equal((ci.match(/CI_SLOW/g) ?? []).length, 3, 'CI_SLOW appears only in the slow step (its name, its comment-free command and its description)');
  assert.equal(pkg['test:slow'], 'CI_SLOW=1 node --test --test-concurrency=1 $(node scripts/ci-tests.ts slow)');
  assert.match(pkg.validate ?? '', /npm run test:coverage && npm run test:slow && npm run assure/);
  assert.ok(!/CI_SLOW/.test(`${pkg.test}${read('scripts/test-coverage.ts').replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')}`), 'the parallel runs never set CI_SLOW');
});

// ---------------------------------------------------------------------------------------------------------------- duration-balanced shards
const timings = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'test-timings.json'), 'utf8')) as Record<string, number>;

test('shards partition the files: every file in exactly one shard, whatever the shard count', () => {
  const files = groups(all).portable;
  for (const n of [1, 2, 3, 4, 7]) {
    const shards = Array.from({ length: n }, (_, i) => shardOf(files, timings, i + 1, n));
    assert.deepEqual(shards.flat().sort(), [...files].sort(), `${n} shards cover every file once`);
    for (const sh of shards) assert.deepEqual(sh, [...sh].sort(), 'each shard is sorted');
  }
});

test('shards are balanced by recorded duration, within the length of the longest file', () => {
  const files = groups(all).portable, w = (f: string) => timings[f] ?? 1;
  for (const n of [2, 3, 4]) {
    const loads = Array.from({ length: n }, (_, i) => shardOf(files, timings, i + 1, n).reduce((a, f) => a + w(f), 0));
    const longest = Math.max(...files.map(w));
    assert.ok(Math.max(...loads) - Math.min(...loads) <= longest, `${n} shards: loads ${loads.join(', ')} differ by at most the longest file (${longest})`);
  }
});

test('a file with no recorded time weighs the median and is placed, never dropped', () => {
  const t = { 'a.test.ts': 10, 'b.test.ts': 10, 'c.test.ts': 10 };
  const shards = [1, 2].map((i) => shardOf(['a.test.ts', 'b.test.ts', 'c.test.ts', 'new.test.ts'], t, i, 2));
  assert.deepEqual(shards.flat().sort(), ['a.test.ts', 'b.test.ts', 'c.test.ts', 'new.test.ts']);
  assert.deepEqual(shards.map((s) => s.length), [2, 2], 'the new file counts as a 10-second file, so the two shards hold two files each');
  assert.deepEqual(shardOf([], t, 1, 2), [], 'no files, an empty shard');
  assert.deepEqual(shardOf(['x.test.ts'], {}, 1, 1), ['x.test.ts'], 'no timings at all');
});

test('the shards are the same on every call, and a bad shard is refused', () => {
  const files = groups(all).portable;
  assert.deepEqual(shardOf(files, timings, 2, 3), shardOf([...files].reverse(), timings, 2, 3), 'the order the files arrive in does not matter');
  for (const [i, n] of [[0, 2], [3, 2], [1, 0], [1.5, 2], [1, 2.5]] as const) assert.throws(() => shardOf(files, timings, i, n), RangeError, `${i}/${n}`);
});

test('the command line: --shard I/N prints that shard, and a malformed or out-of-range shard exits 2', () => {
  const lines = (r: ReturnType<typeof run>) => r.stdout.split('\n').filter(Boolean);
  const two = [1, 2].map((i) => lines(run(['portable', '--shard', `${i}/2`])));
  assert.deepEqual(two.flat().sort(), lines(run(['portable'])).sort(), 'the two shards are the portable group');
  for (const bad of [['portable', '--shard', '3/2'], ['portable', '--shard', 'x'], ['portable', '--shard'], ['--shard', '1/2']]) assert.equal(run(bad).status, 2, bad.join(' '));
});

test('the timings file is a map from existing test files to positive whole seconds, and covers most of the suite', () => {
  const entries = Object.entries(timings);
  assert.ok(entries.length > 400);
  for (const [f, sec] of entries) { assert.ok(Number.isInteger(sec) && sec >= 0, `${f}: ${sec}`); assert.ok(/^test\/.+\.test\.(mjs|ts)$/.test(f), f); }
  // a new file must not block its own first run, so a few may be missing; an entry for a file that is gone is always a mistake
  const missing = all.filter((f) => !(f in timings)), stale = entries.map(([f]) => f).filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.ok(missing.length <= all.length * 0.05, `run: node scripts/refresh-timings.ts <run id of a green ci run>\n${missing.join('\n')}`);
  assert.deepEqual(stale, [], 'run: node scripts/refresh-timings.ts <run id of a green ci run>');
});

test('shardOf with a per-file overhead balances file counts as well as recorded time', () => {
  const files = [...Array.from({ length: 12 }, (_, i) => `test/small${i}.test.ts`), 'test/big1.test.ts', 'test/big2.test.ts'];
  const timings: Record<string, number> = { 'test/big1.test.ts': 100, 'test/big2.test.ts': 100 };
  for (const f of files.slice(0, 12)) timings[f] = 1;
  const load = (n: number, oh: number) => shardOf(files, timings, n, 2, oh).reduce((s, f) => s + (timings[f] ?? 0) + oh, 0);
  assert.equal(shardOf(files, timings, 1, 2).length + shardOf(files, timings, 2, 2).length, files.length, 'every file lands in exactly one shard');
  assert.ok(Math.abs(load(1, 50) - load(2, 50)) <= 50, 'balanced under the overhead');
  assert.deepEqual(shardOf(files, timings, 1, 2, 50), shardOf(files, timings, 1, 2, 50), 'deterministic');
  const skew = ['test/huge.test.ts', ...Array.from({ length: 20 }, (_, i) => `test/t${i}.test.ts`)], st: Record<string, number> = { 'test/huge.test.ts': 1000 };
  for (const f of skew.slice(1)) st[f] = 1;
  const counts = (oh: number) => [shardOf(skew, st, 1, 2, oh).length, shardOf(skew, st, 2, 2, oh).length].sort((x, y) => x - y);
  assert.deepEqual(counts(0), [1, 20], 'by recorded time alone one shard takes the huge file, the other all the tiny ones');
  assert.ok((counts(100)[0] as number) > 5, 'with a per-file overhead the huge file shares its shard with tiny ones');
});

test('windows weights: without usable Windows timings nothing changes; with them, missing files are scaled and the overhead follows the ratio', () => {
  const linux = { a: 10, b: 20, c: 30, d: 40 }, files = ['a', 'b', 'c', 'd', 'new'];
  for (const bad of [null, undefined, 'x', 7, {}, { a: 20 }, { a: 'x', b: -1, c: 0, d: Number.NaN }, { x: 1, y: 2, z: 3 }]) {
    assert.deepEqual(windowsWeights(files, linux, bad, 50), { timings: linux, overhead: 50 }, JSON.stringify(bad));
  }
  assert.deepEqual(windowsWeights(files, linux, { a: 20, b: 40, c: 60 }, 50), { timings: { a: 20, b: 40, c: 60, d: 80 }, overhead: 100 });
  // whatever the weights, every file is still in exactly one shard
  const w = windowsWeights(files, linux, { a: 1, b: 900, new: 3 }, 50);
  assert.deepEqual([1, 2, 3].flatMap((i) => shardOf(files, w.timings, i, 3, w.overhead)).sort(), files);
});
