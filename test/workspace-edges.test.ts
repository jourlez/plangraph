// lib/workspace.ts at its edges: the parent's local exclude file that does not exist yet, and the git switches that the commit forwards to the graph's repository.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { commitGraph, excludeFromParent, initGraphRepo } from '../lib/workspace.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-edge-'))); made.push(d); return d; };
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();
const put = (dir: string, rel: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

test('a repository whose .git/info/exclude is missing gets it made, with the one /.plangraph/ line', () => {
  const root = tmp();
  git(root, 'init', '-q');
  const file = path.join(root, '.git/info/exclude');
  fs.rmSync(file);
  assert.equal(excludeFromParent(root), 'added');
  assert.equal((fs.readFileSync(file, 'utf8').match(/^\/\.plangraph\/$/gm) ?? []).length, 1);
  assert.equal(excludeFromParent(root), 'present');
});

test('the commit works whatever the caller says about the system git configuration: 1, true and anything else', () => {
  for (const value of ['1', 'true', '0', 'yes', undefined]) {
    const root = tmp(), dir = path.join(root, '.plangraph');
    fs.mkdirSync(dir);
    const env = { ...ISO, ...(value === undefined ? {} : { GIT_CONFIG_NOSYSTEM: value }) } as Record<string, string | undefined>;
    if (value === undefined) delete env.GIT_CONFIG_NOSYSTEM;
    initGraphRepo(dir, env);
    put(dir, 'nodes/a', `${String(value)}\n`);
    const made1 = commitGraph(dir, 'x', env);
    assert.equal(made1?.added, 1, String(value));
    assert.match(git(dir, 'log', '--format=%s'), /^plangraph: x \(1 added, 0 changed, 0 gone\)$/, String(value));
  }
});
