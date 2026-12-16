// A commit row carries the paths it changed: parsed from numstat and name-only output, renames give the new name, a bad path is dropped, the list is capped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPath, MAX_PATHS, parseLog } from '../lib/sources/git/parse.ts';

const rec = (sha: string, tail: string): string => `\x01${sha}\x1f\x1fAna\x1fa@x.test\x1fAna\x1fa@x.test\x1f1700000000\x1f1700000000\x1fmsg ST-1\x1e\n${tail}`;
const SHA = 'a'.repeat(40);

test('cleanPath: plain, rename forms, control characters and over-long paths', () => {
  assert.equal(cleanPath('src/a.ts'), 'src/a.ts');
  assert.equal(cleanPath('src/{old => new}/a.ts'), 'src/new/a.ts');
  assert.equal(cleanPath('{ => lib}/a.ts'), 'lib/a.ts');
  assert.equal(cleanPath('old.ts => new.ts'), 'new.ts');
  assert.equal(cleanPath('a\x07b.ts'), null);
  assert.equal(cleanPath('x'.repeat(400)), null);
  assert.equal(cleanPath('   '), null);
});

test('parseLog lines mode: numstat paths are kept next to the counts', () => {
  const [c] = [...parseLog(rec(SHA, '3\t1\tsrc/a.ts\n-\t-\timg/logo.png\n2\t2\tsrc/{o => n}/b.ts\n'), 'lines')];
  assert.deepEqual(c?.paths, ['src/a.ts', 'img/logo.png', 'src/n/b.ts']);
  assert.equal(c?.files, 3);
});

test('parseLog files mode: name-only paths are kept', () => {
  const [c] = [...parseLog(rec(SHA, 'src/a.ts\nsrc/b.ts\n'), 'files')];
  assert.deepEqual(c?.paths, ['src/a.ts', 'src/b.ts']);
  assert.equal(c?.files, 2);
});

test('a commit with more than MAX_PATHS files keeps MAX_PATHS paths and the true count', () => {
  const tail = Array.from({ length: MAX_PATHS + 50 }, (_, i) => `1\t0\tf/${i}.ts`).join('\n');
  const [c] = [...parseLog(rec(SHA, `${tail}\n`), 'lines')];
  assert.equal(c?.paths?.length, MAX_PATHS);
  assert.equal(c?.files, MAX_PATHS + 50);
});

test('a merge or stats off gives no paths', () => {
  const merge = rec(SHA, '').replace(`${SHA}\x1f`, `${SHA}\x1f${'b'.repeat(40)} ${'c'.repeat(40)}`);
  assert.equal([...parseLog(merge, 'lines')][0]?.paths, undefined);
  assert.equal([...parseLog(rec(SHA, '1\t1\ta.ts\n'), 'none')][0]?.paths, undefined);
});
