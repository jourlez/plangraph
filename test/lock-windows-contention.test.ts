// acquireLock on Windows: a lock file the previous owner has just deleted is "delete pending" and creating it fails with EPERM (EACCES, EBUSY), not EEXIST. That is
// contention, retried like a held lock; a real permission problem is still thrown as itself once the budget is spent. Other platforms keep throwing it at once.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock } from '../lib/store.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const lockPath = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-lockw-')); dirs.push(d); return path.join(d, 'lock'); };
const denied = (code: string) => (): never => { throw Object.assign(new Error(`${code}: operation not permitted`), { code }); };

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`on Windows a ${code} while creating the lock is retried until the create works`, () => {
    const p = lockPath();
    let n = 0;
    const open = ((file: string, flags: string) => { if (++n < 4) return denied(code)(); return fs.openSync(file, flags); }) as typeof fs.openSync;
    const held = acquireLock(p, { retries: 10, waitMs: 1, open, platform: 'win32' });
    assert.equal(n, 4);
    assert.equal(fs.existsSync(p), true);
    held[Symbol.dispose]();
    assert.equal(fs.existsSync(p), false);
  });
}

test('on Windows a permission error that never clears is thrown as itself after the retries, not reported as a held lock', () => {
  let n = 0;
  const open = ((): never => { n++; return denied('EPERM')(); }) as unknown as typeof fs.openSync;
  assert.throws(() => acquireLock(lockPath(), { retries: 5, waitMs: 1, open, platform: 'win32' }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.equal(n, 6, 'one try and five retries');
});

test('on other platforms EPERM is thrown at once', () => {
  let n = 0;
  const open = ((): never => { n++; return denied('EPERM')(); }) as unknown as typeof fs.openSync;
  assert.throws(() => acquireLock(lockPath(), { retries: 5, waitMs: 1, open, platform: 'linux' }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.equal(n, 1);
});

test('a held lock is still reported as held, and released locks can be taken again', () => {
  const p = lockPath();
  const a = acquireLock(p);
  assert.throws(() => acquireLock(p, { retries: 2, waitMs: 1 }), /locked/);
  a[Symbol.dispose]();
  acquireLock(p)[Symbol.dispose]();
});

// A stale lock is taken over under a guard file, `<lock>.steal`. Another contender may be deleting the guard at the moment it is created, which is the same
// "delete pending" refusal as for the lock itself.
const DEAD_PID = 2 ** 22 + 12345; // a pid that does not exist
const staleLock = (): string => {
  const p = lockPath();
  fs.writeFileSync(p, JSON.stringify({ pid: DEAD_PID, token: 'dead' }));
  fs.utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  return p;
};
/** An open that refuses the guard create `times` times with `code`; every other create goes through. */
const guardRefused = (code: string, times: number, calls: { guard: number }): typeof fs.openSync =>
  ((file: string, flags: string) => { if (file.endsWith('.steal') && ++calls.guard <= times) return denied(code)(); return fs.openSync(file, flags); }) as typeof fs.openSync;
const opts = { retries: 5, waitMs: 1, staleMs: 10 };

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`on Windows a ${code} while creating the steal guard is retried and the stale lock is taken over`, () => {
    const p = staleLock(), calls = { guard: 0 };
    const held = acquireLock(p, { ...opts, open: guardRefused(code, 1, calls), platform: 'win32' });
    assert.equal(calls.guard, 2);
    assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).pid, process.pid);
    held[Symbol.dispose]();
    assert.deepEqual(fs.readdirSync(path.dirname(p)), []);
  });
}

test('on Windows a permission error on the steal guard that never clears is thrown as itself after the retries', () => {
  const p = staleLock(), calls = { guard: 0 };
  assert.throws(() => acquireLock(p, { ...opts, open: guardRefused('EPERM', Infinity, calls), platform: 'win32' }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.equal(calls.guard, 6, 'one try and five retries');
  assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).token, 'dead', 'the lock is left alone');
});

test('on other platforms EPERM on the steal guard is thrown at once', () => {
  const p = staleLock(), calls = { guard: 0 };
  assert.throws(() => acquireLock(p, { ...opts, open: guardRefused('EPERM', Infinity, calls), platform: 'linux' }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.equal(calls.guard, 1);
});
