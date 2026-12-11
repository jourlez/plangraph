// Teeth for src/commands/refresh-auto.ts (policyFor, the refresh marker, the lock, the stat fingerprint): every case fails on the one-line mutant it was written for.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, tmp } from './helpers/hook-world.ts';
import { wsRepo } from './helpers/bootstrap-repo.ts';
import { makeContext } from '../src/context.ts';
import { fingerprint, lastRefreshAgeSeconds, markRefreshed, policyFor, storedFingerprint, storeFingerprint, withLock } from '../src/commands/refresh-auto.ts';
import type { Ctx } from '../src/context.ts';

after(cleanup);
const io = { out: () => {}, err: () => {}, raw: () => {} } as never;
const ctxAt = (root: string, now = new Date('2026-11-20T10:00:00Z'), env: Record<string, string> = {}): Ctx => makeContext({ cwd: root, env: { PATH: process.env.PATH, HOME: root, LC_ALL: 'C', ...env }, now: () => now, io }) as unknown as Ctx;
const put = (f: string, text = 'x'): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const touch = (f: string, secondsAgo: number): void => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(f, t, t); };

// ---------- policyFor ----------
test('policyFor: the user file is looked up under an absolute XDG_CONFIG_HOME, else $HOME/.config, read up to 64 bytes', () => {
  const home = tmp(), xdg = tmp(), off = (base: string): void => put(path.join(base, 'plangraph', 'auto'), 'off\n');
  assert.equal(policyFor({ HOME: home }).killedBy, null);
  off(path.join(home, '.config')); assert.equal(policyFor({ HOME: home }).killedBy, 'user file ~/.config/plangraph/auto');
  assert.equal(policyFor({ HOME: home, XDG_CONFIG_HOME: 'relative-dir' }).killedBy, 'user file ~/.config/plangraph/auto', 'a relative XDG_CONFIG_HOME is ignored');
  const home2 = tmp(); off(xdg); assert.equal(policyFor({ HOME: home2, XDG_CONFIG_HOME: xdg }).killedBy, 'user file ~/.config/plangraph/auto', 'an absolute one is used');
  assert.equal(policyFor({ HOME: home, XDG_CONFIG_HOME: tmp() }).killedBy, null, 'and replaces $HOME/.config');
  const wide = tmp(); put(path.join(wide, '.config', 'plangraph', 'auto'), `${' '.repeat(60)}off`); assert.equal(policyFor({ HOME: wide }).killedBy, 'user file ~/.config/plangraph/auto', 'off at byte 61 is read');
  const far = tmp(); put(path.join(far, '.config', 'plangraph', 'auto'), `${' '.repeat(100)}off`); assert.equal(policyFor({ HOME: far }).killedBy, null, 'off past byte 64 is not');
});

test('policyFor: a link or a directory named auto is not read; the descriptor it opens is closed', () => {
  const home = tmp(), d = path.join(home, '.config', 'plangraph'); fs.mkdirSync(d, { recursive: true });
  put(path.join(home, 'real'), 'off'); fs.symlinkSync(path.join(home, 'real'), path.join(d, 'auto')); assert.equal(policyFor({ HOME: home }).killedBy, null);
  const dir = tmp(); fs.mkdirSync(path.join(dir, '.config', 'plangraph', 'auto'), { recursive: true }); assert.equal(policyFor({ HOME: dir }).killedBy, null);
  const ok = tmp(); put(path.join(ok, '.config', 'plangraph', 'auto'), 'off');
  const opened: number[] = [], closed: number[] = [], oo = fs.openSync.bind(fs), oc = fs.closeSync.bind(fs);
  const a = mock.method(fs, 'openSync', ((...x: unknown[]) => { const fd = (oo as (...y: unknown[]) => number)(...x); if (String(x[0]).endsWith(path.join('plangraph', 'auto'))) opened.push(fd); return fd; }) as never);
  const b = mock.method(fs, 'closeSync', ((fd: number) => { closed.push(fd); return oc(fd); }) as never);
  try { assert.equal(policyFor({ HOME: ok }).killedBy, 'user file ~/.config/plangraph/auto'); } finally { a.mock.restore(); b.mock.restore(); }
  assert.equal(opened.length, 1); assert.ok(closed.includes(opened[0] as number), 'the file descriptor is closed');
});

// ---------- the marker ----------
test('lastRefreshAgeSeconds and markRefreshed: null when absent or garbled, seconds otherwise, never negative; the marker is private and exact', () => {
  const root = tmp(), now = new Date('2026-11-20T10:00:00Z'), c = ctxAt(root, now), marker = path.join(c.dir, 'cache', 'refresh.at');
  assert.equal(lastRefreshAgeSeconds(c), null);
  put(marker, 'garbage\n'); assert.equal(lastRefreshAgeSeconds(c), null);
  put(marker, '2026-11-20T09:58:30Z\n'); assert.equal(lastRefreshAgeSeconds(c), 90);
  put(marker, '2026-11-20T10:05:00Z\n'); assert.equal(lastRefreshAgeSeconds(c), 0, 'a marker from the future is age 0');
  const fresh = tmp(), f = ctxAt(fresh, new Date('2026-11-20T10:00:00.789Z'));
  markRefreshed(f);
  const m = path.join(f.dir, 'cache', 'refresh.at');
  assert.equal(fs.readFileSync(m, 'utf8'), '2026-11-20T10:00:00Z\n'); assert.equal(fs.statSync(m).mode & 0o777, 0o600); assert.equal(fs.statSync(path.join(f.dir, 'cache')).mode & 0o777, 0o700);
  assert.equal(lastRefreshAgeSeconds(f), 0.789);
});

// ---------- the lock ----------
test('withLock: runs and returns true; a live lock returns false and is kept; a stale one is taken over; an unusable cache returns false; a lost race returns false', async () => {
  const root = tmp(), c = ctxAt(root), lock = path.join(c.dir, 'cache', 'refresh.lock');
  let ran = 0;
  assert.equal(await withLock(c, async () => { ran++; assert.ok(fs.existsSync(lock), 'held while it runs'); }), true); assert.equal(ran, 1); assert.equal(fs.existsSync(lock), false, 'released');
  assert.equal(await withLock(c, async () => { throw new Error('boom'); }).catch(() => 'threw'), 'threw'); assert.equal(fs.existsSync(lock), false, 'released after an error');
  put(lock, ''); touch(lock, 30);
  assert.equal(await withLock(c, async () => { ran++; }), false); assert.equal(ran, 1); assert.ok(fs.existsSync(lock), 'a 30 second old lock is live');
  touch(lock, 61); assert.equal(await withLock(c, async () => { ran++; }), true); assert.equal(ran, 2);
  put(lock, ''); touch(lock, 120);
  const orig = fs.rmSync.bind(fs), m = mock.method(fs, 'rmSync', ((p: string, ...rest: unknown[]) => (String(p).endsWith('refresh.lock') ? undefined : (orig as (...a: unknown[]) => unknown)(p, ...rest))) as never);
  try { assert.equal(await withLock(c, async () => { ran++; }), false, 'the stale lock could not be removed: not ours'); assert.equal(ran, 2); } finally { m.mock.restore(); }
  const bad = tmp(); put(path.join(bad, '.plangraph'), 'a file where the graph directory should be');
  assert.equal(await withLock(ctxAt(bad), async () => { ran++; }), false); assert.equal(ran, 2);
});

// ---------- the fingerprint ----------
function world() { const root = wsRepo(); const c = ctxAt(root); put(path.join(c.dir, 'config.json'), '{}'); put(path.join(c.dir, 'nodes', 'a.pg'), 'a'); return { root, c, git: path.join(root, '.git') }; }
const changes = (c: Ctx, f: () => void): boolean => { const a = fingerprint(c); f(); return fingerprint(c) !== a; };

test('fingerprint: HEAD, the ref it names, packed-refs and the index each move it; nothing else of .git does', () => {
  const w = world(), ref = path.join(w.git, 'refs', 'heads', 'main');
  assert.equal(fingerprint(w.c), fingerprint(w.c), 'stable');
  assert.equal(changes(w.c, () => touch(path.join(w.git, 'HEAD'), 500)), true, 'HEAD');
  assert.equal(changes(w.c, () => touch(ref, 600)), true, 'the ref HEAD names');
  assert.equal(changes(w.c, () => put(path.join(w.git, 'packed-refs'), '# pack-refs\n')), true, 'packed-refs');
  assert.equal(changes(w.c, () => touch(path.join(w.git, 'index'), 700)), true, 'the index');
  assert.equal(changes(w.c, () => put(path.join(w.git, 'COMMIT_EDITMSG'), 'other')), false, 'other .git files do not');
});

test('fingerprint: only a plain ref line counts: no .. traversal, no prefix or trailing text, a long HEAD is read to 256 bytes', () => {
  const w = world(), head = path.join(w.git, 'HEAD'), ref = path.join(w.git, 'refs', 'heads', 'main'), victim = path.join(w.root, 'victim');
  put(victim);
  fs.writeFileSync(head, 'ref: refs/../../victim\n'); assert.equal(changes(w.c, () => touch(victim, 900)), false, 'a ref with .. is never followed out of .git');
  fs.writeFileSync(head, 'xref: refs/heads/main\n'); assert.equal(changes(w.c, () => touch(ref, 800)), false, 'text before ref: is not a ref line');
  fs.writeFileSync(head, 'ref: refs/heads/main junk\n'); assert.equal(changes(w.c, () => touch(ref, 810)), false, 'text after the ref is not a ref line');
  fs.writeFileSync(head, `ref: refs/heads/main${' '.repeat(300)}zzz\n`); assert.equal(changes(w.c, () => touch(ref, 820)), true, 'the first 256 bytes decide');
  fs.writeFileSync(head, 'ref: refs/heads/main\n'); assert.equal(changes(w.c, () => touch(ref, 830)), true);
});

test('fingerprint: the graph directory is walked (cache, the index files and .txn at its top are skipped, a cache directory deeper is not)', () => {
  const w = world(), d = w.c.dir;
  assert.equal(changes(w.c, () => put(path.join(d, 'nodes', 'a.pg'), 'changed')), true);
  assert.equal(changes(w.c, () => put(path.join(d, 'nodes', 'b.pg'), 'new')), true, 'a new file');
  assert.equal(changes(w.c, () => put(path.join(d, 'nodes', 'cache', 'x'), 'deeper')), true, 'a cache directory below the top is part of the graph');
  assert.equal(changes(w.c, () => put(path.join(d, 'cache', 'x'), 'derived')), false, 'cache');
  assert.equal(changes(w.c, () => put(path.join(d, 'plangraph.sqlite'), 'db')), false, 'the index');
  assert.equal(changes(w.c, () => put(path.join(d, 'plangraph.sqlite-wal'), 'db')), false, 'its journal');
  assert.equal(changes(w.c, () => put(path.join(d, '.txn', 'y'), 'txn')), false, '.txn');
  assert.equal(changes(w.c, () => put(path.join(d, 'cache', 'jira.jsonl'), '{}')), true, 'the tracker cache is the one exception');
});

test('storedFingerprint and storeFingerprint: null before, the fingerprint after, private', () => {
  const w = world();
  assert.equal(storedFingerprint(w.c), null);
  storeFingerprint(w.c);
  assert.equal(storedFingerprint(w.c), fingerprint(w.c));
  assert.equal(fs.statSync(path.join(w.c.dir, 'cache', 'refresh.fp')).mode & 0o777, 0o600);
});

// ---------- the fingerprint walk: depth, entry cap, order, what a stat holds ----------
test('fingerprint: the walk goes 5 directory levels down, no further', () => {
  const w = world(), deep = (n: number): string => path.join(w.c.dir, ...Array.from({ length: n }, (_, i) => `n${i + 1}`), 'f.txt');
  put(deep(6), 'a'); put(deep(2), 'a');
  const edit = (f: string): void => { const t = fs.statSync(f).mtime; fs.writeFileSync(f, 'longer content'); fs.utimesSync(f, t, t); }; // same mtime, new size: a directory's own mtime does not move
  assert.equal(changes(w.c, () => edit(deep(2))), true, 'level 2 is read');
  assert.equal(changes(w.c, () => edit(deep(6))), false, 'a file below the 5th level is not read');
});

test('fingerprint: at most 20,000 entries, in name order, however the directory lists them', () => {
  const w = world(), names = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => `f${String(i + from).padStart(6, '0')}`);
  const listed = (ls: string[]): { restore: () => void } => {
    const orig = fs.readdirSync.bind(fs);
    const m = mock.method(fs, 'readdirSync', ((d: string, ...rest: unknown[]) => (d === w.c.dir ? ls.map((name) => ({ name, isDirectory: () => false })) : (orig as (...a: unknown[]) => unknown)(d, ...rest))) as never);
    return { restore: () => m.mock.restore() };
  };
  const fp = (ls: string[]): string => { const l = listed(ls); try { return fingerprint(w.c); } finally { l.restore(); } };
  const base = names(20_001);
  assert.equal(fp([...base].reverse()), fp(base), 'sorted by name');
  const at = (i: number): string[] => base.map((n, j) => (j === i ? 'z-changed' : n));
  assert.notEqual(fp(at(19_999)), fp(base), 'the 20,000th entry counts');
  assert.equal(fp(at(20_000)), fp(base), 'the 20,001st does not');
});

test('fingerprint: a stat is the modification time and the size, each alone enough to move it', () => {
  const w = world(), f = path.join(w.c.dir, 'nodes', 'a.pg'), t = new Date('2026-01-01T00:00:00Z');
  fs.writeFileSync(f, 'aaa'); fs.utimesSync(f, t, t);
  assert.equal(changes(w.c, () => { fs.writeFileSync(f, 'aaaa'); fs.utimesSync(f, t, t); }), true, 'size only');
  assert.equal(changes(w.c, () => fs.utimesSync(f, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'))), true, 'mtime only');
});

// ---------- autoRefresh and refreshIfChanged ----------
import { AUTO_REFRESH_BUDGET_MS, autoRefresh, refreshIfChanged } from '../src/commands/refresh-auto.ts';
import { run, world as planWorld } from './helpers/hook-world.ts';

const builtWorld = async () => { const w = planWorld(); assert.equal((await run(w.root, ['maintain', 'build'])).code, 0); assert.equal((await run(w.root, ['docs', 'build'])).code, 0); return w; };
const rename = (dir: string): void => { const tdir = path.join(dir, 'nodes', 'ticket'), f = path.join(tdir, fs.readdirSync(tdir, { recursive: true, encoding: 'utf8' }).find((x) => x.endsWith('.pg')) as string); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('summary "ticket 1"', 'summary "renamed"')); };
const roadmap = (root: string): string => fs.readFileSync(path.join(root, 'docs/plangraph/roadmap.md'), 'utf8');

test('autoRefresh: the budget is 20 seconds, nothing is created without a graph directory, and it never throws', async () => {
  assert.equal(AUTO_REFRESH_BUDGET_MS, 20_000);
  const root = tmp(); git(root, 'init', '-q'); const c = ctxAt(root);
  assert.equal(await autoRefresh(c), false); assert.equal(fs.existsSync(path.join(root, '.plangraph')), false, 'no directory is made for a graph that is not there');
  let n = 0; const flaky = new Proxy(ctxAt((await builtWorld()).root), { get: (t, k, r) => { if (k === 'dir' && ++n > 1) throw new Error('boom'); return Reflect.get(t, k, r); } }) as Ctx;
  assert.equal(await autoRefresh(flaky), false);
});

test('autoRefresh: marker and fingerprint after a refresh, none after a failed one; stale documents rebuilt only while the budget lasts and only when a document exists; silent', async () => {
  const w = await builtWorld(), out: string[] = [], c = makeContext({ cwd: w.root, env: { PATH: process.env.PATH, HOME: w.root, LC_ALL: 'C' }, io: { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: (s: string) => out.push(s) } as never }) as unknown as Ctx;
  rename(w.dir); const before = roadmap(w.root);
  assert.equal(await autoRefresh(c), true);
  assert.ok(roadmap(w.root).includes('renamed') && !before.includes('renamed'), 'the stale document was rebuilt');
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', 'refresh.at')) && storedFingerprint(c) === fingerprint(c), 'marker and fingerprint');
  assert.deepEqual(out, [], 'nothing printed');
  // an exhausted budget: the index step runs, the documents wait
  const late = await builtWorld(); rename(late.dir); assert.equal((await run(late.root, ['maintain', 'build'])).code, 0); const lateBefore = roadmap(late.root);
  assert.equal(await autoRefresh(ctxAt(late.root), { budgetMs: 0 }), true); assert.equal(roadmap(late.root), lateBefore, 'no budget left: documents untouched');
  // no document built yet: nothing is created
  const none = planWorld(); assert.equal((await run(none.root, ['maintain', 'build'])).code, 0);
  assert.equal(await autoRefresh(ctxAt(none.root)), true); assert.equal(fs.existsSync(path.join(none.root, 'docs')), false, 'a refresh builds no document');
  // a refresh that fails leaves no marker and stores no fingerprint
  const bad = await builtWorld(), badCtx = ctxAt(bad.root), failing = Object.assign(Object.create(Object.getPrototypeOf(badCtx)), badCtx, { refreshDeps: { beforeStep: () => { throw new Error('the index step fails'); } } }) as Ctx;
  await autoRefresh(failing); assert.equal(fs.existsSync(path.join(bad.dir, 'cache', 'refresh.at')), false, 'no marker after a failed refresh'); assert.equal(fs.existsSync(path.join(bad.dir, 'cache', 'refresh.fp')), false);
});

test('refreshIfChanged: only when the policy allows it and the fingerprint moved', async () => {
  const w = await builtWorld(), c = ctxAt(w.root), marker = path.join(w.dir, 'cache', 'refresh.at'), db = path.join(w.dir, 'plangraph.sqlite');
  storeFingerprint(c); fs.rmSync(marker, { force: true }); rename(w.dir);
  await refreshIfChanged(ctxAt(w.root, undefined, { PLANGRAPH_AUTO_REFRESH: 'off' })); assert.equal(fs.existsSync(marker), false, 'the option is off');
  await refreshIfChanged(ctxAt(w.root, undefined, { PLANGRAPH_AUTO: 'off' })); assert.equal(fs.existsSync(marker), false, 'killed');
  await refreshIfChanged(c); assert.equal(fs.existsSync(marker), true, 'changed: refreshed');
  fs.rmSync(marker); const m = fs.statSync(db).mtimeMs;
  await refreshIfChanged(c); assert.equal(fs.existsSync(marker), false, 'unchanged since the last refresh: nothing'); assert.equal(fs.statSync(db).mtimeMs, m);
  const empty = tmp(); git(empty, 'init', '-q'); await refreshIfChanged(ctxAt(empty)); assert.equal(fs.existsSync(path.join(empty, '.plangraph')), false);
});
