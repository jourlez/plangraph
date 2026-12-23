// A plan at the root of a repository whose code lives in clones below it (`<root>/<group>/<repo>`): every check that asks "is this listed file there" sees the clones,
// whether the plan wrote the path with the folder prefix or without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { runGit, gitEnv, ANA } from './helpers/gitrepo.ts';

async function world() {
  const w = await makeWorld({
    tickets: [
      { key: 'sp:w/1', sp: 3, files: ['group/app/src/a.ts'], tracker: { xid: 'PRJ-1', status: 'To Do' } },
      { key: 'sp:w/2', sp: 3, jira_status: 'Done', files: ['src/b.ts'], tracker: { xid: 'PRJ-2', status: 'Done' } },
    ],
  });
  const clone = path.join(w.root, 'group', 'app'), env = gitEnv(ANA, 1_790_000_000);
  fs.mkdirSync(path.join(clone, 'src'), { recursive: true });
  runGit(clone, ['init', '-q', '-b', 'main'], env);
  for (const [f, subject] of [['src/a.ts', 'PRJ-1 add a'], ['src/b.ts', 'PRJ-2 add b']] as const) {
    fs.writeFileSync(path.join(clone, f), 'export {};\n');
    runGit(clone, ['add', f], env);
    runGit(clone, ['commit', '-qm', subject], env);
  }
  return w;
}

test('check --paths counts a listed file of a clone two folders down, with and without the folder prefix', async () => {
  const w = await world();
  assert.match(await w.text(['check', '--paths']), /1 listed by 1 open task\(s\): 1 present/);
});

test('check --done finds the files and the keyed commits of a Done task in a nested clone', async () => {
  const w = await world();
  assert.match(await w.text(['check', '--done']), /1 built, 0 partial, 0 not_found/);
});

test('check audit reports the open task whose clone holds every listed file and a keyed commit', async () => {
  const w = await world();
  assert.match(await w.text(['check', 'audit', '--run']), /1 open task\(s\) have a commit naming their key and every listed file present/);
});

test('record verify accepts a listed file that a nested clone holds', async () => {
  const w = await world();
  const r = await w.run(['record', 'verify', 'sp:w/1', 'sp:w/2', '--evidence', 'read the code']);
  assert.equal(r.code, 0, r.err.join('\n'));
});
