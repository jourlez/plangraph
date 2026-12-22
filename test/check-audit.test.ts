// check audit: a preview by default; --run names criteria that no test file and no commit message mentions. Synthetic data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });

test('audit previews, then lists the criteria with no evidence in tests or commits', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-audit-'))); tmps.push(d);
  const env = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env });
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/plangraph'), ...a], { cwd: d, env, encoding: 'utf8' });
  git('init', '-q');
  fs.mkdirSync(path.join(d, 'docs')); fs.mkdirSync(path.join(d, 'test'));
  fs.writeFileSync(path.join(d, 'docs/requirements.md'), '# Pay\n\n## Acceptance criteria\n\n- CA1: pays\n- CA2: refunds\n- CA3: logs\n');
  fs.writeFileSync(path.join(d, 'test/pay.test.js'), '// CA1\n');
  git('add', '-A'); git('commit', '-qm', 'CA2 refund path');
  assert.equal(run('setup', 'init').status, 0);
  assert.equal(run('ingest', 'requirements', 'docs/requirements.md').status, 0);
  assert.equal(run('maintain', 'build').status, 0);
  const preview = run('check', 'audit');
  assert.match(preview.stdout, /audit preview:/);
  const r = run('check', 'audit', '--run');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 of 3 criteria are named by no test file and no commit message/);
  assert.match(r.stdout, /CA3/);
});
