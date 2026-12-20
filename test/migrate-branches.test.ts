// src/commands/migrate.ts branches: --restore misuse and failures, dry-run and undo lines, the --to and --backup forms, and each refusal code. Child processes run the real
// command, either against the real migration module (empty registry) or with the stub of test/helpers/migrate-stub-*.ts.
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-br-')); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  spawnSync(process.execPath, [BRAIN, 'setup', 'init'], { cwd: d, env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(d, '.data') } });
  return d;
};
const D = repo();
const env = (extra: object = {}) => ({ ...process.env, CLAUDE_PLUGIN_DATA: path.join(D, '.data'), ...extra });
const real = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [BRAIN, 'maintain', 'migrate', ...args], { cwd, encoding: 'utf8', env: env() });
const stub = (scenario: object, ...args: string[]) => spawnSync(process.execPath, ['--import', PRELOAD, BRAIN, 'maintain', 'migrate', ...args], { cwd: D, encoding: 'utf8', env: env({ PG_MIGRATE_STUB: JSON.stringify(scenario) }) });
const all = (r: { stdout: string; stderr: string }): string => r.stdout + r.stderr;
const step = { id: 'step-4', from: 4, to: 5, summary: 's', files: ['a.json'] };
const rep = (over: object) => ({ status: 'migrated', from: 4, to: 5, steps: [step], backup: null, skipped: [], indexNote: null, ...over });

test('--restore cannot be combined with --dry-run, --to or --backup', () => {
  for (const extra of [['--dry-run'], ['--to', '3'], ['--backup', '/tmp/x']]) {
    const r = real(D, '--restore', '/tmp/x', ...extra);
    assert.equal(r.status, 2, all(r));
    assert.match(all(r), /--restore stands alone/);
  }
});
test('--restore of a missing directory is refused with exit 4', () => {
  const r = real(D, '--restore', path.join(D, '..', 'pg-no-such-restore-point'));
  assert.equal(r.status, 4, all(r));
  assert.match(all(r), /not a restore point/);
});
test('--restore from inside the graph directory is refused; a directory without format.json is refused', () => {
  assert.equal(real(D, '--restore', fs.realpathSync(path.join(D, '.plangraph'))).status, 4);
  assert.equal(real(D, '--restore', fs.realpathSync(path.join(D, '.plangraph', 'runs'))).status, 4);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-empty-')); tmps.push(empty);
  const r = real(D, '--restore', empty);
  assert.equal(r.status, 4, all(r));
  assert.match(all(r), /holds no format\.json/);
});
test('--restore puts a copy back and says so; --json carries the report', () => {
  const bk = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-bk-')); tmps.push(bk);
  fs.cpSync(path.join(D, '.plangraph'), bk, { recursive: true });
  const r = real(D, '--restore', bk);
  assert.equal(r.status, 0, all(r));
  assert.match(r.stdout, /restored \d+ files? from .*; the graph is at data format \d+; no file was deleted/);
  const j = real(D, '--restore', bk, '--json');
  assert.equal(j.status, 0, all(j));
  assert.equal(typeof JSON.parse(j.stdout).data.files, 'number');
});
test('--restore prints the index note when the rebuild failed, and counts one file in the singular (stub)', () => {
  const r = stub({ report: { files: 1, format: 4, indexNote: 'index could not be rebuilt' } }, '--restore', '/tmp/bk');
  assert.equal(r.status, 0, all(r));
  assert.match(r.stdout, /restored 1 file from/);
  assert.match(r.stdout, /index could not be rebuilt/);
});
test('--restore: a refusal other than NO_RESTORE is a data error', () => {
  const no = stub({ code: 'NO_GRAPH' }, '--restore', '/tmp/bk');
  assert.equal(no.status, 2, all(no));
  assert.match(all(no), /stub refusal NO_GRAPH/);
  assert.equal(stub({ code: 'NO_RESTORE' }, '--restore', '/tmp/bk').status, 4);
});
test('a damaged format.json is a data error for --restore and for a plain run', () => {
  const d = repo();
  fs.writeFileSync(path.join(d, '.plangraph', 'format.json'), '{bad');
  for (const args of [['--restore', '/tmp/x'], []]) {
    const r = spawnSync(process.execPath, [BRAIN, 'maintain', 'migrate', ...args], { cwd: d, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(d, '.data') } });
    assert.equal(r.status, 2, all(r));
    assert.match(all(r), /format\.json: not valid JSON/);
  }
});
test('a real run on a current graph: dry-run, --to out of range, --backup form', () => {
  assert.match(real(D).stdout, /nothing to migrate/);
  assert.match(real(D, '--dry-run').stdout, /nothing to migrate/);
  assert.equal(real(D, '--to', '99').status, 2);
  const bk = path.join(D, '..', 'pg-migrate-never-' + process.pid);
  const b = real(D, '--backup', bk);
  assert.equal(b.status, 0, all(b));
  assert.equal(fs.existsSync(bk), false);
});
test('refusal codes map to one refused exit, usage, or data, with a hint for NO_GRAPH', () => {
  const refused = stub({ code: 'NEEDS_BACKUP' }).status;
  for (const c of ['VERIFY_FAILED', 'TOO_BIG', 'BACKUP_FAILED']) assert.equal(stub({ code: c }).status, refused, c);
  assert.equal(stub({ code: 'BAD_TARGET' }).status, 2);
  assert.match(all(stub({ code: 'NO_GRAPH' })), /plangraph setup init/);
  assert.doesNotMatch(all(stub({ code: 'TOO_NEW' })), /setup init|setup takeover/);
});
test('a dry run with a backup gives no undo line; a migrated copy gives --restore; exactly 20 files are not cut', () => {
  const dry = stub({ report: rep({ status: 'dry-run', backup: 'copy /tmp/bk' }) }, '--dry-run');
  assert.match(dry.stdout, /backup: copy \/tmp\/bk/);
  assert.doesNotMatch(dry.stdout, /to undo/);
  assert.doesNotMatch(dry.stdout, /skipped/);
  const mig = stub({ report: rep({ backup: 'copy /tmp/bk', skipped: ['a', 'b'] }) }, '--backup', '/tmp/bk');
  assert.match(mig.stdout, /skipped 2 files/);
  assert.match(mig.stdout, /--restore \/tmp\/bk/);
  const exact = stub({ report: rep({ steps: [{ ...step, files: Array.from({ length: 20 }, (_, i) => `f${i}`) }] }) });
  assert.doesNotMatch(exact.stdout, /and \d+ more/);
});
