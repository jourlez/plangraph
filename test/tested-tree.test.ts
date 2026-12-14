// scripts/tested-tree.ts: a tree the related tests passed on is recorded once and found again, so pre-push does not repeat the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const script = path.resolve(import.meta.dirname, '../scripts/tested-tree.ts');
test('mark records the index tree, check finds it for HEAD, and a changed file is not recorded', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tested-')));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (...a: string[]) => { const r = spawnSync('git', a, { cwd: d, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const t = (m: string) => spawnSync('node', [script, m], { cwd: d, env, encoding: 'utf8' });
  try {
    g('init', '-q'); fs.writeFileSync(path.join(d, 'a'), '1'); g('add', 'a');
    assert.equal(t('mark').status, 0);
    g('commit', '-q', '-m', 'one');
    assert.equal(t('check').status, 0, 'HEAD holds the recorded tree');
    fs.writeFileSync(path.join(d, 'a'), '2'); g('commit', '-q', '-am', 'two');
    assert.equal(t('check').status, 1, 'a changed tree is not recorded');
    assert.equal(t('nope').status, 2);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
