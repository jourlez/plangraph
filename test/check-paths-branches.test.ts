// check --paths: the branches the main test leaves out (no repository, root-level files, the list caps, open tasks without a file list).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeWorld } from './helpers/world.ts';
import type { WorldTicket } from './helpers/world.ts';

const guessed = (count: number): WorldTicket[] => Array.from({ length: count }, (_, i) => ({ key: `sp:w/${i + 1}`, sp: 1, files: [`zz${i + 1}/deep/x.ts`] }));

test('check --paths: with no git repository it says the files cannot be listed and exits 0', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 1, files: ['src/a.ts'] }] });
  fs.rmSync(path.join(w.root, '.git'), { recursive: true, force: true });
  const r = await w.run(['check', '--paths']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /paths: the repository files cannot be listed here \(this folder is not a git repository and no folder directly under it is one\)/);
});

test('check --paths: a folder that is not a repository but holds repositories lists their files, as REPO/path and as path', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 1, files: ['app/src/a.ts', 'src/a.ts', 'app/zz/yy/ww.ts'] }] });
  fs.rmSync(path.join(w.root, '.git'), { recursive: true, force: true });
  const app = path.join(w.root, 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'src', 'a.ts'), 'x\n');
  execFileSync('git', ['init', '-q'], { cwd: app });
  execFileSync('git', ['add', '.'], { cwd: app });
  const r = await w.run(['check', '--paths']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /paths: 3 listed by 1 open task\(s\): 2 present, /);
});

test('check --paths: a root-level file is new, a path under an existing directory is new, open tasks without files are not counted', async () => {
  const w = await makeWorld({
    tickets: [
      { key: 'sp:w/1', sp: 1, files: ['newroot.ts', 'src/a/b/c.ts', 'src/ok.ts'] },
      { key: 'sp:w/2', sp: 1 },
      { key: 'sp:w/3', sp: 1, files: ['elsewhere/q/r/s.ts'] },
    ],
    commits: [{ subject: 'add ok', files: ['src/ok.ts'] }],
  });
  const r = await w.run(['check', '--paths']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  // newroot.ts: no directory levels, new; src/a/b/c.ts: two missing levels under src, a guess; elsewhere/q/r/s.ts: three missing levels, also a guess
  assert.match(out, /paths: 4 listed by 2 open task\(s\): 1 present, 1 new \(at most one new directory level\), 2 two or more new directory levels/);
  assert.match(out, /sp:w\/1 src\/a\/b\/c\.ts/);
  assert.match(out, /sp:w\/3 elsewhere\/q\/r\/s\.ts/);
  assert.doesNotMatch(out, /newroot\.ts/);
});

test('check --paths: one missing directory level under an existing directory is new work, not a guess', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 1, files: ['src/newdir/x.ts'] }], commits: [{ subject: 'add a', files: ['src/a.ts'] }] });
  const out = (await w.run(['check', '--paths'])).out.join('\n');
  assert.match(out, /1 listed by 1 open task\(s\): 0 present, 1 new .*, 0 two or more/);
  assert.doesNotMatch(out, /exist nowhere yet/);
});

test('check --paths: more than 30 suspect paths are capped, --verbose lifts the cap', async () => {
  const w = await makeWorld({ tickets: guessed(35) });
  const out = (await w.run(['check', '--paths'])).out.join('\n');
  assert.match(out, /35 two or more new directory levels/);
  assert.match(out, /5 more not shown/);
  const v = (await w.run(['check', '--paths', '--verbose'])).out.join('\n');
  assert.doesNotMatch(v, /more not shown/);
  assert.match(v, /sp:w\/35 zz35\/deep\/x\.ts/);
});

test('check --paths --verbose: past 500 suspect paths the list is still cut', async () => {
  const w = await makeWorld({ tickets: guessed(505) });
  const v = (await w.run(['check', '--paths', '--verbose'])).out.join('\n');
  assert.match(v, /5 more not shown/);
});
