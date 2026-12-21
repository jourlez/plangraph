// scripts/bench-commands.ts: the command timing table. The numbers are machine dependent and are not asserted; the shape and the refusals are.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorld } from './helpers/world.ts';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/bench-commands.ts');
const bench = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', timeout: 120000 });

test('prints one row per command with a median, a fastest and a slowest time', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, jira_status: 'To Do' }, { key: 'sp:w/2', sp: 2, jira_status: 'To Do' }] });
  const r = bench('--dir', w.dir, '--runs', '1', '--cmd', 'status', '--cmd', 'check');
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], '| command | median ms | fastest | slowest |');
  assert.equal(lines.length, 4);
  assert.match(lines[2] as string, /^\| status \| \d+ \| \d+ \| \d+ \|$/);
  assert.match(lines[3] as string, /^\| check \| \d+ \| \d+ \| \d+ \|$/);
});

test('refuses a bad option, a bad run count and an empty directory name', () => {
  for (const a of [['--nope'], ['--runs', '0'], ['--runs', 'x'], ['--runs', '51'], ['--dir', '']]) assert.equal(bench(...a).status, 2, a.join(' '));
});
