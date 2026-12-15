// Coverage margin for src/commands/evidence-io.ts: files the reader refuses (too big, binary, vanished), a non-repository, and commits that name
// a key nobody asked for, over scripted repositories.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitFilesForKeys, repoFiles } from '../src/commands/evidence-io.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import type { Repo } from './helpers/gitrepo.ts';

const keep: (Repo | string)[] = [];
after(() => { for (const r of keep) typeof r === 'string' ? fs.rmSync(r, { recursive: true, force: true }) : r.cleanup(); });

test('repoFiles: a file over 1 MiB, a file with a NUL byte and a file that vanished after the listing read as null; a readable one reads', () => {
  const r = makeRepo(); keep.push(r);
  fs.writeFileSync(path.join(r.dir, 'ok.ts'), '// CA1\n');
  fs.writeFileSync(path.join(r.dir, 'big.ts'), 'x'.repeat((1 << 20) + 1));
  fs.writeFileSync(path.join(r.dir, 'bin.ts'), 'a\0b');
  fs.writeFileSync(path.join(r.dir, 'gone.ts'), 'bye');
  const f = repoFiles({ root: r.dir, dir: path.join(r.dir, '.plangraph') } as never);
  assert.ok(f);
  fs.rmSync(path.join(r.dir, 'gone.ts'));
  assert.equal(f.read('ok.ts'), '// CA1\n');
  assert.equal(f.read('big.ts'), null);
  assert.equal(f.read('bin.ts'), null);
  assert.equal(f.read('gone.ts'), null);
  assert.equal(f.read('never-listed.ts'), null);
  assert.equal(f.has('ok.ts'), true);
  assert.equal(f.has('never-listed.ts'), false);
});

test('repoFiles gives null outside a repository', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-nogit-'))); keep.push(d);
  assert.equal(repoFiles({ root: d, dir: path.join(d, '.plangraph') } as never), null);
});

test('commitFilesForKeys: git that fails is a cut, a commit naming only other keys is skipped, a named key collects its files', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-nogit-'))); keep.push(d);
  assert.deepEqual(commitFilesForKeys(d, new Set(['PRJ-1'])), { byKey: new Map(), cut: 'git log failed or took longer than the time allowed' });
  assert.deepEqual(commitFilesForKeys(d, new Set()), { byKey: new Map(), cut: null });
  const r = makeRepo(); keep.push(r);
  r.commit({ files: { 'a.ts': '1' }, message: 'no key here at all' });
  r.commit({ files: { 'b.ts': '1' }, message: 'PRJ-2: another ticket' });
  r.commit({ files: { 'c.ts': '1', 'd.ts': '1' }, message: 'PRJ-1: the wanted ticket' });
  const got = commitFilesForKeys(r.dir, new Set(['PRJ-1']));
  assert.equal(got.cut, null);
  assert.deepEqual([...got.byKey.keys()], ['PRJ-1']);
  assert.deepEqual((got.byKey.get('PRJ-1') ?? []), ['c.ts', 'd.ts']);
});
