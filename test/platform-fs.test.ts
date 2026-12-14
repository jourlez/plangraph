// renameReplaceSync: Windows retries a rename that a transient handle (antivirus, indexer) refuses; POSIX and every other error are thrown at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameReplaceSync } from '../lib/platform-fs.ts';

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
