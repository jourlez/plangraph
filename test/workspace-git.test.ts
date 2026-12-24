// The graph's own private repository (plangraph 3.0 P1, spec 4.2 and 4.3): init, the parent's local exclude, and the one automatic commit.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initGraphRepo, isWorkspaceGraph, excludeFromParent, commitGraph } from '../lib/workspace.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-'))); made.push(d); return d; };
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir: string, rel: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const graph = (): string => { const root = tmp(), dir = path.join(root, '.plangraph'); fs.mkdirSync(dir); put(dir, '.gitignore', 'cache/\nplangraph.sqlite*\n.txn/\n'); return dir; };
const log = (dir: string): string[] => { try { return git(dir, 'log', '--format=%an <%ae>|%s').split('\n').filter(Boolean); } catch { return []; } };

test('initGraphRepo creates a repository inside the graph directory only, and is idempotent', () => {
  const dir = graph();
  assert.equal(isWorkspaceGraph(dir), false);
  assert.equal(initGraphRepo(dir, ISO), 'created');
  assert.equal(isWorkspaceGraph(dir), true);
  assert.equal(fs.existsSync(path.join(path.dirname(dir), '.git')), false);
  assert.equal(initGraphRepo(dir, ISO), 'present');
});

test('a .git that is a file (or a link) is not a workspace graph and init refuses it', () => {
  const dir = graph(); fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere\n');
  assert.equal(isWorkspaceGraph(dir), false);
  assert.throws(() => initGraphRepo(dir, ISO), /not a directory/);
  assert.equal(commitGraph(dir, 'record node', ISO), null);
});

test('the commit message counts added, changed and gone; ignored derived files are not committed; nothing changed makes no commit', () => {
  const dir = graph(); initGraphRepo(dir, ISO);
  put(dir, 'nodes/a', 'one\n'); put(dir, 'nodes/b', 'two\n'); put(dir, 'cache/x', 'derived\n'); put(dir, 'plangraph.sqlite', 'db'); put(dir, '.txn/t', 't');
  const first = commitGraph(dir, 'setup init', ISO);
  assert.deepEqual(first && { a: first.added, c: first.changed, g: first.gone }, { a: 3, c: 0, g: 0 }); // .gitignore, nodes/a, nodes/b
  assert.equal(first?.message, 'plangraph: setup init (3 added, 0 changed, 0 gone)');
  assert.equal(commitGraph(dir, 'record node', ISO), null);
  assert.equal(log(dir).length, 1);
  assert.equal(git(dir, 'ls-files').includes('cache'), false);
  put(dir, 'nodes/a', 'changed\n'); fs.rmSync(path.join(dir, 'nodes/b')); put(dir, 'nodes/c', 'new\n');
  assert.equal(commitGraph(dir, 'record node', ISO)?.message, 'plangraph: record node (1 added, 1 changed, 1 gone)');
  assert.equal(log(dir).length, 2);
});

test('the author is the configured identity, else plangraph <plangraph@localhost>', () => {
  const dir = graph(); initGraphRepo(dir, ISO); put(dir, 'nodes/a', '1\n');
  commitGraph(dir, 'x', ISO);
  assert.match(log(dir)[0] as string, /^plangraph <plangraph@localhost>\|plangraph: x /);
  put(dir, 'nodes/a', '2\n');
  commitGraph(dir, 'y', { ...ISO, GIT_AUTHOR_NAME: 'Ana', GIT_AUTHOR_EMAIL: 'ana@example.invalid' });
  assert.match(log(dir)[0] as string, /^Ana <ana@example.invalid>\|plangraph: y /);
  git(dir, 'config', 'user.name', 'Cy'); git(dir, 'config', 'user.email', 'cy@example.invalid'); put(dir, 'nodes/a', '3\n');
  commitGraph(dir, 'z', ISO);
  assert.match(log(dir)[0] as string, /^Cy <cy@example.invalid>\|plangraph: z /);
});

test('a GIT_DIR in the environment never sends init or the commit into another repository', () => {
  const decoy = tmp(); git(decoy, 'init', '-q'); put(decoy, 'f', 'x\n'); git(decoy, 'add', '-A'); git(decoy, 'commit', '-qm', 'decoy');
  const before = git(decoy, 'rev-parse', 'HEAD'), dir = graph(), prev = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = path.join(decoy, '.git'); process.env.GIT_WORK_TREE = decoy;
  try {
    initGraphRepo(dir, ISO); put(dir, 'nodes/a', '1\n'); put(decoy, 'g', 'dirty\n');
    assert.ok(commitGraph(dir, 'x', ISO));
  } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  assert.equal(git(decoy, 'rev-parse', 'HEAD'), before, 'the other repository got no commit');
  assert.equal(git(decoy, 'status', '--porcelain'), '?? g', 'and its index and files were not touched');
  assert.equal(log(dir).length, 1);
});

test('excludeFromParent: a plain folder has nothing to exclude; a repository gets /.plangraph/ once, locally, and stays clean', () => {
  const plain = tmp(); assert.equal(excludeFromParent(plain), 'no-repo');
  const root = tmp(); git(root, 'init', '-q'); put(root, 'f', 'x\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir); initGraphRepo(dir, ISO); put(dir, 'nodes/a', '1\n');
  assert.match(git(root, 'status', '--porcelain'), /\.plangraph/, 'before: the nested repository shows as untracked');
  assert.equal(excludeFromParent(root), 'added');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(excludeFromParent(root), 'present');
  assert.equal((fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8').match(/^\/\.plangraph\/$/gm) ?? []).length, 1);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false, 'no tracked file was written');
  fs.rmSync(path.join(root, '.git'), { recursive: true, force: true }); fs.writeFileSync(path.join(root, '.git'), 'gitdir: x\n');
  assert.equal(excludeFromParent(root), 'unsafe');
});

test('a lock left by a killed git run does not block every later commit; a fresh lock is left alone', () => {
  const dir = graph(); initGraphRepo(dir, ISO);
  put(dir, 'nodes/a', 'one\n');
  const lock = path.join(dir, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  assert.throws(() => commitGraph(dir, 'record node', ISO), 'a lock that may belong to a running git is respected');
  assert.equal(fs.existsSync(lock), true);
  const old = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(lock, old, old);
  assert.equal(commitGraph(dir, 'record node', ISO)?.added, 2);
  assert.equal(fs.existsSync(lock), false);
});
