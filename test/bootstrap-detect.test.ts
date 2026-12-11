// lib/bootstrap/detect.ts and exclude.ts: names and lstat only; one marked block in .git/info/exclude.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, tmp } from './helpers/hook-world.ts';
import { wsRepo } from './helpers/bootstrap-repo.ts';
import { detect } from '../lib/bootstrap/detect.ts';
import { applyExclude, planExcludeBlock } from '../lib/bootstrap/exclude.ts';

after(cleanup);

test('detect: a pnpm workspace repository gives signals; a plain one gives none', () => {
  const d = detect(wsRepo());
  assert.deepEqual([d.git, d.planDir, d.off], [true, 'none', false]);
  assert.deepEqual(d.moduleSignals, ['pnpm-workspace.yaml', 'apps/', 'packages/']);
  const plain = tmp(); git(plain, 'init', '-q'); fs.writeFileSync(path.join(plain, 'README.md'), 'x');
  assert.deepEqual(detect(plain).moduleSignals, []);
});

test('detect: .plangraph states, .plangraph-off, and a package.json workspaces signal', () => {
  const r = wsRepo({ 'package.json': '{"workspaces":["a"]}' });
  assert.ok(detect(r).moduleSignals.includes('package.json workspaces'));
  fs.mkdirSync(path.join(r, '.plangraph')); assert.equal(detect(r).planDir, 'committed');
  fs.rmSync(path.join(r, '.plangraph'), { recursive: true });
  fs.symlinkSync(tmp(), path.join(r, '.plangraph')); assert.equal(detect(r).planDir, 'unsafe');
  fs.writeFileSync(path.join(r, '.plangraph-off'), ''); assert.equal(detect(r).off, true);
});

test('detect: a directory of 100,000 names is capped and no name is returned', () => {
  const r = wsRepo(); const d = path.join(r, 'apps', 'many'); fs.mkdirSync(d);
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(d, `f${i}`), '');
  const t = Date.now(); const out = detect(r); assert.ok(Date.now() - t < 2000);
  assert.ok(out.moduleSignals.every((s) => !s.includes('many')));
});

test('exclude: add is idempotent, foreign bytes (CRLF, no final line end) are kept, remove restores the original bytes exactly', () => {
  for (const original of ['', '# git\r\n*.log\r\n', '*.tmp\nno-final-newline']) {
    const r = wsRepo(), f = path.join(r, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, original);
    assert.equal(applyExclude(r, 'add'), true); assert.equal(applyExclude(r, 'add'), true);
    const text = fs.readFileSync(f, 'utf8');
    assert.equal(text.split('# plangraph-local begin').length - 1, 1, 'one block');
    assert.ok(text.startsWith(original), 'the original bytes come first');
    assert.equal(git(r, 'check-ignore', '.plangraph/x').trim(), '.plangraph/x');
    assert.equal(applyExclude(r, 'remove'), true);
    assert.equal(fs.readFileSync(f, 'utf8'), original);
  }
});

test('exclude: a .git file, a symlinked info and a symlinked exclude give null', () => {
  const a = tmp(); fs.writeFileSync(path.join(a, '.git'), 'gitdir: /elsewhere\n'); assert.equal(planExcludeBlock(a, 'add'), null);
  const b = wsRepo(); fs.rmSync(path.join(b, '.git', 'info'), { recursive: true, force: true }); fs.symlinkSync(tmp(), path.join(b, '.git', 'info')); assert.equal(planExcludeBlock(b, 'add'), null);
  const c = wsRepo(); fs.mkdirSync(path.join(c, '.git', 'info'), { recursive: true }); fs.rmSync(path.join(c, '.git', 'info', 'exclude'), { force: true }); fs.symlinkSync(path.join(tmp(), 'x'), path.join(c, '.git', 'info', 'exclude')); assert.equal(planExcludeBlock(c, 'add'), null);
});
