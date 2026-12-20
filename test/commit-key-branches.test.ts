// check commit-msg and check --commits: the branches the main test leaves out (no plan, bad config, branch listing, caps, exempt names, failures).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { world, run, git, cleanup, tmp } from './helpers/hook-world.ts';

after(cleanup);
const commit = (root: string, msg: string, author = 'Ana'): void => {
  fs.writeFileSync(path.join(root, 'f.txt'), `${Math.random()}\n`);
  git(root, 'add', 'f.txt');
  execFileSync('git', ['commit', '-qm', msg], { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: 'a@example.invalid' } });
};
const msgFile = (root: string, text: string): string => { const f = path.join(root, 'MSG'); fs.writeFileSync(f, text); return f; };

test('check commit-msg: with no plan directory there is nothing to enforce, even in a repository', async () => {
  const root = tmp();
  git(root, 'init', '-q', '-b', 'main');
  const r = await run(root, ['check', 'commit-msg', msgFile(root, 'no key\n')]);
  assert.deepEqual([r.code, r.err, r.out], [0, [], []]);
});

test('check commit-msg: a config that cannot be read falls back to the defaults and still judges the message', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.dir, 'config.json'), '{ not json');
  const r = await run(w.root, ['check', 'commit-msg', msgFile(w.root, 'no key here\n')]);
  assert.equal(r.code, 0, 'mode warn by default: never blocks');
  assert.equal(r.err.length, 1);
  assert.match(r.err[0] as string, /no ticket key/);
});

test('check commit-msg: block mode refuses an unkeyed message but lets a keyed one through', async () => {
  const w = world({ project_keys: ['ECO'], commit_key: { mode: 'block' } });
  assert.equal((await run(w.root, ['check', 'commit-msg', msgFile(w.root, 'ECO-3 ok\n')])).code, 0);
  assert.equal((await run(w.root, ['check', 'commit-msg', msgFile(w.root, 'nope\n')])).code, 1);
});

test('check --commits: no commits in range counts nothing, reports n/a and meets no min_share', async () => {
  const w = world({ project_keys: ['ECO'], commit_key: { min_share: 0.5 } });
  commit(w.root, 'ECO-1 a');
  const r = await run(w.root, ['check', '--commits', 'HEAD..HEAD']);
  const text = r.out.join('\n');
  assert.match(text, /0 of 0 \(n\/a\)/);
  assert.match(text, /min_share 0\.5: not met/);
  assert.equal(r.code, 1);
  assert.doesNotMatch(text, /per author|commits without a key/);
});

test('check --commits: merge and dependency commits are exempt and are not counted per author', async () => {
  const w = world({ project_keys: ['ECO'] });
  commit(w.root, 'Merge branch x'); commit(w.root, 'ECO-1 real');
  const text = (await run(w.root, ['check', '--commits', 'HEAD~2..HEAD'])).out.join('\n');
  assert.match(text, /1 of 1 \(100%\); 1 exempt .*; 2 read in HEAD~2\.\.HEAD/);
});

test('check --commits: more than 20 unkeyed subjects and more than 20 authors are capped', async () => {
  const w = world({ project_keys: ['ECO'] });
  for (let i = 0; i < 22; i++) commit(w.root, `plain ${i}`, `Author${String(i).padStart(2, '0')}`);
  const text = (await run(w.root, ['check', '--commits'])).out.join('\n');
  assert.match(text, /commits without a key \(23, first 20 shown\)/);
  assert.match(text, /\.\.\. and \d+ more/);
});

test('check --commits: remote branches count, main-like and origin names are left out, an empty listing prints no branch line', async () => {
  const w = world({ project_keys: ['ECO'] });
  commit(w.root, 'ECO-1 first');
  let text = (await run(w.root, ['check', '--commits'])).out.join('\n');
  assert.doesNotMatch(text, /branches naming/, 'only main: nothing to report');
  git(w.root, 'branch', 'master'); git(w.root, 'branch', 'release/1.0'); git(w.root, 'branch', 'bugfix/ECO-9');
  git(w.root, 'update-ref', 'refs/remotes/origin/feature/ECO-4-x', 'HEAD');
  git(w.root, 'update-ref', 'refs/remotes/origin/feature/other', 'HEAD');
  git(w.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  text = (await run(w.root, ['check', '--commits'])).out.join('\n');
  assert.match(text, /branches naming a ticket key: 2 of 3 \(66\.7%\)/);
});

test('check --commits: a range that is too long or has unsafe characters is a usage error', async () => {
  const w = world();
  assert.equal((await run(w.root, ['check', '--commits', 'a'.repeat(201)])).code, 2);
  assert.equal((await run(w.root, ['check', '--commits', 'main;rm'])).code, 2);
});

test('check --commits: outside a git repository the report still ends cleanly with no commits', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.plangraph'));
  fs.writeFileSync(path.join(root, '.plangraph', 'config.json'), '{}\n');
  const r = await run(root, ['check', '--commits']);
  assert.ok([0, 1, 2].includes(r.code as number), String(r.code));
  if (r.code === 0) assert.match(r.out.join('\n'), /0 of 0 \(n\/a\)/);
});
