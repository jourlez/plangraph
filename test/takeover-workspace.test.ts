import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { workspaceRepos } from '../src/commands/workspace-repos.ts';

// Synthetic workspace: a root repository that ignores group/, holding two clones and a second checkout of one of them.
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' });
function clone(dir: string, origin: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
}
function world() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ws-'))); tmps.push(root);
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'group/\n');
  clone(path.join(root, 'group', 'api'), 'https://example.test/acme/api.git');
  clone(path.join(root, 'group', 'web'), 'https://example.test/acme/web.git');
  clone(path.join(root, 'group', 'api-copy'), 'https://example.test/acme/api.git');
  fs.mkdirSync(path.join(root, '.plangraph'), { recursive: true });
  git(path.join(root, '.plangraph'), 'init', '-q'); // workspace mode: the graph directory is a private repository
  return root;
}

test('workspaceRepos finds the clones at depth 2, skips the duplicate checkout and the graph directory', () => {
  const root = world();
  const r = workspaceRepos(root, path.join(root, '.plangraph'));
  assert.deepEqual(r.repos.map((d) => path.relative(root, d)), [path.join('group', 'api'), path.join('group', 'web')]);
  assert.deepEqual(r.duplicates.map((d) => [path.relative(root, d.dir), path.relative(root, d.of)]), [[path.join('group', 'api-copy'), path.join('group', 'api')]]);
  assert.ok(!r.repos.some((d) => d.includes('.plangraph')));
});

test('workspaceRepos leaves out an excluded folder', () => {
  const root = world();
  const r = workspaceRepos(root, path.join(root, '.plangraph'), ['group/web']);
  assert.deepEqual(r.repos.map((d) => path.relative(root, d)), [path.join('group', 'api')]);
  assert.equal(r.excluded.length, 1);
});
