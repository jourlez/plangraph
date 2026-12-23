// The scheduled refresh (field report of 2026-12-23): a mark of any size survives a reload; a repository whose refs did not change is not read
// again; a history write waits out another process that holds the store lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { watermarkStore } from '../lib/sources/state.ts';
import { MARK_MAX } from '../lib/sources/git/watermark.ts';
import { createGitSource, memoryWatermarks } from '../lib/sources/git/index.ts';
import { retryLocked } from '../lib/sources/history-sink.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { pool } from '../lib/pool.ts';
import { acme, commit, git, makeCtx, recordingExec } from './sources-git-kit.ts';

test('a mark of 600 distinct tips is saved and loaded again unchanged', () => {
  const value = Array.from({ length: 600 }, (_, i) => i.toString(16).padStart(40, 'a')).join(',');
  const first = watermarkStore(null, { full: false });
  first.set('git:local/big', value);
  const again = watermarkStore(JSON.parse(JSON.stringify(first.changed())), { full: false });
  assert.equal(again.get('git:local/big'), value);
});

test('a second run with no new commits or refs reads no history; a new commit, a new branch or a week passing reads again', async () => {
  const c = acme(), marks = memoryWatermarks(), sink = memorySink();
  const load = async (now?: string) => {
    const rec = recordingExec(c.root), source = createGitSource({ roots: [c.api], watermarks: marks, exec: rec }), ctx = makeCtx(now);
    const units = await source.plan(ctx);
    const before = rec.calls.length, run = await source.load(units[0]!, sink, ctx);
    return { run, commands: rec.calls.slice(before).map((x) => x.args.find((a, i) => a !== '-c' && x.args[i - 1] !== '-c') ?? '') };
  };
  await load();
  const quiet = await load();
  assert.deepEqual(quiet.run.errors, []);
  assert.ok(!quiet.commands.some((x) => x === 'log' || x === 'rev-list' || x === 'ls-tree' || x === 'cat-file'), `ran: ${quiet.commands.join(' ')}`);
  assert.deepEqual(quiet.run.written, { added: 0, changed: 0, same: 0 });
  git(c.api, 'branch', 'feature/ACME-9');
  assert.ok((await load()).commands.includes('log'), 'a new ref on an old commit is a change');
  commit(c.api, 'ACME-10 more');
  assert.equal((await load()).run.written.added > 0, true);
  assert.ok((await load('2026-06-25T00:00:00.000Z')).commands.includes('log'), 'branch ages move with time, so the repo row is rebuilt after a week');
});

test('a locked store is retried until it is free; another error and an exhausted budget are thrown', async () => {
  let n = 0;
  const locked = (): never => { throw new Error('could not take lock lock: locked by pid 22148'); };
  assert.equal(await retryLocked(() => (++n < 3 ? locked() : 'ok'), { attempts: 5, pauseMs: 1 }), 'ok');
  await assert.rejects(retryLocked(locked, { attempts: 2, pauseMs: 1 }), /locked by pid 22148/);
  let other = 0;
  await assert.rejects(retryLocked(() => { other++; throw new Error('boom'); }, { attempts: 5, pauseMs: 1 }), /boom/);
  assert.equal(other, 1);
});

test('a mark over the limit is not kept, and it takes the older one with it', () => {
  const marks = watermarkStore(null, { full: false });
  marks.set('git:local/big', 'a'.repeat(40));
  marks.set('git:local/big', 'a'.repeat(MARK_MAX + 1));
  assert.equal(marks.get('git:local/big'), undefined);
  assert.deepEqual(marks.changed(), { v: 1, marks: {} });
});

test('a mark without the rows it stands for is not trusted: removed history is read again in full', async () => {
  const c = acme(), marks = memoryWatermarks();
  const load = async (sink: ReturnType<typeof memorySink>) => {
    const source = createGitSource({ roots: [c.api], watermarks: marks }), ctx = makeCtx();
    return source.load((await source.plan(ctx))[0]!, sink, ctx);
  };
  const first = await load(memorySink());
  const again = await load(memorySink()); // the history tier was reverted or cleaned; the mark in cache/ survived
  assert.equal(again.fetched, first.fetched);
  assert.equal(again.written.added, first.written.added);
});

test('clones read several at a time give the same rows as one at a time', async () => {
  const worlds = [acme(), acme()], roots = worlds.flatMap((c) => [c.api, c.root]);
  const load = async (concurrency: number) => {
    const sink = memorySink(), ctx = makeCtx();
    const source = createGitSource({ roots, concurrency });
    const units = await source.plan(ctx);
    assert.equal(source.concurrency, concurrency);
    const runs = await pool(units, concurrency, (u) => source.load(u, sink, ctx));
    assert.deepEqual(runs.flatMap((r) => r.errors), []);
    return JSON.stringify(sink.kinds().sort().map((k) => [...sink.rows(k)].sort((a, b) => a.id.localeCompare(b.id))));
  };
  assert.equal(await load(4), await load(1));
});
