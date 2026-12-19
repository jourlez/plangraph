// src/commands/migrate.ts: how `plangraph maintain migrate` words every report and refusal. The step registry is empty, so a child process runs the real command with
// lib/migrate/run.ts replaced (test/helpers/migrate-stub-*.ts) by a stub that answers a scenario.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph'), PRELOAD = pathToFileURL(path.join(import.meta.dirname, 'helpers/migrate-stub-register.ts')).href;
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const repo = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-report-')); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  spawnSync(process.execPath, [BRAIN, 'setup', 'init'], { cwd: d, env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(d, '.data') } });
  return d;
};
const D = repo();
const cli = (scenario: object, ...args: string[]) => spawnSync(process.execPath, ['--import', PRELOAD, BRAIN, 'maintain', 'migrate', ...args], { cwd: D, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(D, '.data'), PG_MIGRATE_STUB: JSON.stringify(scenario) } });
const step = (n: number, files: string[]) => ({ id: `step-${n}`, from: n, to: n + 1, summary: `summary ${n}`, files });
const report = (over: object) => ({ status: 'migrated', from: 4, to: 6, steps: [step(4, ['a.json']), step(5, [])], backup: null, skipped: [], indexNote: null, ...over });
const all = (r: { stdout: string; stderr: string }): string => r.stdout + r.stderr;

test('a migrated report names each step with its files, the backup and the index note', () => {
  const r = cli({ report: report({ backup: 'git commit abc1234', skipped: ['x.json'], indexNote: 'the index could not be rebuilt' }) });
  assert.equal(r.status, 0, all(r));
  assert.match(r.stdout, /migrated the graph from format 4 to 6 in 2 steps/);
  assert.match(r.stdout, /step 4 to 5 step-4: summary 4; rewrote 1 file\n {2}a\.json/);
  assert.match(r.stdout, /step 5 to 6 step-5: summary 5; rewrote 0 files/);
  assert.match(r.stdout, /skipped 1 file \(symlink or unreadable\): x\.json/);
  assert.match(r.stdout, /backup: git commit abc1234/);
  assert.match(r.stdout, /the index could not be rebuilt/);
});
test('a migrated report without an index note says the index was rebuilt; one step and one file are singular', () => {
  const r = cli({ report: report({ to: 5, steps: [step(4, ['a.json'])] }) });
  assert.match(r.stdout, /in 1 step\n/);
  assert.match(r.stdout, /index rebuilt; no file was deleted/);
});
test('a dry run says it writes nothing and uses the conditional verb; a long file list is cut after 20', () => {
  const files = Array.from({ length: 23 }, (_, i) => `f${i}.json`);
  const r = cli({ report: report({ status: 'dry-run', steps: [step(4, files)] }) }, '--dry-run');
  assert.match(r.stdout, /dry run: format 4 to 6 in 1 step; nothing is written/);
  assert.match(r.stdout, /would rewrite 23 files/);
  assert.match(r.stdout, /\.\.\. and 3 more/);
  assert.doesNotMatch(r.stdout, /index rebuilt/);
  assert.doesNotMatch(r.stdout, /f22\.json/);
});
test('a current report says there is nothing to migrate', () => {
  const r = cli({ report: { status: 'current', from: 4, to: 4, steps: [], backup: null, skipped: [], indexNote: null } });
  assert.match(r.stdout, /data format 4, the format this plangraph writes: nothing to migrate/);
});
test('each refusal maps to its exit code and hint; a damaged format.json is a data error; any other crash is not swallowed', () => {
  const code = (c: string) => cli({ code: c });
  assert.equal(code('NO_PATH').status, 2);
  assert.match(all(code('NO_PATH')), /setup takeover/);
  assert.match(all(code('TOO_NEW')), /stub refusal TOO_NEW/);
  assert.match(all(code('NO_GRAPH')), /plangraph setup init/);
  assert.match(all(code('NEEDS_BACKUP')), /stub refusal NEEDS_BACKUP/);
  const usage = code('BAD_TARGET'), backup = code('BACKUP_FAILED'), big = code('TOO_BIG');
  assert.notEqual(usage.status, backup.status);
  assert.equal(backup.status, big.status);
  const fmt = cli({ format: true });
  assert.notEqual(fmt.status, 0);
  assert.match(all(fmt), /format\.json: damaged/);
  if (process.platform !== 'win32') assert.doesNotMatch(all(fmt), new RegExp(D.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/format'));
  const crash = cli({ other: true });
  assert.notEqual(crash.status, 0);
  assert.match(all(crash), /stub crash/);
});
test('the options --to and --backup reach the migration and --json carries the report', () => {
  const r = cli({ report: { status: 'current', from: 4, to: 4, steps: [], backup: null, skipped: [], indexNote: null } }, '--to', '4', '--backup', path.join(D, '..', 'pg-never-made'), '--json');
  assert.equal(r.status, 0, all(r));
  assert.equal(JSON.parse(r.stdout).data.status, 'current');
});
test('a migrated report tells how to undo it: --restore for a copy, git checkout for a restore-point commit', () => {
  const copy = cli({ report: report({ backup: 'copy /tmp/bk' }) });
  assert.match(copy.stdout, /to undo: plangraph maintain migrate --restore \/tmp\/bk\n/);
  const g = cli({ report: report({ backup: 'git commit abc1234' }) });
  assert.match(g.stdout, /to undo: git checkout abc1234 -- \S+, then plangraph maintain build/);
});
test('--restore reports the restored files and maps a refusal to exit 4', () => {
  const ok = cli({ report: { files: 3, format: 4, indexNote: null } }, '--restore', '/tmp/bk');
  assert.equal(ok.status, 0, all(ok));
  assert.match(ok.stdout, /restored 3 files from \/tmp\/bk; the graph is at data format 4; no file was deleted/);
  const no = cli({ code: 'NO_RESTORE' }, '--restore', '/tmp/bk');
  assert.equal(no.status, 4);
  assert.match(all(no), /stub refusal NO_RESTORE/);
});
