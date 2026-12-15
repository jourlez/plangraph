// renameReplaceSync: Windows retries a rename that a transient handle (antivirus, indexer) refuses; POSIX and every other error are thrown at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameReplaceSync, sameFile, openNoFollow } from '../lib/platform-fs.ts';

const coded = (code: string): Error => Object.assign(new Error(code), { code });
const failing = (codes: string[]) => { const calls: string[][] = []; return { calls, renameSync: (a: fs.PathLike, b: fs.PathLike): void => { calls.push([String(a), String(b)]); const c = codes[calls.length - 1]; if (c) throw coded(c); } }; };

test('Windows retries EPERM, EACCES and EBUSY until the rename works', () => {
  const f = failing(['EPERM', 'EBUSY', 'EACCES']);
  renameReplaceSync('a', 'b', f, 'win32');
  assert.equal(f.calls.length, 4);
});

test('Windows gives up after the budget and throws the last error', () => {
  const f = failing(Array.from({ length: 50 }, () => 'EPERM'));
  assert.throws(() => renameReplaceSync('a', 'b', f, 'win32'), { code: 'EPERM' });
  assert.ok(f.calls.length > 5 && f.calls.length < 20, `${f.calls.length} attempts`);
});

test('POSIX never retries, and no platform retries an error that is not a hold', () => {
  const p = failing(['EPERM']);
  assert.throws(() => renameReplaceSync('a', 'b', p, 'linux'), { code: 'EPERM' });
  assert.equal(p.calls.length, 1);
  const w = failing(['ENOENT']);
  assert.throws(() => renameReplaceSync('a', 'b', w, 'win32'), { code: 'ENOENT' });
  assert.equal(w.calls.length, 1);
});

test('the real rename replaces an existing file', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-'));
  try { fs.writeFileSync(path.join(d, 'a'), '1'); fs.writeFileSync(path.join(d, 'b'), '2'); renameReplaceSync(path.join(d, 'a'), path.join(d, 'b')); assert.equal(fs.readFileSync(path.join(d, 'b'), 'utf8'), '1'); assert.ok(!fs.existsSync(path.join(d, 'a'))); }
  finally { fs.rmSync(d, { recursive: true, force: true }); }
});

const st = (o: Partial<fs.Stats>): fs.Stats => o as fs.Stats;

test('sameFile: POSIX compares dev and ino, and ctime only when asked', () => {
  const a = st({ dev: 1, ino: 2, ctimeMs: 3 });
  assert.equal(sameFile(a, st({ dev: 1, ino: 2, ctimeMs: 9 }), { platform: 'linux' }), true);
  assert.equal(sameFile(a, st({ dev: 1, ino: 2, ctimeMs: 9 }), { platform: 'linux', ctime: true }), false);
  assert.equal(sameFile(a, st({ dev: 2, ino: 2, ctimeMs: 3 }), { platform: 'linux' }), false);
  assert.equal(sameFile(a, st({ dev: 1, ino: 3, ctimeMs: 3 }), { platform: 'darwin' }), false);
});

test('sameFile: Windows trusts the file index alone, and falls back to creation time and size on a volume with no index', () => {
  assert.equal(sameFile(st({ dev: 1, ino: 7, ctimeMs: 1 }), st({ dev: 2, ino: 7, ctimeMs: 2 }), { platform: 'win32', ctime: true }), true, 'dev and ctime differ, the index is the same file');
  assert.equal(sameFile(st({ ino: 7 }), st({ ino: 8 }), { platform: 'win32' }), false);
  assert.equal(sameFile(st({ ino: 0, birthtimeMs: 5, size: 1 }), st({ ino: 0, birthtimeMs: 5, size: 1 }), { platform: 'win32' }), true);
  assert.equal(sameFile(st({ ino: 0, birthtimeMs: 5, size: 1 }), st({ ino: 0, birthtimeMs: 6, size: 1 }), { platform: 'win32' }), false);
  assert.equal(sameFile(st({ ino: 0, birthtimeMs: 5, size: 1 }), st({ ino: 0, birthtimeMs: 5, size: 2 }), { platform: 'win32' }), false);
});

const dirOf = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-onf-'));

test('openNoFollow: a plain file opens on both platforms, a missing one is ENOENT, and the create flag works on an absent path', () => {
  const d = dirOf(), f = path.join(d, 'a');
  fs.writeFileSync(f, 'x');
  for (const platform of ['linux', 'win32'] as const) { const fd = openNoFollow(f, fs.constants.O_RDONLY, undefined, fs, platform); assert.equal(fs.readFileSync(fd, 'utf8'), 'x'); fs.closeSync(fd); }
  assert.throws(() => openNoFollow(path.join(d, 'none'), fs.constants.O_RDONLY, undefined, fs, 'win32'), { code: 'ENOENT' });
  const fd = openNoFollow(path.join(d, 'new'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600, fs, 'win32'); fs.closeSync(fd);
  assert.equal(fs.existsSync(path.join(d, 'new')), true);
});

test('openNoFollow: a link is ELOOP on both platforms (O_NOFOLLOW on POSIX, an lstat refusal modelled for Windows)', () => {
  const d = dirOf(), real = path.join(d, 'real'), link = path.join(d, 'link');
  fs.writeFileSync(real, 'x'); fs.symlinkSync(real, link);
  for (const platform of (process.platform === 'win32' ? ['win32'] : ['linux', 'win32']) as Array<'linux' | 'win32'>) assert.throws(() => openNoFollow(link, fs.constants.O_RDONLY, undefined, fs, platform), { code: 'ELOOP' }, platform);
  fs.symlinkSync(path.join(d, 'nowhere'), path.join(d, 'dangling'));
  assert.throws(() => openNoFollow(path.join(d, 'dangling'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600, fs, 'win32'), { code: 'ELOOP' });
});

test('openNoFollow: on Windows a file swapped for another between the lstat and the open is ELOOP, and the descriptor is closed; other lstat errors are thrown', () => {
  const d = dirOf(), f = path.join(d, 'a'), g = path.join(d, 'b');
  fs.writeFileSync(f, 'x'); fs.writeFileSync(g, 'y');
  const closed: number[] = [];
  const swapped = { ...fs, lstatSync: () => fs.lstatSync(g), openSync: (p: fs.PathLike, fl: number) => fs.openSync(p, fl), closeSync: (fd: number) => { closed.push(fd); fs.closeSync(fd); } } as unknown as typeof fs;
  assert.throws(() => openNoFollow(f, fs.constants.O_RDONLY, undefined, swapped, 'win32'), { code: 'ELOOP' });
  assert.equal(closed.length, 1);
  const denied = { ...fs, lstatSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } } as unknown as typeof fs;
  assert.throws(() => openNoFollow(f, fs.constants.O_RDONLY, undefined, denied, 'win32'), { code: 'EACCES' });
  const bad = { ...fs, fstatSync: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); }, closeSync: (fd: number) => { closed.push(fd); fs.closeSync(fd); } } as unknown as typeof fs;
  assert.throws(() => openNoFollow(f, fs.constants.O_RDONLY, undefined, bad, 'win32'), { code: 'EIO' });
});

test('lockPathIsLink: a link is a link; nothing, a plain file and a lock another process holds open (a sharing violation) are not; other errors are thrown', async () => {
  const { lockPathIsLink } = await import('../lib/store.ts');
  const code = (c: string) => () => { throw Object.assign(new Error(c), { code: c }); };
  assert.equal(lockPathIsLink('x', () => 'target'), true);
  for (const c of ['ENOENT', 'EINVAL', 'EPERM', 'EBUSY', 'EACCES']) assert.equal(lockPathIsLink('x', code(c)), false, c);
  assert.throws(() => lockPathIsLink('x', code('EIO')), { code: 'EIO' });
  const d = dirOf(), f = path.join(d, 'lock'); fs.writeFileSync(f, 'x');
  assert.equal(lockPathIsLink(f), false); assert.equal(lockPathIsLink(path.join(d, 'none')), false);
});
