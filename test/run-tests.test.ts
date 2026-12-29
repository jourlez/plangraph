// scripts/run-tests.ts, the runner behind `npm test`.
// Covered: the longest recorded file starts first and no file is lost; exit 0 only when every test passed (a failing test, a file that cannot load, a missing file and an
// empty list are not 0); --serial runs one file at a time.
// NOT covered: the choice of the groups (test/ci-tests.test.ts).
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { longestFirst } from '../scripts/run-tests.ts';

const ROOT = path.join(import.meta.dirname, '..');
const { NODE_TEST_CONTEXT: _context, ...ENV } = process.env; // set inside a test: the child run would report to this one
function files(t: TestContext, bodies: Record<string, string>): (name: string) => string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-runtests-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  for (const [f, body] of Object.entries(bodies)) fs.writeFileSync(path.join(d, f), `import test from 'node:test';\n${body}\n`);
  return (name) => path.join(d, name);
}
const runner = (...args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/run-tests.ts'), ...args], { encoding: 'utf8', env: ENV });

test('longestFirst: recorded seconds, longest first; a file with no record leads; every file stays', () => {
  assert.deepEqual(longestFirst(['a', 'b', 'new', 'c', 'd'], { a: 1, b: 9, c: 5, d: 5 }), ['new', 'b', 'c', 'd', 'a']);
  assert.deepEqual(longestFirst([], {}), []);
});

test('run-tests: exit 0 only when every test of every file passed', (t) => {
  const f = files(t, { 'ok.test.mjs': "test('fine', () => {});\ntest('later', { todo: true }, () => { throw new Error('x'); });", 'bad.test.mjs': "test('breaks', () => { throw new Error('x'); });", 'load.test.mjs': "throw new Error('no load');" });
  const ok = runner(f('ok.test.mjs'));
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /✔ fine/);
  const bad = runner(f('ok.test.mjs'), f('bad.test.mjs'));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /✖ breaks/);
  assert.equal(runner(f('load.test.mjs')).status, 1);
  for (const args of [[], [f('ok.test.mjs'), f('missing.test.mjs')], ['--nope'], ['nogroup']]) { const r = runner(...args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, /usage/); }
});

test('run-tests --serial: one file at a time', (t) => {
  const body = (n: string) => `import fs from 'node:fs';\ntest('${n}', async () => { const f = new URL('./log', import.meta.url); fs.appendFileSync(f, 'in '); await new Promise((r) => setTimeout(r, 150)); fs.appendFileSync(f, 'out '); });`;
  const f = files(t, { 'a.test.mjs': body('a'), 'b.test.mjs': body('b'), 'c.test.mjs': body('c') });
  assert.equal(runner('--serial', f('a.test.mjs'), f('b.test.mjs'), f('c.test.mjs')).status, 0);
  assert.equal(fs.readFileSync(f('log'), 'utf8'), 'in out in out in out ');
});
