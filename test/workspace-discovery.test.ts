// findWorkspace (plangraph 3.0 P1, spec section 4.1): the first directory above cwd that holds .plangraph/format.json or a .plangraphrc is the
// workspace root; inside a .plangraph directory it is the parent; nothing found falls back to the nearest .git, then cwd.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findWorkspaceRoot } from '../lib/workspace.ts';
import { makeContext } from '../src/context.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-disc-'))); made.push(d); return d; };
const mk = (root: string, rel: string, text?: string): string => {
  const p = path.join(root, rel);
  if (text === undefined) fs.mkdirSync(p, { recursive: true }); else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  return p;
};
const FORMAT = '{"format_version":3,"min_reader":3,"storage":"entity"}\n';
const at = (cwd: string, flags: Record<string, unknown> = {}, env: Record<string, string | undefined> = {}) => makeContext({ cwd, flags, env: { PATH: process.env.PATH, ...env } });

test('a folder with .plangraph/format.json is the root from any depth, with no git anywhere', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, 'a/b/c');
  const c = at(path.join(ws, 'a/b/c'));
  assert.equal(c.root, ws); assert.equal(c.dir, path.join(ws, '.plangraph'));
});

test('a .plangraphrc alone marks the root and names the graph directory', () => {
  const ws = tmp(); mk(ws, '.plangraphrc', '{"dir":"graph"}\n'); mk(ws, 'x/y');
  const c = at(path.join(ws, 'x/y'));
  assert.equal(c.root, ws); assert.equal(c.dir, path.join(ws, 'graph'));
});

test('a cwd inside .plangraph resolves to the parent of that directory, at any depth', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, '.plangraph/nodes/ticket/ab');
  assert.equal(findWorkspaceRoot(path.join(ws, '.plangraph')), ws);
  assert.equal(findWorkspaceRoot(path.join(ws, '.plangraph/nodes/ticket/ab')), ws);
});

test('the trap: a nested git repository inside .plangraph does not make .plangraph the root', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, '.plangraph/.git');
  const c = at(path.join(ws, '.plangraph'));
  assert.equal(c.root, ws); assert.equal(c.dir, path.join(ws, '.plangraph'));
});

test('a repository below the workspace without a graph of its own uses the workspace graph', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, 'repoB/.git'); mk(ws, 'repoB/src');
  assert.equal(at(path.join(ws, 'repoB/src')).root, ws);
});

test('the nearest marker wins: a child graph is its own root when opened alone', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, 'svc/.plangraph/format.json', FORMAT);
  assert.equal(at(path.join(ws, 'svc')).root, path.join(ws, 'svc'));
  assert.equal(at(ws).root, ws);
});

test('nothing found: the nearest .git, then the cwd', () => {
  const r = tmp(); mk(r, '.git'); mk(r, 'sub');
  assert.equal(findWorkspaceRoot(path.join(r, 'sub')), null);
  assert.equal(at(path.join(r, 'sub')).root, r);
  const plain = tmp(); mk(plain, 'sub');
  assert.equal(at(path.join(plain, 'sub')).root, path.join(plain, 'sub'));
});

test('--dir and PLANGRAPH_DIR keep precedence over .plangraphrc and the default', () => {
  const ws = tmp(); mk(ws, '.plangraphrc', '{"dir":"graph"}\n');
  assert.equal(at(ws, { dir: 'other' }).dir, path.join(ws, 'other'));
  assert.equal(at(ws, {}, { PLANGRAPH_DIR: 'envdir' }).dir, path.join(ws, 'envdir'));
  assert.equal(at(ws, { dir: 'flag' }, { PLANGRAPH_DIR: 'envdir' }).dir, path.join(ws, 'flag'));
});

test('the write confinement root is the workspace root: a directory inside it is allowed below a nested repository, one outside is refused', () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, 'repoB/.git');
  assert.equal(at(path.join(ws, 'repoB'), { dir: 'repoB/g' }).dir, path.join(ws, 'repoB/g'));
  assert.throws(() => at(path.join(ws, 'repoB'), { dir: '../outside' }), /outside the repository/);
});

const PY = spawnSync('python3', ['--version']).status === 0 ? 'python3' : spawnSync('python', ['--version']).status === 0 ? 'python' : null;
const HEAD = `
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader('brain_solve', sys.argv[1]); spec = importlib.util.spec_from_loader('brain_solve', loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(m.repo_root())
`;
const solverRoot = (cwd: string): string => {
  const r = spawnSync(PY as string, ['-I', '-c', HEAD, path.join(import.meta.dirname, '..', 'bin', 'plangraph-solve')], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return fs.realpathSync.native(r.stdout.trim());
};
test('the solver finds the same root as the CLI: marker, inside .plangraph, and the git fallback', { skip: PY === null ? 'no python' : false }, () => {
  const ws = tmp(); mk(ws, '.plangraph/format.json', FORMAT); mk(ws, 'a/b'); mk(ws, '.plangraph/nodes');
  assert.equal(solverRoot(path.join(ws, 'a/b')), ws);
  assert.equal(solverRoot(path.join(ws, '.plangraph/nodes')), ws);
  const r = tmp(); spawnSync('git', ['init', '-q'], { cwd: r }); mk(r, 'sub');
  assert.equal(solverRoot(path.join(r, 'sub')), r);
});
