// Task 7b/7c: the unattended refresh. `maintain hook` in PostToolUse mode (after git commands and plan edits), `maintain refresh --max-age`, and `--if-changed`.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { cleanup, git, run, tmp, world } from './helpers/hook-world.ts';
import { changesCheckout } from '../src/commands/hook-prompt.ts';
import { INDEX_FILE } from '../src/db.ts';

after(cleanup);
const post = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input, cwd: '/x', ...extra });
const bash = (command: string): string => post('Bash', { command });
const editTicket = (dir: string): void => {
  const tdir = path.join(dir, 'nodes', 'ticket'), f = path.join(tdir, fs.readdirSync(tdir, { recursive: true, encoding: 'utf8' }).find((x) => x.endsWith('.pg')) as string);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('summary "ticket 1"', 'summary "renamed"'));
};
const silent = (r: { code: number | string; out: string[]; err: string[] }): void => { assert.equal(r.code, 0); assert.deepEqual(r.out.filter(Boolean), []); assert.deepEqual(r.err, []); };
const files = (root: string): Map<string, string> => { const m = new Map<string, string>(); for (const f of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) { if (f.startsWith('.git/') || f === '.git') continue; const p = path.join(root, f); if (fs.statSync(p).isFile()) m.set(f, fs.readFileSync(p, 'latin1')); } return m; };
async function built() { const w = world(); assert.equal((await run(w.root, ['maintain', 'build'])).code, 0); assert.equal((await run(w.root, ['docs', 'build'])).code, 0); return w; }
const staleNow = async (root: string): Promise<boolean> => (await run(root, ['status', '--line'])).err.join('').includes('STALE') || (await run(root, ['ticket', 'ABC-1'])).code !== 0;

test('git merge after a hand edit: index fresh, marker written, stale region rebuilt, a hand-edited region elsewhere untouched, nothing printed', async () => {
  const w = await built();
  const status = path.join(w.root, 'docs/plangraph/status.md'), mine = fs.readFileSync(status, 'utf8').replace('Tickets', 'My tickets');
  fs.writeFileSync(status, mine);
  editTicket(w.dir); assert.equal(await staleNow(w.root), true);
  silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git merge feature') }));
  assert.equal(await staleNow(w.root), false);
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')));
  assert.ok(fs.readFileSync(path.join(w.root, 'docs/plangraph/roadmap.md'), 'utf8').includes('renamed'), 'the stale region was rebuilt');
  assert.equal(fs.readFileSync(status, 'utf8'), mine, 'the hand edit is byte-identical');
  assert.equal((await run(w.root, ['docs', 'check', '--ci'])).code, 0);
});

test('commands that change nothing, and plangraph commands, do nothing', async () => {
  const w = await built(); editTicket(w.dir);
  const before = files(w.root);
  for (const c of ['ls -la', 'git status', 'git diff', 'git log --oneline', 'echo git merge x', 'plangraph status', 'git merge x && plangraph status']) silent(await run(w.root, ['maintain', 'hook'], { stdin: bash(c) }));
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), false);
  assert.deepEqual(files(w.root), before);
});

test('the git parser: pull after cd, env prefix, -C, but not echo, log or a plangraph line', () => {
  for (const c of ['cd x && git pull origin main', 'FOO=1 git checkout -b x', 'git -C sub merge y', 'git -c a=b rebase main', 'git stash; ls', 'ls | git am p']) assert.equal(changesCheckout(c), true, c);
  for (const c of ['echo git merge', 'git log', 'git status', 'git diff HEAD', 'git merge x; plangraph status', '', 'gitk merge']) assert.equal(changesCheckout(c), false, c);
});

test('an edit inside the graph directory refreshes (also through a symlink pointing in); outside, and dot-dot, do not', async () => {
  const w = await built(); editTicket(w.dir);
  const inside = path.join(w.dir, 'config.json');
  for (const f of [path.join(w.root, 'src', 'x.ts'), path.join(w.dir, '..', 'x'), '/etc/hosts']) { silent(await run(w.root, ['maintain', 'hook'], { stdin: post('Edit', { file_path: f }) })); assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), false, f); }
  const link = path.join(tmp(), 'link'); fs.symlinkSync(w.dir, link);
  silent(await run(w.root, ['maintain', 'hook'], { stdin: post('Write', { file_path: path.join(link, 'config.json') }) }));
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), 'through a symlink that points in');
  fs.rmSync(path.join(w.dir, 'cache', 'refresh.at')); editTicket(w.dir);
  silent(await run(w.root, ['maintain', 'hook'], { stdin: post('Edit', { file_path: inside }) }));
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')));
});

test('the options off, a kill switch and no graph directory do nothing; a missing graph directory is fast', async () => {
  const w = await built(); editTicket(w.dir);
  for (const env of [{ CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'off' }, { PLANGRAPH_AUTO_REFRESH: 'off' }, { PLANGRAPH_AUTO: 'off' }]) { silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git pull'), env })); assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), false, JSON.stringify(env)); }
  const empty = tmp(); git(empty, 'init', '-q');
  const t = process.hrtime.bigint(); silent(await run(empty, ['maintain', 'hook'], { stdin: bash('git pull') }));
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 500);
});

test('malformed, empty and 1 MiB stdin: exit 0, nothing written; a corrupt index stays silent', async () => {
  const w = await built(); editTicket(w.dir);
  for (const stdin of ['{not json', '', 'x'.repeat(1 << 20), 'null', '[]']) silent(await run(w.root, ['maintain', 'hook'], { stdin }));
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), false);
  fs.writeFileSync(path.join(w.dir, INDEX_FILE), 'garbage');
  silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git pull') }));
});

test('a live lock stops the run; a lock older than 60 s is taken over', async () => {
  const w = await built(); editTicket(w.dir);
  const lock = path.join(w.dir, 'cache', 'refresh.lock'); fs.writeFileSync(lock, '');
  silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git pull') }));
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')), false); assert.ok(fs.existsSync(lock), 'the live lock is not ours to remove');
  const old = new Date(Date.now() - 120_000); fs.utimesSync(lock, old, old);
  silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git pull') }));
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at'))); assert.equal(fs.existsSync(lock), false, 'removed after the run');
});

test('no network: fetch and sockets are stubbed to throw and the refresh still completes; subagent fields change nothing', async () => {
  const w = await built(); editTicket(w.dir);
  const f = globalThis.fetch; globalThis.fetch = (() => { throw new Error('network'); }) as never;
  const c = mock.method(net.Socket.prototype, 'connect', () => { throw new Error('network'); });
  try { silent(await run(w.root, ['maintain', 'hook'], { stdin: post('Bash', { command: 'git merge x' }, { agent_id: 'a1', agent_type: 'general-purpose' }) })); } finally { globalThis.fetch = f; c.mock.restore(); }
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at'))); assert.equal(await staleNow(w.root), false);
});

test('the consent hook does not see the refresh: a git merge passes consent, and the PostToolUse refresh still completes', async () => {
  const w = await built(); editTicket(w.dir);
  const pre = await run(w.root, ['maintain', 'consent-hook'], { stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git merge x' }, cwd: w.root, permission_mode: 'default' }) });
  assert.ok(!pre.out.join('').includes('"deny"'));
  silent(await run(w.root, ['maintain', 'hook'], { stdin: bash('git merge x') }));
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')));
});

test('maintain refresh --max-age: the second run does nothing; --max-age 0 always runs; a bad value is a usage error', async () => {
  const w = await built(); const db = path.join(w.dir, INDEX_FILE);
  const args = ['maintain', 'refresh', '--fast', '--quiet', '--max-age', '600'];
  silent(await run(w.root, args)); assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')));
  const m1 = fs.statSync(db).mtimeMs; editTicket(w.dir);
  silent(await run(w.root, args)); assert.equal(fs.statSync(db).mtimeMs, m1, 'inside the max age: skipped even though the plan changed');
  silent(await run(w.root, ['maintain', 'refresh', '--fast', '--quiet', '--max-age', '0'])); assert.notEqual(fs.statSync(db).mtimeMs, m1);
  assert.equal((await run(w.root, ['maintain', 'refresh', '--max-age', '-1'])).code, 2);
  assert.equal((await run(w.root, ['maintain', 'refresh', '--max-age', 'x'])).code, 2);
});

test('maintain refresh --if-changed: no change is a no-op that opens no database; a plain git commit and a plan edit each trigger a refresh; --if-changed wins over --max-age', async () => {
  const w = await built(); const db = path.join(w.dir, INDEX_FILE), args = ['maintain', 'refresh', '--fast', '--quiet', '--if-changed'];
  silent(await run(w.root, args)); const m1 = fs.statSync(db).mtimeMs;
  const t = process.hrtime.bigint(); silent(await run(w.root, args)); assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 500);
  assert.equal(fs.statSync(db).mtimeMs, m1);
  fs.writeFileSync(path.join(w.root, 'new.txt'), 'x'); git(w.root, 'add', '-A'); git(w.root, 'commit', '-qm', 'plain git, no hook');
  const fp1 = fs.readFileSync(path.join(w.dir, 'cache', 'refresh.fp'), 'utf8');
  silent(await run(w.root, args)); assert.notEqual(fs.readFileSync(path.join(w.dir, 'cache', 'refresh.fp'), 'utf8'), fp1, 'the commit moved the fingerprint');
  const fp2 = fs.readFileSync(path.join(w.dir, 'cache', 'refresh.fp'), 'utf8'); editTicket(w.dir);
  silent(await run(w.root, [...args, '--max-age', '600'])); assert.notEqual(fs.readFileSync(path.join(w.dir, 'cache', 'refresh.fp'), 'utf8'), fp2);
  assert.equal(await staleNow(w.root), false);
});
