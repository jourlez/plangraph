// The 2.7.6 retest: a done by the wrong actor says to pass --by the holder, not --force. Fake data only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-rt277-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });
const repo = (): string => {
  const d = path.join(BASE, `r${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  fs.writeFileSync(path.join(d, '.plangraph/tickets.jsonl'), `${JSON.stringify({ key: 'T-1', sp: 1 })}\n`);
  fs.writeFileSync(path.join(d, '.plangraph/people.jsonl'), `${JSON.stringify({ id: 'ana', name: 'Ana', active: true })}\n`);
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
};

test('flow done by someone who does not hold the task says to pass --by the holder', () => {
  const d = repo();
  assert.equal(run(d, ['flow', 'claim', 'T-1', '--by', 'ana']).status, 0);
  assert.equal(run(d, ['flow', 'progress', 'T-1', '--to', 'in_progress', '--by', 'ana']).status, 0);
  const r = run(d, ['flow', 'done', 'T-1', '--evidence', 'test:ok', '--by', 'bob']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /held by ana; pass --by ana to move it as the holder, or --force to take it over/);
  assert.equal(run(d, ['flow', 'done', 'T-1', '--evidence', 'test:ok', '--by', 'ana']).status, 0);
});

test('flow done --force on a task nobody claimed says to claim it first', () => {
  const d = repo();
  const r = run(d, ['flow', 'done', 'T-1', '--evidence', 'test:ok', '--by', 'ana', '--force']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /claim it first: plangraph flow claim KEY --by WHO/);
});

test('--by "" is refused, not turned into the hashed git user', () => {
  const d = repo();
  const r = run(d, ['flow', 'claim', 'T-1', '--by', '']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--by is empty/);
});

test('maintain units --stale with nothing stale says nothing was selected', () => {
  const d = repo();
  const r = run(d, ['maintain', 'units', '--stale', '--out', path.join(d, 'units')]);
  assert.match(r.stdout + r.stderr, /0 tickets -> 0 units|Nothing was selected|no stamp|nothing/i);
});

test('ingest drop --dry-run reports the rows it would drop and writes nothing', () => {
  const d = repo();
  const row = { sys: 'jira:old', xid: 'ZZ-1', type: 'ticket', seen: '2026-12-01', fields: {}, links: [], fp: '0123456789abcdef' };
  fs.mkdirSync(path.join(d, '.plangraph/cache'), { recursive: true });
  fs.writeFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), `${JSON.stringify(row)}\n`);
  const before = fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8');
  const r = run(d, ['ingest', 'drop', '--sys', 'jira:old', '--dry-run']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /dry run: would drop 1 row\(s\) of jira:old/);
  assert.equal(fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8'), before);
});
