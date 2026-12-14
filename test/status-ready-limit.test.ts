// status --ready lists every task that can start (flow next); the omitted line it prints names a flag status accepts.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '';
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-readylimit-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(n: number, tickets?: object[], name = 'r'): string {
  const d = path.join(BASE, name); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  fs.writeFileSync(path.join(d, '.plangraph/tickets.jsonl'), (tickets ?? Array.from({ length: n }, (_, i) => ({ key: `T-${i + 1}`, title: `task ${i + 1}`, points: 1 }))).map((t) => JSON.stringify(t)).join('\n') + '\n');
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('status --ready names --limit, and status --ready --limit N is accepted and honoured', () => {
  const d = project(60);
  const a = run(d, ['status', '--ready']);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /omitted 40, raise --limit/);
  const b = run(d, ['status', '--ready', '--limit', '30']);
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /omitted 30, raise --limit/);
  assert.equal(b.stdout.trim().split('\n').length, 31);
});

test('status --ready -v alone lifts the default 20-line cap (no --limit needed); an explicit --limit still wins', () => {
  const d = project(60, undefined, 'v');
  const a = run(d, ['status', '--ready', '-v']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout.trim().split('\n').length, 60, 'every ready task is listed');
  assert.doesNotMatch(a.stdout, /omitted/);
  const b = run(d, ['status', '--ready', '-v', '--limit', '30']);
  assert.equal(b.stdout.trim().split('\n').length, 31);
  assert.match(b.stdout, /omitted 30, raise --limit/);
});

test('ticket on a plan epic prints no size (an epic groups tasks and carries none); a task keeps its points', () => {
  const d = project(0, [{ key: 'sp:a', title: 'epic', sp: 0 }, { key: 'sp:a/1', title: 'task', sp: 3 }], 'e');
  const epic = run(d, ['ticket', 'sp:a']);
  assert.ok(!/0 SP/.test(epic.stdout), epic.stdout);
  assert.match(run(d, ['ticket', 'sp:a/1']).stdout, /3 SP/);
});
