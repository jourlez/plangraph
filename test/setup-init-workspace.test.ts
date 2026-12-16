// plangraph setup init --workspace (3.0 P1, spec 4.2): the graph becomes its own private git repository; the parent repository, when there is one, only
// gets a local exclude line and stays clean. It runs `git init`, so it is behind the consent gate.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { made, run, tmp } from './helpers/cli-fixture.ts';
import { mintConsentToken, consentAction } from '../lib/consent/token.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...ISO }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const CFG = tmp();
/** a one-time token for `setup init --workspace` in `cwd` (the dialog's job inside Claude Code) */
const token = (cwd: string): string => mintConsentToken({ PLANGRAPH_CONFIG_DIR: CFG }, { binding: { action: consentAction('workspace', 'init'), cwd: fs.realpathSync.native(cwd) } });
const env = { PLANGRAPH_CONFIG_DIR: CFG };
const initWs = (cwd: string, ...extra: string[]) => run(cwd, ['setup', 'init', '--workspace', '--consent', token(cwd), ...extra], env);

test('without a consent token (no terminal, outside Claude Code) it refuses and writes nothing', async () => {
  const d = tmp();
  const r = await run(d, ['setup', 'init', '--workspace'], env);
  assert.equal(r.code, 2, out(r));
  assert.match(out(r), /needs an interactive terminal on stdin or a consent token/);
  assert.equal(fs.existsSync(path.join(d, '.plangraph')), false);
});

test('a plain folder: .plangraph is its own repository with the derived-file ignore lines, and the root gets no .git', async () => {
  const d = tmp();
  const r = await initWs(d);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /created the graph repository/);
  assert.match(out(r), /not a git repository: nothing to exclude/);
  const g = path.join(d, '.plangraph');
  assert.ok(fs.statSync(path.join(g, '.git')).isDirectory());
  assert.equal(fs.existsSync(path.join(d, '.git')), false);
  const ign = fs.readFileSync(path.join(g, '.gitignore'), 'utf8').split('\n');
  for (const l of ['cache/', 'plangraph.sqlite*', '.txn/']) assert.ok(ign.includes(l), l);
  assert.equal(fs.existsSync(path.join(d, '.gitignore')), false, 'a workspace init writes no file at the root');
});

test('under a git repository: the parent only gets a local exclude line and stays clean; a second run needs no token and changes nothing', async () => {
  const d = tmp(); git(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'f.txt'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'base');
  const r = await initWs(d);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /added \/\.plangraph\/ to \.git\/info\/exclude/);
  assert.equal(git(d, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(d, '.gitignore')), false);
  const before = fs.readFileSync(path.join(d, '.git/info/exclude'), 'utf8');
  const again = await run(d, ['setup', 'init', '--workspace'], env);
  assert.equal(again.code, 0, out(again));
  assert.match(out(again), /already there/);
  assert.equal(fs.readFileSync(path.join(d, '.git/info/exclude'), 'utf8'), before);
  assert.equal(git(d, 'status', '--porcelain'), '');
});

test('a .git file at the root is left alone and said so', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, '.git'), 'gitdir: /elsewhere\n');
  const r = await initWs(d);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /could not add \/\.plangraph\/ to \.git\/info\/exclude/);
  assert.equal(fs.readFileSync(path.join(d, '.git'), 'utf8'), 'gitdir: /elsewhere\n');
});

test('usage errors: --consent without --workspace, --dir with --workspace', async () => {
  const d = tmp();
  const a = await run(d, ['setup', 'init', '--consent', 'x'], env);
  assert.equal(a.code, 2); assert.match(out(a), /--consent belongs to --workspace/);
  const b = await run(d, ['setup', 'init', '--workspace', '--dir', 'elsewhere', '--consent', token(d)], env);
  assert.equal(b.code, 2); assert.match(out(b), /default graph directory/);
  assert.equal(fs.existsSync(path.join(d, 'elsewhere')), false);
});

test('plain setup init (no --workspace) never starts git', async () => {
  const d = tmp();
  assert.equal((await run(d, ['setup', 'init'], env)).code, 0);
  assert.equal(fs.existsSync(path.join(d, '.plangraph', '.git')), false);
  void os;
});
