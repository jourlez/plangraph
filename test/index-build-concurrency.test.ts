// The index build on a busy machine (a batch of plangraph processes at once, most visibly on Windows, where a file another process holds open cannot be replaced):
// builds never overlap, a failed build leaves no temp file, the swap waits longer and says what holds the file, and a crashed build's leftovers (with their journals) are swept.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildIndex, discardTemp, removeStaleTemps, replaceIndex, INDEX_FILE } from '../src/db.ts';
import { INDEX_BACKOFF_MS, LOCKED_INDEX_BACKOFF_MS, renameReplaceSync } from '../lib/platform-fs.ts';
import { PlangraphError } from '../src/errors.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph'), STORE = pathToFileURL(path.join(import.meta.dirname, '../lib/store.ts')).href; // a file URL: Windows rejects a drive path as an import specifier
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const mk = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ibc-')); tmps.push(d); return d; };
function graph(): string {
  const d = mk();
  execFileSync('git', ['init', '-q'], { cwd: d });
  const r = spawnSync(process.execPath, [BRAIN, 'setup', 'init'], { cwd: d, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(d, '.data') } });
  assert.equal(r.status, 0, r.stderr);
  return path.join(d, '.plangraph');
}
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((f) => f.startsWith(`${INDEX_FILE}.tmp-`));

test('a build takes .txn/index-build.lock: a second builder waits for the holder and then succeeds', async () => {
  const dir = graph(), lock = path.join(dir, '.txn', 'index-build.lock');
  fs.mkdirSync(path.join(dir, '.txn'), { recursive: true });
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireLock } from ${JSON.stringify(STORE)}; const l = acquireLock(${JSON.stringify(lock)}); process.stdout.write('held\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900); l[Symbol.dispose]();`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve) => { holder.stdout.once('data', () => { resolve(); }); });
  const t0 = Date.now();
  const r = buildIndex({ dir });
  const waited = Date.now() - t0;
  await new Promise<void>((resolve) => { holder.once('exit', () => { resolve(); }); });
  assert.ok(waited >= 500, `the build waited for the lock (${waited} ms)`);
  assert.ok(fs.existsSync(r.file));
  assert.equal(fs.existsSync(lock), false, 'the lock is released');
  assert.deepEqual(leftovers(dir), []);
});

test('four builds started at once all succeed, leave one index and no temp file', async () => {
  const dir = graph();
  const runs = await Promise.all([1, 2, 3, 4].map(() => new Promise<number>((resolve) => { spawn(process.execPath, [BRAIN, 'maintain', 'build'], { cwd: path.dirname(dir), stdio: 'ignore', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(path.dirname(dir), '.data') } }).once('exit', (c) => { resolve(c ?? -1); }); })));
  assert.deepEqual(runs, [0, 0, 0, 0]);
  assert.deepEqual(leftovers(dir), []);
  assert.equal(fs.existsSync(path.join(dir, '.txn', 'index-build.lock')), false);
});

test('a missing graph directory is still refused as before, with no lock directory made', () => {
  const d = path.join(mk(), 'absent');
  assert.throws(() => buildIndex({ dir: d }), (e: PlangraphError) => e.code === 'NO_PLANGRAPH');
  assert.equal(fs.existsSync(d), false);
});

const fsOf = (over: Record<string, unknown>): never => over as never;

test('replaceIndex retries a busy rename on Windows, and when the hold outlasts the budget names what holds the file and keeps the old index', () => {
  let n = 0;
  replaceIndex('a', 'b', fsOf({ renameSync: () => { if (++n < 4) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }), 'win32', [1, 1, 1, 1, 1]);
  assert.equal(n, 4);
  assert.throws(
    () => replaceIndex('a', 'b', fsOf({ renameSync: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } }), 'win32', [1, 1]),
    (e: PlangraphError) => e instanceof PlangraphError && e.code === 'ENV' && /another process holds plangraph\.sqlite open.*old index is intact/s.test(e.message),
  );
  assert.throws(() => replaceIndex('a', 'b', fsOf({ renameSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }), 'win32', [1]), (e: NodeJS.ErrnoException) => e.code === 'ENOENT', 'another error is thrown as it is');
  assert.throws(() => replaceIndex('a', 'b', fsOf({ renameSync: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }), 'linux', [1]), (e: NodeJS.ErrnoException) => e.code === 'EPERM', 'on POSIX a busy code is a real error');
  const d = mk(), from = path.join(d, 'new'), to = path.join(d, 'old');
  fs.writeFileSync(from, 'new'); fs.writeFileSync(to, 'old');
  replaceIndex(from, to);
  assert.equal(fs.readFileSync(to, 'utf8'), 'new');
});

test('the index swap budget is about ten seconds, the default rename budget under one', () => {
  assert.ok(INDEX_BACKOFF_MS.reduce((a, b) => a + b, 0) >= 9000);
  let slept = 0;
  const t0 = Date.now();
  assert.throws(() => renameReplaceSync('a', 'b', fsOf({ renameSync: () => { slept++; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }), 'win32'), /EPERM/);
  assert.equal(slept, 10, 'the default budget: one try plus nine retries');
  assert.ok(Date.now() - t0 < 3000);
});

test('discardTemp closes the descriptor first on Windows (an open file cannot be deleted there) and last elsewhere', () => {
  const d = mk(), tmp = path.join(d, 'x.tmp-1');
  fs.writeFileSync(tmp, 'partial');
  const mine = fs.lstatSync(tmp);
  for (const platform of ['win32', 'linux'] as const) {
    fs.writeFileSync(tmp, 'partial');
    let open = true;
    const events: string[] = [];
    const f = { lstatSync: fs.lstatSync, rmSync: (p: string, o: fs.RmOptions) => { events.push(open ? 'rm while open' : 'rm after close'); if (open && platform === 'win32') throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); fs.rmSync(p, o); } } as Pick<typeof fs, 'lstatSync' | 'rmSync'>;
    discardTemp(tmp, fs.lstatSync(tmp), () => { open = false; events.push('close'); }, platform, f);
    assert.deepEqual(events, platform === 'win32' ? ['close', 'rm after close'] : ['rm while open'], platform);
    assert.equal(fs.existsSync(tmp), false, platform);
  }
  assert.ok(mine);
});

test('discardTemp leaves a file that is no longer the one the build created, and a missing one', () => {
  const d = mk(), tmp = path.join(d, 'x.tmp-2');
  fs.writeFileSync(tmp, 'a');
  const old = fs.lstatSync(tmp);
  fs.renameSync(tmp, `${tmp}.kept`); // the original stays alive, so its inode number cannot be handed to the next file (ext4 reuses a freed one at once)
  fs.writeFileSync(tmp, 'b'); // a different file at the name
  discardTemp(tmp, old, () => {});
  assert.equal(fs.existsSync(tmp), true, 'another file is never removed');
  fs.rmSync(tmp);
  assert.doesNotThrow(() => { discardTemp(tmp, old, () => {}); });
});

test('removeStaleTemps sweeps the temp file and the journal of a dead build, and keeps those of a live one and any other name', () => {
  const d = mk(), live = process.ppid, dead = 2_000_000_000;
  const names = [`${INDEX_FILE}.tmp-${dead}`, `${INDEX_FILE}.tmp-${dead}-journal`, `${INDEX_FILE}.tmp-${live}`, `${INDEX_FILE}.tmp-${live}-journal`, `${INDEX_FILE}.tmp-x`, 'other.tmp-1'];
  for (const n of names) fs.writeFileSync(path.join(d, n), '');
  removeStaleTemps(d, `${INDEX_FILE}.tmp-`);
  assert.deepEqual(fs.readdirSync(d).sort(), [`${INDEX_FILE}.tmp-${live}`, `${INDEX_FILE}.tmp-${live}-journal`, `${INDEX_FILE}.tmp-x`, 'other.tmp-1'].sort());
});

test('a build made under the store lock waits at most about a second for the swap; an explicit build waits about ten', () => {
  const sum = (a: readonly number[]) => a.reduce((x, y) => x + y, 0);
  assert.ok(sum(LOCKED_INDEX_BACKOFF_MS) <= 1000, 'a writer holding the store lock must not keep the others waiting for the swap');
  assert.ok(sum(INDEX_BACKOFF_MS) >= 9000);
  const dir = graph();
  assert.equal(typeof buildIndex({ dir }, { swapBackoff: LOCKED_INDEX_BACKOFF_MS }).file, 'string'); // the option reaches the build and changes nothing where the swap is not contended
  assert.deepEqual(leftovers(dir), []);
});
