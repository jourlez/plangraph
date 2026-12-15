// The 2.7.5 retest on a real project: a group word with no subcommand says what follows it, `record link person` says when its two arguments are in the
// wrong order, and a flow write with no --by says what the hashed actor is. Fake data only.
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
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-rt276-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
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

test('a group word alone, or with --help, lists its subcommands instead of "unknown command"', () => {
  const d = repo();
  for (const argv of [['record'], ['record', '--help'], ['explain', 'record']]) {
    const r = run(d, argv), text = r.stdout + r.stderr;
    assert.ok(!/unknown command/.test(text), `${argv.join(' ')}: ${text}`);
    assert.match(text, /history/); assert.match(text, /link person/);
  }
  assert.equal(run(d, ['record']).status, 2);
  assert.equal(run(d, ['explain', 'record']).status, 0);
});

test('record link person with its arguments swapped says the order is wrong', () => {
  const d = repo();
  const swapped = run(d, ['record', 'link', 'person', 'ana', 'Ana Smith']);
  assert.equal(swapped.status, 2); assert.match(swapped.stderr, /wrong order: ana is a person of the plan and Ana Smith is not; the order is REF .* then PERSON: plangraph record link person Ana Smith ana/);
  const unknown = run(d, ['record', 'link', 'person', 'Zed', 'nobody']);
  assert.match(unknown.stderr, /unknown person nobody:.*the order is REF PERSON/);
  assert.equal(run(d, ['record', 'link', 'person', 'Ana Smith', 'ana']).status, 0);
});

test('a flow write with no --by names what the hashed actor is; with --by it stays quiet', () => {
  const d = repo();
  const a = run(d, ['flow', 'claim', 'T-1']);
  assert.equal(a.status, 0, a.stderr); assert.match(a.stdout, /by u[0-9a-f]{8}\b/); assert.match(a.stdout, /is a hash of your git user\.name.*pass --by PERSON/);
  const b = run(d, ['flow', 'progress', 'T-1', '--to', 'review', '--by', 'ana', '--force']);
  assert.ok(!/hash of your git user/.test(b.stdout), b.stdout);
});
