// Teeth for src/commands/bootstrap.ts: each case below fails when the line it guards is removed or loosened (checked by hand-made mutants, one per line).
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, run, tmp } from './helpers/hook-world.ts';
import { snapshot, wsRepo } from './helpers/bootstrap-repo.ts';
import { makeContext } from '../src/context.ts';
import { commands } from '../src/commands/bootstrap.ts';
import { fingerprint, storedFingerprint } from '../src/commands/refresh-auto.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

after(cleanup);
const BOOT = ['maintain', 'bootstrap', '--hook-json', 'SessionStart'];
const NOW = new Date(1795305600 * 1000).toISOString(); // SOURCE_DATE_EPOCH of the test runner
const exists = (...p: string[]): boolean => fs.existsSync(path.join(...p));
const bare = (files: Record<string, string> = {}): string => {
  const r = tmp(); git(r, 'init', '-q', '-b', 'main');
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(r, f)), { recursive: true }); fs.writeFileSync(path.join(r, f), t); }
  return r;
};
const seenOf = (root: string): string => path.join(path.dirname(root), '.pg-data', 'seen', crypto.createHash('sha1').update(fs.realpathSync.native(root)).digest('hex'));

test('an unknown hook event is silent: nothing is built', async () => {
  const root = wsRepo(), before = snapshot(root);
  for (const ev of ['Stop', 'sessionstart', '']) { const r = await run(root, ['maintain', 'bootstrap', '--hook-json', ev]); assert.deepEqual([r.code, r.out.filter(Boolean), r.err], [0, [], []]); }
  assert.equal(exists(root, '.plangraph'), false); assert.deepEqual(snapshot(root), before);
});

test('the command itself returns 0 when its work throws, and for an unknown event', async () => {
  const root = wsRepo(), out: string[] = [];
  const boom = (): never => { throw new Error('the hook output cannot be written'); }; // raised inside the work, after the graph is built
  const ctx = makeContext({ cwd: root, env: { PATH: process.env.PATH, HOME: root, PLANGRAPH_CARD: 'on', LC_ALL: 'C' }, io: { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: boom } as never });
  const run1 = (commands['maintain bootstrap'] as { run: (c: unknown, a: unknown) => Promise<number> }).run;
  assert.equal(await run1(ctx, { values: { 'hook-json': 'SessionStart' }, positionals: [] }), 0);
  assert.equal(exists(root, '.plangraph', 'cache', 'bootstrap.json'), true, 'the work ran up to the throw');
  assert.equal(await run1(ctx, { values: { 'hook-json': 'Other' }, positionals: [] }), 0);
});

test('an unsafe .plangraph (a regular file, a link out) is left as it is: no directory is created, the exclude file is not touched', async () => {
  for (const kind of ['file', 'link'] as const) {
    const root = wsRepo(), f = path.join(root, '.plangraph'), ex = path.join(root, '.git', 'info', 'exclude'), outside = tmp();
    if (kind === 'file') fs.writeFileSync(f, 'not a directory'); else fs.symlinkSync(outside, f);
    const exBefore = fs.readFileSync(ex, 'utf8'), made: string[] = [], orig = fs.mkdirSync.bind(fs);
    const m = mock.method(fs, 'mkdirSync', ((p: string, ...rest: unknown[]) => { made.push(String(p)); return (orig as (...a: unknown[]) => unknown)(p, ...rest); }) as never);
    try { assert.equal((await run(root, BOOT)).code, 0); } finally { m.mock.restore(); }
    assert.deepEqual(made.filter((p) => p.includes('.plangraph')), [], kind);
    assert.equal(fs.readFileSync(ex, 'utf8'), exBefore, kind); assert.deepEqual(fs.readdirSync(outside), [], kind);
    if (kind === 'file') assert.equal(fs.readFileSync(f, 'utf8'), 'not a directory');
  }
});

test('a committed .plangraph is refreshed when it changed, once, and --dry-run says so without doing it', async () => {
  const root = wsRepo(); assert.equal((await run(root, ['setup', 'init'])).code, 0);
  const dry = await run(root, ['maintain', 'bootstrap', '--dry-run']);
  assert.deepEqual(dry.out.filter(Boolean), ['would refresh when changed']);
  assert.equal(exists(root, '.plangraph', 'cache', 'refresh.fp'), false); assert.equal(exists(root, '.plangraph', 'plangraph.sqlite'), false);
  assert.equal((await run(root, BOOT)).code, 0);
  const db = path.join(root, '.plangraph', 'plangraph.sqlite');
  assert.ok(fs.statSync(db).isFile(), 'the index was refreshed'); assert.ok(exists(root, '.plangraph', 'cache', 'refresh.fp'));
  const m1 = fs.statSync(db).mtimeMs, fp = fs.readFileSync(path.join(root, '.plangraph', 'cache', 'refresh.fp'), 'utf8');
  assert.equal((await run(root, BOOT)).code, 0);
  assert.equal(fs.statSync(db).mtimeMs, m1, 'unchanged: not refreshed again'); assert.equal(fs.readFileSync(path.join(root, '.plangraph', 'cache', 'refresh.fp'), 'utf8'), fp);
});

test('only the default local graph directory is ever created: PLANGRAPH_DIR elsewhere, or a nested .plangraph, builds nothing', async () => {
  for (const dir of ['graphx', 'sub/.plangraph']) {
    const root = wsRepo(), before = snapshot(root);
    assert.equal((await run(root, BOOT, { env: { PLANGRAPH_DIR: dir } })).code, 0);
    assert.equal(exists(root, dir), false, dir); assert.equal(exists(root, '.plangraph'), false, dir); assert.deepEqual(snapshot(root), before);
  }
});

test('a directory that is not a git repository gets no graph, even with workspace files', async () => {
  const root = tmp(); fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n'); fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true }); fs.writeFileSync(path.join(root, 'apps', 'web', 'a.ts'), 'x');
  assert.equal((await run(root, BOOT)).code, 0);
  assert.equal(exists(root, '.plangraph'), false);
});

test('no signals: the negative entry is named by the repository, holds the time, is private, and a second look inside a day does nothing', async () => {
  const root = bare({ 'README.md': 'x' }), data = path.join(tmp(), 'fresh-data'), entry = path.join(data, 'seen', crypto.createHash('sha1').update(fs.realpathSync.native(root)).digest('hex'));
  assert.equal((await run(root, BOOT, { env: { CLAUDE_PLUGIN_DATA: data } })).code, 0);
  assert.equal(fs.readFileSync(entry, 'utf8'), `${NOW}\n`);
  assertMode(entry, 0o600); assertMode(path.dirname(entry), 0o700);
  const other = bare({ 'README.md': 'y' }); assert.notEqual(path.basename(seenOf(other)), path.basename(entry));
  // workspace files appear, but the entry is younger than a day: nothing is scanned or built
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n'); fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true }); fs.writeFileSync(path.join(root, 'apps', 'web', 'a.ts'), 'x');
  const young = new Date(Date.now() - 23 * 3600 * 1000); fs.utimesSync(entry, young, young);
  assert.equal((await run(root, BOOT, { env: { CLAUDE_PLUGIN_DATA: data } })).code, 0); assert.equal(exists(root, '.plangraph'), false, 'a 23 hour old entry is honoured');
  const old = new Date(Date.now() - 25 * 3600 * 1000); fs.utimesSync(entry, old, old);
  assert.equal((await run(root, BOOT, { env: { CLAUDE_PLUGIN_DATA: data } })).code, 0); assert.equal(exists(root, '.plangraph'), true, 'a 25 hour old entry is not');
});

test('--dry-run: it ignores the negative entry, writes none, and reports what it would do', async () => {
  const quiet = bare({ 'README.md': 'x' });
  assert.deepEqual((await run(quiet, ['maintain', 'bootstrap', '--dry-run'])).out.filter(Boolean), ['nothing recognisable: would write nothing']);
  assert.equal(fs.existsSync(seenOf(quiet)), false);
  const root = wsRepo(); fs.mkdirSync(path.dirname(seenOf(root)), { recursive: true }); fs.writeFileSync(seenOf(root), `${NOW}\n`);
  assert.deepEqual((await run(root, ['maintain', 'bootstrap', '--dry-run'])).out.filter(Boolean), ['would create .plangraph, would add .git/info/exclude block']);
  assert.equal(exists(root, '.plangraph'), false);
});

test('the negative entry needs an absolute plugin data directory: a relative or empty one writes nothing', async () => {
  const rel = `.pg-rel-${process.pid}`;
  try {
    for (const data of [rel, '']) {
      const root = bare({ 'README.md': 'x' });
      assert.equal((await run(root, BOOT, { env: { CLAUDE_PLUGIN_DATA: data } })).code, 0);
      assert.equal(fs.existsSync(path.resolve(rel)), false, `relative data dir ${JSON.stringify(data)} was used`);
    }
  } finally { fs.rmSync(path.resolve(rel), { recursive: true, force: true }); }
});

test('a hiding place that cannot be written leaves nothing behind, and a .git file never even gets the directory created', { skip: NO_POSIX }, async () => {
  const ro = wsRepo(), info = path.join(ro, '.git', 'info'); fs.rmSync(path.join(info, 'exclude'), { force: true }); fs.chmodSync(info, 0o555);
  try { assert.equal((await run(ro, BOOT)).code, 0); } finally { fs.chmodSync(info, 0o755); }
  assert.equal(exists(ro, '.plangraph'), false, 'rolled back');
  const wt = wsRepo(), real = path.join(tmp(), 'gitdir'); fs.renameSync(path.join(wt, '.git'), real); fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${real}\n`);
  const made: string[] = [], orig = fs.mkdirSync.bind(fs);
  const m = mock.method(fs, 'mkdirSync', ((p: string, ...rest: unknown[]) => { made.push(String(p)); return (orig as (...a: unknown[]) => unknown)(p, ...rest); }) as never);
  try { assert.equal((await run(wt, BOOT)).code, 0); } finally { m.mock.restore(); }
  assert.deepEqual(made.filter((p) => p.includes('.plangraph')), [], 'the graph directory is never created without its hiding place');
});

test('a built graph: bootstrap.json is private and exact, the marker and fingerprint are stored, a second run changes nothing, a plain run says what it did', async () => {
  const root = wsRepo(), dir = path.join(root, '.plangraph');
  const r = await run(root, ['maintain', 'bootstrap']);
  assert.deepEqual(r.out.filter(Boolean), ['built a local graph in .plangraph (ignored by git)']);
  const bj = path.join(dir, 'cache', 'bootstrap.json');
  assert.equal(fs.readFileSync(bj, 'utf8'), `${JSON.stringify({ at: `${NOW.slice(0, 19)}Z`, mode: 'local', signals: ['pnpm-workspace.yaml', 'apps/', 'packages/'] })}\n`);
  assertMode(bj, 0o600);
  assert.equal(fs.readFileSync(path.join(dir, 'cache', 'refresh.at'), 'utf8'), `${NOW.slice(0, 19)}Z\n`);
  const env = { PATH: process.env.PATH, HOME: root, LC_ALL: 'C' };
  const ctx = makeContext({ cwd: root, env, io: { out: () => {}, err: () => {}, raw: () => {} } as never });
  assert.equal(storedFingerprint(ctx), fingerprint(ctx), 'the stored fingerprint is the one of the finished graph');
});

test('the graph is built while the refresh lock is held, and the lock is gone afterwards', async () => {
  const root = wsRepo(), lock = path.join(root, '.plangraph', 'cache', 'refresh.lock'), seen: boolean[] = [], orig = fs.writeFileSync.bind(fs);
  const m = mock.method(fs, 'writeFileSync', ((f: unknown, ...rest: unknown[]) => { if (String(f).endsWith(path.join('cache', 'bootstrap.json'))) seen.push(fs.existsSync(lock)); return (orig as (...a: unknown[]) => unknown)(f, ...rest); }) as never);
  try { assert.equal((await run(root, BOOT)).code, 0); } finally { m.mock.restore(); }
  assert.deepEqual(seen, [true]); assert.equal(fs.existsSync(lock), false);
});
