// Task 18: the command audit polish. Real runs of bin/plangraph in mkdtemp git repos with an isolated plugin-data directory (nothing touches
// ~/.config/plangraph). One test per audit bullet: a hint where the answer was silent, an exit code that matches the summary, a usage line
// instead of "expected N arguments", a refusal instead of an internal error.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, PLANGRAPH_CARD: 'auto', PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data'), XDG_CONFIG_HOME: path.join(cwd, '.xdg') } });
function repo(opts: { build?: boolean } = {}) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-polish-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: d });
  execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-qm', 'x'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  if (opts.build) { const r = run(d, ['maintain', 'build']); assert.equal(r.status, 0, r.stderr); }
  return d;
}

test('status --identities --propose with no plan people says how to add one', () => {
  const r = run(repo({ build: true }), ['status', '--identities', '--propose']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no plan people yet: plangraph record link person REF ID --name NAME/);
});

test('census with no census built says so and exits 1: nothing was computed', () => {
  const r = run(repo({ build: true }), ['census']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /no census built: run `?plangraph ingest census`?/);
});

test('maintain schedule without arguments prints its usage line, and explain names both arguments', () => {
  const d = repo({ build: true }), r = run(d, ['maintain', 'schedule']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: plangraph maintain schedule FILE PREV/);
  assert.doesNotMatch(r.stderr, /expected 2 arguments/);
  assert.match(run(d, ['explain', 'maintain', 'schedule']).stdout, /FILE PREV/);
});

test('try does not list --apply-plan in explain, and still refuses it by name', () => {
  const d = repo({ build: true }), e = run(d, ['explain', 'try']);
  assert.equal(e.status, 0);
  assert.doesNotMatch(e.stdout, /apply-plan/);
  assert.doesNotMatch(e.stdout, /--write/);
  const r = run(d, ['try', '--apply-plan']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /try only simulates; use record repair/);
});

test('ingest and docs without a subcommand print the subcommand list, not an argument count', () => {
  const d = repo({ build: true });
  const i = run(d, ['ingest']);
  assert.equal(i.status, 2);
  assert.match(i.stderr, /ingest needs a subcommand: git\|links\|docs\|requirements\|registers\|trace\|census\|history-reqs\|errata\|rules/);
  const o = run(d, ['docs']);
  assert.equal(o.status, 2);
  assert.match(o.stderr, /docs needs a subcommand: list \| check \| export ID/);
  assert.doesNotMatch(i.stderr + o.stderr, /expected at least/);
});

test('setup doctor exits 1 when the data format is behind the tool', () => {
  const d = repo();
  assert.equal(run(d, ['setup', 'doctor']).status, 0);
  fs.rmSync(path.join(d, '.plangraph', 'format.json'));
  const r = run(d, ['setup', 'doctor']);
  assert.match(r.stdout, /data format v0; tool supports v2/);
  assert.equal(r.status, 1);
});

test('a takeover that left steps failed exits 1 and names them', () => {
  const r = run(repo(), ['setup', 'takeover', '--skip', 'build']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /check: failed \(no index/);
  assert.match(r.stdout, /takeover: \d+ step\(s\) failed: check/);
});

test('a takeover while another run holds the store lock is refused (exit 4), not an internal error', async () => {
  const d = repo(), holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(path.join(d, '.plangraph', '.txn'), { recursive: true });
    fs.writeFileSync(path.join(d, '.plangraph', '.txn', 'lock'), JSON.stringify({ pid: holder.pid, token: 'x' }));
    const r = run(d, ['setup', 'takeover']);
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, new RegExp(`another plangraph run holds the lock \\(pid ${holder.pid}\\): wait for it`));
    assert.doesNotMatch(r.stderr, /internal error/);
  } finally { holder.kill(); }
});
