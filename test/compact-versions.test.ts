// maintain compact --keep-versions: old schedule versions leave the disk only when git holds them.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('keep-versions removes committed old versions, keeps the current one, leaves uncommitted ones', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-cv-'))); tmps.push(d);
  const env = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env });
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/plangraph'), ...a], { cwd: d, env, encoding: 'utf8' });
  git('init', '-q');
  assert.equal(run('setup', 'init').status, 0);
  const s = path.join(d, '.plangraph/schedules'); fs.mkdirSync(s, { recursive: true });
  const names = [1, 2, 3, 4].map((n) => `v${n}-0000000${n}`);
  for (const n of names) fs.writeFileSync(path.join(s, `${n}.jsonl`), '{"k":"version"}\n');
  fs.writeFileSync(path.join(s, 'CURRENT'), 'v1-00000001\n');
  git('add', '-A'); git('commit', '-qm', 'plan');
  fs.writeFileSync(path.join(s, 'v5-00000005.jsonl'), '{}\n'); fs.writeFileSync(path.join(s, 'v2-00000002.jsonl'), '{"k":"edited"}\n');
  const r = run('maintain', 'compact', '--keep-versions', '2');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(s).filter((f) => f.endsWith('.jsonl')).sort(), ['v1-00000001.jsonl', 'v2-00000002.jsonl', 'v4-00000004.jsonl', 'v5-00000005.jsonl']);
  assert.match(r.stdout, /removed 1 old schedule version, .*1 not committed/);
});
