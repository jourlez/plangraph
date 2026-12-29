// plangraph ingest source, one run at a time (the run lock, .txn/ingest-source.lock). The two-run tests start a second run while the first is held inside its load (a git runner
// that waits at a gate, test/ingest-source-kit.ts), in this process and, for the lock file itself, against another process: with the lock the second run waits or stops, and what
// both runs read is all there afterwards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readHistory } from '../lib/history/index.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import { acquireLock } from '../lib/store.ts';
import { cleanup, gate, idOf, reposOf, space, until } from './ingest-source-kit.ts';
import type { Json } from './ingest-source-kit.ts';
import './helpers/account-home.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph'), STORE = pathToFileURL(path.join(import.meta.dirname, '../lib/store.ts')).href; // a file URL: Windows rejects a drive path as an import specifier
after(cleanup);
/** the lock file as an error line names it: from the workspace folder on (src/errors.ts), whole */
const NAMED_LOCK = `its lock file is .${path.sep}${path.join('.plangraph', '.txn', 'ingest-source.lock')}\n`;

test('two runs: the second waits for the first, and the rows, the people and the watermarks of both are there afterwards', async () => {
  const s = await space(2), g = gate('repo-0');
  const first = s.start(['ingest', 'source', 'git', '--unit', idOf(0)], g.exec);
  await g.reached; // the first run has read its caches and is inside the load of repo-0
  const second = s.start(['ingest', 'source', 'git', '--unit', idOf(1)]);
  let secondDone = false;
  void second.done.then(() => { secondDone = true; });
  await until('the second run to wait or to finish', () => secondDone || second.err.length > 0);
  assert.equal(secondDone, false, 'the second run finished while the first was still loading');
  assert.match(second.err.join('\n'), /^another ingest source run \(pid \d+\) is writing this graph: waiting for it to finish \(--no-wait stops instead\); its lock file is /);
  assert.ok(second.err.join('\n').includes(s.lock), 'the line names the lock file, so a person can remove a stale one');
  assert.deepEqual(reposOf(s), [], 'the second run has written nothing yet');
  g.open();
  assert.equal(await first.done, 0, first.err.join('\n'));
  assert.equal(await second.done, 0, second.err.join('\n'));
  assert.equal(second.err.length, 1, 'the wait is said once');
  assert.deepEqual(reposOf(s), [idOf(0), idOf(1)]);
  assert.deepEqual(s.live('person').map((p) => p.display_name).sort(), ['Ana Torres', 'Ben Okafor', 'Test Author'], 'nobody the other run found is marked gone');
  assert.deepEqual((readHistory(s.dir, 'person') as Json[]).filter((p) => p.gone !== undefined && p.gone !== null), []);
  assert.deepEqual(Object.keys(s.marks()).filter((k) => k.startsWith('git:')).sort(), [`git:${idOf(0)}`, `git:${idOf(1)}`], 'the watermark of each run is kept');
  const seen = JSON.parse(fs.readFileSync(path.join(s.dir, 'cache', 'source-identities.json'), 'utf8')) as { observations: unknown[] };
  assert.equal(JSON.stringify(seen).includes('ben.okafor') && JSON.stringify(seen).includes('ana.torres'), true, 'the identity observations of both runs are kept');
  assert.equal(fs.existsSync(s.lock), false);
  // nothing is left to read: a third run finds both repositories unchanged
  const third = await s.run(['ingest', 'source', 'git', '--json']);
  assert.equal(third.data.unchanged, true);
});

test('--no-wait: a run started while another holds the lock stops with exit 4 before it reads anything', async () => {
  const s = await space(2), g = gate('repo-0');
  const first = s.start(['ingest', 'source', 'git', '--unit', idOf(0)], g.exec);
  await g.reached;
  const before = s.calls.length;
  const second = await s.run(['ingest', 'source', 'git', '--unit', idOf(1), '--no-wait']);
  assert.equal(second.code, 4);
  assert.match(second.err.join('\n'), /another ingest source run \(pid \d+\) is writing this graph: nothing was read/);
  assert.match(second.err.join('\n'), /run it again without --no-wait to wait for that run/);
  assert.ok(`${second.err.join('\n')}\n`.includes(NAMED_LOCK), 'the refusal names the lock file');
  assert.equal(s.calls.length, before, 'no git process was started');
  // a dry run writes nothing: it neither waits nor is refused
  const dry = await s.run(['ingest', 'source', 'git', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.equal(dry.out[0], 'git: would load 2 units');
  g.open();
  assert.equal(await first.done, 0, first.err.join('\n'));
  assert.deepEqual(reposOf(s), [idOf(0)]);
  assert.equal((await s.run(['ingest', 'source', 'git', '--unit', idOf(1), '--no-wait'])).code, 0, 'the lock is free again');
});

test('the lock is released when a run fails, and one left by a process that is gone is taken over', async () => {
  const s = await space(1);
  const broken = await s.run(['ingest', 'source', 'git'], async (d, a, o) => { if (a[0] === 'for-each-ref') throw new Error('git is broken'); return nodeGitExec(d, a, o); });
  assert.equal(broken.code, 1);
  assert.equal(fs.existsSync(s.lock), false);
  assert.equal((await s.run(['ingest', 'source', 'git', '--unit', 'local/nope'])).code, 2);
  assert.equal(fs.existsSync(s.lock), false, 'also when the command stops with a usage error');
  // a run that was killed: its lock names a process that does not exist and is older than the 30 seconds a live owner is given
  fs.writeFileSync(s.lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: 'x'.repeat(24) }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(s.lock, old, old);
  const r = await s.run(['ingest', 'source', 'git', '--no-wait']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(reposOf(s), [idOf(0)]);
  assert.equal(fs.existsSync(s.lock), false);
});

test('a lock whose owner is gone is not called a running run: with --no-wait the refusal says when it is free, and a waiting run says it takes the lock over', async () => {
  const s = await space(1), dead = 2 ** 22 + 12345;
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  const leave = (ageMs: number): void => { fs.writeFileSync(s.lock, JSON.stringify({ pid: dead, token: 'x'.repeat(24) })); const at = new Date(Date.now() - ageMs); fs.utimesSync(s.lock, at, at); };
  leave(0);
  const refused = await s.run(['ingest', 'source', 'git', '--no-wait']), text = refused.err.join('\n');
  assert.equal(refused.code, 4);
  assert.match(text, new RegExp(`an earlier ingest source run \\(pid ${dead}\\) ended without releasing its lock: nothing was read`));
  assert.match(text, /run it again in 30 seconds/);
  assert.doesNotMatch(text, /is writing this graph/);
  assert.ok(text.includes(NAMED_LOCK), text);
  leave(24_000);
  const waited = await s.run(['ingest', 'source', 'git']);
  assert.equal(waited.code, 0, waited.err.join('\n'));
  assert.equal(waited.err.length, 1, 'said once');
  assert.match(waited.err[0] as string, new RegExp(`^an earlier ingest source run \\(pid ${dead}\\) ended without releasing its lock: waiting until the lock is 30 seconds old, then taking it over`));
  assert.deepEqual(reposOf(s), [idOf(0)]);
});

test('the refusal names the whole lock file, also in a folder with a long path, for a run that is there and for one that is gone', async (t) => {
  const long = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-long-')), 'x'.repeat(100)), was = process.env.TMPDIR;
  fs.mkdirSync(long);
  process.env.TMPDIR = long; // os.tmpdir() reads it on each call
  t.after(() => { if (was === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = was; fs.rmSync(path.dirname(long), { recursive: true, force: true }); });
  const s = await space(1);
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  for (const pid of [process.pid, 2 ** 22 + 12345]) {
    fs.writeFileSync(s.lock, JSON.stringify({ pid, token: 'x'.repeat(24) }));
    const r = await s.run(['ingest', 'source', 'git', '--no-wait']);
    assert.equal(r.code, 4);
    assert.ok(`${r.err.join('\n')}\n`.includes(NAMED_LOCK), r.err.join('\n'));
  }
});

test('a run that dies while another waits for it: the waiting run says so too, then takes over', async () => {
  const s = await space(1);
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(s.lock, JSON.stringify({ pid: holder.pid, token: 'x'.repeat(24) }));
  const at = new Date(Date.now() - 22_000); fs.utimesSync(s.lock, at, at);
  const waiting = s.start(['ingest', 'source', 'git']);
  await until('the waiting line', () => waiting.err.length > 0);
  assert.match(waiting.err[0] as string, /is writing this graph: waiting for it to finish/);
  holder.kill('SIGKILL');
  assert.equal(await waiting.done, 0, waiting.err.join('\n'));
  assert.equal(waiting.err.length, 2);
  assert.match(waiting.err[1] as string, /ended without releasing its lock: waiting until the lock is 30 seconds old/);
});

test('two processes: the command line waits for a lock another process holds, then runs; with --no-wait it exits 4', async () => {
  const s = await space(1);
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  const env = { ...process.env, ...s.env };
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireLock } from ${JSON.stringify(STORE)}; const l = acquireLock(${JSON.stringify(s.lock)}); process.stdout.write('held\\n'); process.stdin.once('data', () => { l[Symbol.dispose](); process.exit(0); });`], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((resolve) => { holder.stdout.once('data', () => { resolve(); }); });
    const refused = spawnSync(process.execPath, [BRAIN, 'ingest', 'source', 'git', '--no-wait'], { cwd: s.ws, env, encoding: 'utf8' });
    assert.equal(refused.status, 4, refused.stderr);
    assert.match(refused.stderr, new RegExp(`another ingest source run \\(pid ${holder.pid}\\) is writing this graph: nothing was read`));
    assert.deepEqual(reposOf(s), []);
    const waiter = spawn(process.execPath, [BRAIN, 'ingest', 'source', 'git'], { cwd: s.ws, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '', outText = '';
    waiter.stderr.on('data', (b: Buffer) => { errText += b.toString('utf8'); });
    waiter.stdout.on('data', (b: Buffer) => { outText += b.toString('utf8'); });
    const exited = new Promise<number | null>((resolve) => { waiter.once('exit', (c) => { resolve(c); }); });
    await until('the waiting line', () => errText.includes('waiting for it to finish'), 60_000);
    assert.deepEqual(reposOf(s), [], 'nothing is written while the other process holds the lock');
    holder.stdin.write('go\n');
    assert.equal(await exited, 0, errText);
    assert.match(outText, /git: 1 unit \(full\)/);
    assert.deepEqual(reposOf(s), [idOf(0)]);
  } finally { holder.kill(); }
});

test('the lock holder is this process: acquireLock and the command agree on the file', async () => {
  const s = await space(1);
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  { using _held = acquireLock(s.lock); assert.equal((await s.run(['ingest', 'source', 'git', '--no-wait'])).code, 4); }
  assert.equal((await s.run(['ingest', 'source', 'git', '--no-wait'])).code, 0);
});

test('the wait for another run has an end: exit 4 that names the lock file, and nothing is read', async () => {
  const s = await space(1);
  fs.mkdirSync(path.dirname(s.lock), { recursive: true });
  using _held = acquireLock(s.lock); // held by this process: alive, like a pid that another program has taken over
  const before = s.calls.length;
  const r = await s.run(['ingest', 'source', 'git'], undefined, { runLockMaxWaitMs: 0 });
  assert.equal(r.code, 4, r.err.join('\n'));
  assert.match(r.err.join('\n'), /gave up after waiting 0 minutes, nothing was read; its lock file is /);
  assert.equal(s.calls.length, before);
});
