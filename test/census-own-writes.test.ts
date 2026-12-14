// plangraph's own writes (a claim, a build, a record) never make the census stale: the graph directory and any .claude directory are not census input,
// and a stale census is a note, never a failure. `check` is what the pre-commit hook runs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-cow-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH as string, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, env, stdio: 'ignore' });
  git('init', '-q');
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), tk = (key: string) => ({ key, summary: `s ${key}`, epic: 'E', sp: 2, verdict: 'READY' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1'), tk('A-2')]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), '');
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl(['A-1', 'A-2'].map((key) => ({ version: 'current', key, owner: 'ana', sprint: 1 }))));
  adoptPlanDir(B);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export {};\n');
  git('add', '-A'); git('commit', '-qm', 'c');
  assert.equal(run('maintain', 'build').status, 0);
  assert.equal(run('ingest', 'census').status, 0);
  return { run, repo, git };
}

test('a claim and a rebuild after the census leave check at exit 0 with no CENSUS_STALE line', () => {
  const { run } = world();
  assert.equal(run('check').status, 0);
  assert.equal(run('flow', 'claim', 'A-2', '--by', 'Ana').status, 0);
  assert.equal(run('maintain', 'build').status, 0);
  const c = run('check');
  assert.equal(c.status, 0, c.stdout);
  assert.doesNotMatch(c.stdout, /CENSUS_STALE/);
  const q = run('check', '--quiet');
  assert.equal(q.status, 0);
  assert.equal(q.stdout, '', 'the pre-commit form prints nothing when the plan passes');
});

test('a file added outside the graph directory is still reported, as a note, exit 0; files under .claude are not input', () => {
  const { run, repo, git } = world();
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), '{}\n');
  assert.doesNotMatch(run('check').stdout, /CENSUS_STALE/, 'a .claude file is not census input');
  fs.writeFileSync(path.join(repo, 'later.js'), 'export {};\n');
  const c = run('check');
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /^CENSUS_STALE 1 new and 0 removed path\(s\)/m);
  git('rm', '-q', '-f', 'app.js');
  assert.match(run('check').stdout, /^CENSUS_STALE 1 new and 1 removed path\(s\)/m);
});

test('the census class counts line is printed only with -v', () => {
  const { run } = world();
  assert.doesNotMatch(run('check').stdout, /census: files no criterion/);
  assert.match(run('check', '-v').stdout, /^census: files no criterion, task or decision names: /m);
});
