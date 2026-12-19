// The commit-msg ticket-key check, `check commit-msg`, `check --commits`, and the hook install (offline, temporary git repositories).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { NO_SHIMS } from './helpers/posix-mode.ts';
import { world, run, git, cleanup } from './helpers/hook-world.ts';
import { commitKeyRules, judge, DEFAULT_KEY_PATTERN } from '../lib/commit-key.ts';

after(cleanup);
const PLUGIN = path.resolve(import.meta.dirname, '..');
const commit = (root: string, msg: string, author = 'Ana'): void => {
  fs.writeFileSync(path.join(root, 'f.txt'), `${Math.random()}\n`);
  git(root, 'add', 'f.txt');
  execFileSync('git', ['commit', '-qm', msg], { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: 'a@example.invalid' } });
};
const msgFile = (root: string, text: string): string => { const f = path.join(root, 'MSG'); fs.writeFileSync(f, text); return f; };

test('rules: default pattern, derived from project_keys, user pattern, exempt defaults', () => {
  assert.equal(commitKeyRules({}).pattern, DEFAULT_KEY_PATTERN);
  const d = commitKeyRules({ project_keys: ['ECO', 'WEB'] });
  assert.equal(judge(d, 'ECO-12 fix'), 'keyed'); assert.equal(judge(d, 'fix xECO-12'), 'unkeyed'); assert.equal(judge(d, 'fix ABC-12'), 'unkeyed');
  assert.equal(judge(commitKeyRules({}), 'fix ABC-12 now'), 'keyed');
  assert.equal(judge(commitKeyRules({ commit_key: { pattern: 'T#[0-9]+' } }), 'refs T#9'), 'keyed');
  const r = commitKeyRules({});
  for (const m of ['Merge branch x', 'Revert "x"', 'fixup! x', 'squash! x', 'chore(deps): bump y', 'build(deps-dev)!: z']) assert.equal(judge(r, m), 'exempt', m);
  assert.equal(judge(r, 'plain subject'), 'unkeyed');
  assert.equal(judge(r, '# comment only\n'), 'exempt');
  assert.equal(judge(r, 'subject\n# ECO-1 in a comment line\n'), 'unkeyed');
  assert.equal(judge(commitKeyRules({ commit_key: { exempt: ['^WIP'] } }), 'WIP stuff'), 'exempt');
});

test('rules: unsafe or malformed config falls back and never throws', () => {
  assert.equal(commitKeyRules({ commit_key: { pattern: '(a+)+$', mode: 7, exempt: ['(a+)+$', 5], min_share: 'x' }, project_keys: 7 }).pattern, DEFAULT_KEY_PATTERN);
  const r = commitKeyRules({ commit_key: 'x' }); assert.equal(r.mode, 'warn'); assert.equal(r.minShare, null);
  assert.equal(commitKeyRules({ commit_key: { mode: 'block' } }).mode, 'block');
});

test('check commit-msg: warn exits 0 with one stderr line, block exits 1, keyed and exempt are silent', async () => {
  const w = world({ project_keys: ['ECO'] });
  const bad = msgFile(w.root, 'no key here\n');
  const r = await run(w.root, ['check', 'commit-msg', bad]);
  assert.equal(r.code, 0); assert.equal(r.err.length, 1); assert.match(r.err[0] as string, /no ticket key.*ECO/);
  for (const ok of ['ECO-5 do it\n', 'Merge branch main\n', 'chore(deps): bump\n']) { const q = await run(w.root, ['check', 'commit-msg', msgFile(w.root, ok)]); assert.deepEqual([q.code, q.err, q.out], [0, [], []], ok); }
  const b = world({ project_keys: ['ECO'], commit_key: { mode: 'block' } });
  const rb = await run(b.root, ['check', 'commit-msg', msgFile(b.root, 'no key\n')]);
  assert.equal(rb.code, 1); assert.equal(rb.err.length, 1);
  assert.equal((await run(b.root, ['check', 'commit-msg', path.join(b.root, 'missing')])).code, 0, 'an unreadable message file never blocks');
});

test('check --commits: share, per author, unkeyed subjects, exempt left out, default and explicit range', async () => {
  const w = world({ project_keys: ['ECO'] });
  commit(w.root, 'ECO-1 first', 'Ana'); commit(w.root, 'no key one', 'Ana'); commit(w.root, 'ECO-2 second', 'Ben'); commit(w.root, 'chore(deps): bump', 'Ben');
  const r = await run(w.root, ['check', '--commits']);
  const text = r.out.join('\n');
  assert.equal(r.code, 0);
  assert.match(text, /2 of 4 \(50%\)/); assert.match(text, /Ana: 1 \/ 2/); assert.match(text, /Ben: 1 \/ 1/); assert.match(text, /no key one/);
  assert.match(text, /plan/, 'the seed plan commit is counted as unkeyed');
  const ranged = await run(w.root, ['check', '--commits', 'HEAD~2..HEAD']);
  assert.match(ranged.out.join('\n'), /1 of 1 \(100%\)/);
  assert.equal((await run(w.root, ['check', '--commits', '--drift'])).code, 2);
  assert.equal((await run(w.root, ['check', '--commits', '--bogus'])).code, 2);
  assert.equal((await run(w.root, ['check', '--commits', '-x'])).code, 2);
  assert.equal((await run(w.root, ['check', '--commits', 'nosuchref..HEAD'])).code, 2);
  assert.equal(git(w.root, 'status', '--porcelain'), '', 'read-only');
});

test('check --commits: exit 1 only when min_share is set and not met', async () => {
  const lo = world({ project_keys: ['ECO'], commit_key: { min_share: 0.9 } });
  commit(lo.root, 'ECO-1 a'); commit(lo.root, 'nothing');
  const r = await run(lo.root, ['check', '--commits']);
  assert.equal(r.code, 1); assert.match(r.out.join('\n'), /min_share 0\.9: not met/);
  const ok = world({ project_keys: ['ECO'], commit_key: { min_share: 0.1 } });
  commit(ok.root, 'ECO-1 a');
  assert.equal((await run(ok.root, ['check', '--commits'])).code, 0);
});

test('setup githooks --commit-msg installs the hook, is idempotent, keeps an edited one, and uninstall removes only the template copy', async () => {
  const w = world();
  const dry = await run(w.root, ['setup', 'githooks', '--commit-msg', '--dry-run']);
  assert.ok(dry.out.includes('would write .githooks/commit-msg'));
  assert.equal((await run(w.root, ['setup', 'githooks'])).out.some((l) => /^(wrote|would write|unchanged|kept) .*commit-msg/.test(l)), false, 'not installed by default');
  const a = await run(w.root, ['setup', 'githooks', '--commit-msg']);
  assert.ok(a.out.includes('wrote .githooks/commit-msg'));
  assert.ok((await run(w.root, ['setup', 'githooks', '--commit-msg'])).out.includes('unchanged .githooks/commit-msg'));
  fs.appendFileSync(path.join(w.root, '.githooks/commit-msg'), '# mine\n');
  assert.ok((await run(w.root, ['setup', 'githooks', '--commit-msg'])).out.some((l) => l.startsWith('kept .githooks/commit-msg')));
  assert.match(fs.readFileSync(path.join(w.root, '.githooks/commit-msg'), 'utf8'), /# mine/);
  fs.writeFileSync(path.join(w.root, '.githooks/commit-msg'), fs.readFileSync(path.join(PLUGIN, 'templates/githooks/commit-msg'), 'utf8'));
  const u = await run(w.root, ['setup', 'uninstall', '--yes']);
  assert.equal(fs.existsSync(path.join(w.root, '.githooks/commit-msg')), false, u.out.join('\n'));
});

test('the hook script: blocks only on exit 1; missing plangraph, CI, an error and no argument never block', { skip: NO_SHIMS }, () => {
  const hook = path.join(PLUGIN, 'templates/githooks/commit-msg');
  const bin = fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? os.tmpdir()), 'ckb-'));
  const go = (code: number | null, env: Record<string, string> = {}, args: string[] = ['MSG']) => {
    if (code !== null) fs.writeFileSync(path.join(bin, 'plangraph'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
    return spawnSync('sh', [hook, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8' }).status;
  };
  try {
    assert.equal(go(null), 0, 'no plangraph');
    assert.equal(go(1), 1, 'the check refuses');
    assert.equal(go(0), 0); assert.equal(go(2), 0, 'an error of plangraph itself');
    assert.equal(go(1, { CI: 'true' }), 0, 'CI'); assert.equal(go(1, {}, []), 0, 'no message file argument');
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});

test('the hook script ends the whole path in the real command (end to end in a real repository)', { skip: NO_SHIMS }, async () => {
  const w = world({ project_keys: ['ECO'], commit_key: { mode: 'block' } });
  const text = fs.readFileSync(path.join(PLUGIN, 'templates/githooks/commit-msg'), 'utf8');
  assert.match(text, /plangraph check commit-msg "\$1"/); assert.ok(text.startsWith('#!/bin/sh\n'));
  assert.equal((await run(w.root, ['check', 'commit-msg', msgFile(w.root, 'x\n')])).code, 1);
});

test('check --commits also reports how many branches name a key, leaving the main branches out', async () => {
  const w = world({ project_keys: ['ECO'] });
  commit(w.root, 'ECO-1 first');
  git(w.root, 'branch', 'feature/ECO-7-login'); git(w.root, 'branch', 'feature/no-key'); git(w.root, 'branch', 'develop');
  const r = await run(w.root, ['check', '--commits']);
  assert.match(r.out.join('\n'), /branches naming a ticket key: 1 of 2 \(50%\)/);
});
