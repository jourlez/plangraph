// Automatic local commits (3.0 P1, spec 4.3): after a command that wrote, a workspace graph (its own nested .git) gets ONE commit in its own repository.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { made, run, tmp } from './helpers/cli-fixture.ts';
import { mintConsentToken, consentAction } from '../lib/consent/token.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...ISO }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const CFG = tmp(), env = { PLANGRAPH_CONFIG_DIR: CFG };
const log = (d: string): string[] => { try { return git(path.join(d, '.plangraph'), 'log', '--format=%s').split('\n').filter(Boolean); } catch { return []; } };
async function workspace(parent = false): Promise<string> {
  const d = tmp();
  if (parent) { git(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'f'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'base'); }
  const token = mintConsentToken(env, { binding: { action: consentAction('workspace', 'init'), cwd: fs.realpathSync.native(d) } });
  assert.equal((await run(d, ['setup', 'init', '--workspace', '--consent', token], env)).code, 0);
  return d;
}
const NODE = ['record', 'node', 'x-client.stakeholder', 'acme', '--set', 'name=Acme'];

test('setup init --workspace ends with one commit; a write adds exactly one; a repeat of it adds none', async () => {
  const d = await workspace();
  const first = log(d);
  assert.equal(first.length, 1);
  assert.match(first[0] as string, /^plangraph: setup init \(\d+ added, 0 changed, 0 gone\)$/);
  assert.equal((await run(d, NODE, env)).code, 0);
  assert.equal(log(d)[0], 'plangraph: record node (1 added, 0 changed, 0 gone)');
  assert.equal(log(d).length, 2);
  assert.equal((await run(d, NODE, env)).code, 0);
  assert.equal(log(d).length, 2, 'nothing changed: no commit');
  assert.equal((await run(d, [...NODE.slice(0, 5), 'name=Acme Inc'], env)).code, 0);
  assert.equal(log(d)[0], 'plangraph: record node (0 added, 1 changed, 0 gone)');
});

test('read commands, --dry-run and a disabled config make no commit', async () => {
  const d = await workspace();
  const n = log(d).length;
  await run(d, ['status'], env); await run(d, ['check'], env);
  await run(d, [...NODE, '--dry-run'], env);
  assert.equal(log(d).length, n);
  const cfg = path.join(d, '.plangraph', 'config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(cfg, `${JSON.stringify({ ...c, workspace: { autocommit: false } }, null, 2)}\n`);
  assert.equal((await run(d, NODE, env)).code, 0);
  assert.equal(log(d).length, n, 'workspace.autocommit false: the change stays uncommitted');
  assert.match(git(path.join(d, '.plangraph'), 'status', '--porcelain'), /nodes\//);
});

test('a normal graph (no nested .git) is never committed anywhere, and a workspace commit never lands in the parent repository', async () => {
  const plain = tmp(); git(plain, 'init', '-q'); fs.writeFileSync(path.join(plain, 'f'), 'x\n'); git(plain, 'add', '-A'); git(plain, 'commit', '-qm', 'base');
  assert.equal((await run(plain, ['setup', 'init'], env)).code, 0);
  assert.equal((await run(plain, NODE, env)).code, 0);
  assert.equal(git(plain, 'log', '--format=%s'), 'base');
  const d = await workspace(true), before = git(d, 'rev-parse', 'HEAD');
  assert.equal((await run(d, NODE, env)).code, 0);
  assert.equal(git(d, 'rev-parse', 'HEAD'), before);
  assert.equal(git(d, 'status', '--porcelain'), '');
});

test('a failing command is not committed and the exit code stays the command\'s', async () => {
  const d = await workspace(), n = log(d).length;
  const r = await run(d, ['record', 'node', 'bad type', 'x'], env);
  assert.notEqual(r.code, 0);
  assert.equal(log(d).length, n);
});
