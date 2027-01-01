// Tests for scripts/run-tests.ts, which starts the longest test files first. A test run is a gate, so what matters most is that it cannot pass when `node --test` would fail:
// a failing test, a test file that crashes or does not load, a failing hook, a time limit, a missing file and no file at all. Node flags reach the test processes.
// NOT covered: how much time the order saves (docs of the change), and Windows (the windows jobs run it on the whole suite).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { longestFirst } from '../scripts/run-tests.ts';

const RUNNER = path.join(import.meta.dirname, '..', 'scripts', 'run-tests.ts');
const T = "import {test, after} from 'node:test';\n";

function dir(t: TestContext, files: Record<string, string>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-run-tests-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(d, f), body);
  return d;
}
const run = (cwd: string, args: string[], flags: string[] = []) => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // set inside a test: the child would report to this run instead
  return spawnSync(process.execPath, [...flags, RUNNER, ...args], { cwd, env, encoding: 'utf8', timeout: 60000 });
};

test('longest first, files with no recorded time before all, ties by name', () => {
  assert.deepEqual(longestFirst(['a', 'b', 'c', 'n', 'm', 'd'], { a: 1, b: 9, c: 5, d: 5 }), ['m', 'n', 'b', 'c', 'd', 'a']);
});

test('a passing run exits 0, a todo failure included, and node flags reach the test processes', (t) => {
  const d = dir(t, { 'a.test.mjs': `${T}test('gc', () => { if (typeof gc !== 'function') throw new Error('flag lost'); }); test('later', { todo: true }, () => { throw new Error('x'); });\n` });
  const r = run(d, ['a.test.mjs'], ['--expose-gc']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pass 1/);
});

test('every way a run fails under `node --test` fails it here', (t) => {
  const d = dir(t, {
    'ok.test.mjs': `${T}test('ok', () => {});\n`,
    'fail.test.mjs': `${T}test('no', () => { throw new Error('no'); });\n`,
    'crash.test.mjs': 'process.exit(7);\n',
    'load.test.mjs': "throw new Error('broken');\n",
    'hook.test.mjs': `${T}after(() => { throw new Error('hook'); }); test('ok', () => {});\n`,
    'slow.test.mjs': `${T}test('slow', async () => { await new Promise((r) => setTimeout(r, 20000)); });\n`,
  });
  for (const f of ['fail', 'crash', 'load', 'hook', 'missing']) assert.equal(run(d, ['ok.test.mjs', `${f}.test.mjs`]).status, 1, f);
  assert.equal(run(d, ['slow.test.mjs'], ['--test-timeout=500']).status, 1, 'time limit');
});

test('no file is an error, never a search of the tree', (t) => {
  const d = dir(t, { 'a.test.mjs': `${T}test('ok', () => {});\n` });
  for (const args of [[], ['--timings', 'x.json'], ['--nope', 'a.test.mjs']]) assert.equal(run(d, args).status, 2, args.join(' '));
});

test('--timings writes the seconds of each file', (t) => {
  const d = dir(t, { 'a.test.mjs': `${T}test('ok', () => {});\n` });
  assert.equal(run(d, ['--timings', 'out.json', 'a.test.mjs']).status, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(d, 'out.json'), 'utf8'))), ['a.test.mjs']);
});
