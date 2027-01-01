// `node src/cli.ts` is a supported way to run a command (the launcher goes through src/entry.js). A command whose modules import cli.ts back must still finish.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

test('ingest source run through src/cli.ts directly ends with its own exit code', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-cli-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run('setup', 'init').status, 0);
  const r = run('ingest', 'source', 'docs');
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});
