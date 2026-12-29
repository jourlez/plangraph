// The object store of the graph's own repository stays bounded (lib/workspace.ts): a commit never starts git's own packing, packGraph packs in batches after it,
// and nothing a commit names is lost. Every repository here is a throwaway one with isolated git configuration.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { initGraphRepo, commitGraph, packGraph, graphObjects, PACK_LOOSE, PACK_PACKS } from '../lib/workspace.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pack-'))); made.push(d); return d; };
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const graph = (): string => { const dir = path.join(tmp(), '.plangraph'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, '.gitignore'), 'cache/\nplangraph.sqlite*\n.txn/\n'); initGraphRepo(dir, ISO); return dir; };
let serial = 0;
/** writes `n` new small files and changes `m` of the earlier ones, then commits through commitGraph */
function write(dir: string, n: number, m = 0): void {
  const all = fs.existsSync(path.join(dir, 'nodes')) ? fs.readdirSync(path.join(dir, 'nodes')) : [];
  fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
  for (let i = 0; i < m && i < all.length; i++) fs.appendFileSync(path.join(dir, 'nodes', all[(serial + i * 7) % all.length] as string), `note: ${serial}-${i}\n`);
  for (let i = 0; i < n; i++) { serial++; fs.writeFileSync(path.join(dir, 'nodes', `n${serial}.pg`), `id: n${serial}\nname: node ${serial * 7919}\n`); }
  assert.ok(commitGraph(dir, 'record node', ISO));
}
const counts = (dir: string): { loose: number; packs: number } => { const t = git(dir, 'count-objects', '-v'); return { loose: Number(/^count: (\d+)$/m.exec(t)?.[1]), packs: Number(/^packs: (\d+)$/m.exec(t)?.[1]) }; };
/** a digest of every file of the graph directory outside .git (path and bytes) */
function digest(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (rel: string): void => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const r = rel ? `${rel}/${e.name}` : e.name; if (r === '.git') continue; if (e.isDirectory()) walk(r); else h.update(`${r}\0`).update(fs.readFileSync(path.join(dir, r))).update('\0'); } };
  walk('');
  return h.digest('hex');
}
const state = (dir: string): string => [git(dir, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'HEAD^{tree}'), git(dir, 'log', '--format=%H %T %s'), git(dir, 'status', '--porcelain'), digest(dir)].join('\n');
const fsck = (dir: string): string => git(dir, 'fsck', '--full', '--strict', '--no-dangling');

test('the limits are git\'s own defaults', () => { assert.equal(PACK_LOOSE, 6700); assert.equal(PACK_PACKS, 50); });

test('a commit never starts git\'s own packing, even when the repository asks for it at once', () => {
  const dir = graph();
  git(dir, 'config', 'gc.auto', '1'); git(dir, 'config', 'gc.autoDetach', 'false'); git(dir, 'config', 'maintenance.autoDetach', 'false'); // git would pack inside the commit, in the foreground
  write(dir, 3000); write(dir, 5);
  assert.deepEqual(counts(dir).packs, 0, 'the commit left the packing to packGraph');
  assert.ok(counts(dir).loose > 3000);
});

test('a lock left by a killed git maintenance run is removed after an hour; a fresh one is left alone', () => {
  const dir = graph(), lock = path.join(dir, '.git', 'objects', 'maintenance.lock');
  write(dir, 1);
  fs.writeFileSync(lock, ''); write(dir, 1);
  assert.equal(fs.existsSync(lock), true, 'it may belong to a running git');
  const old = new Date(Date.now() - 2 * 3_600_000); fs.utimesSync(lock, old, old);
  write(dir, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('packGraph: nothing under the limits; from the limit on every loose object goes into one pack and nothing else changes', () => {
  const dir = graph(); write(dir, 300); write(dir, 20, 40);
  const before = state(dir), n = counts(dir);
  assert.deepEqual(graphObjects(dir), n);
  assert.equal(packGraph(dir, ISO, { loose: n.loose + 1 }), null);
  assert.deepEqual(counts(dir), n, 'under the limit: untouched');
  const said: unknown[] = [];
  const r = packGraph(dir, ISO, { loose: n.loose, say: (f) => said.push(f) });
  assert.deepEqual(r, { how: 'pack', loose: n.loose, packs: 0, packed: n.loose });
  assert.deepEqual(said, [{ loose: n.loose, packs: 0, how: 'pack' }], 'said once, before the work');
  assert.deepEqual(counts(dir), { loose: 0, packs: 1 });
  assert.equal(fsck(dir), '');
  assert.equal(state(dir), before, 'the commits, the tree, the status and every file are as they were');
  assert.equal(packGraph(dir, ISO, { loose: 1 }), null, 'nothing left to pack');
  write(dir, 3);
  assert.equal(git(dir, 'cat-file', '-t', 'HEAD~1'), 'commit', 'a packed commit is read as before');
});

test('packGraph takes one batch a run, by objects or by bytes, and the runs together pack everything', () => {
  for (const opt of [{ batchObjects: 150 }, { batchBytes: 6000 }]) {
    const dir = graph(); write(dir, 150);
    for (let i = 0; i < 12; i++) write(dir, 2, 25); // most loose objects are earlier versions of a file: only their commit leads to them
    const before = state(dir), total = counts(dir).loose;
    let left = total, runs = 0;
    while (left > 0) {
      const r = packGraph(dir, ISO, { loose: 1, packs: 1000, ...opt });
      assert.ok(r && r.how === 'pack' && r.packed > 0 && r.packed < total, JSON.stringify(r));
      if (opt.batchObjects) assert.ok(r.packed <= opt.batchObjects);
      const now = counts(dir).loose;
      assert.equal(now, left - r.packed, 'exactly the batch left the loose store');
      left = now; runs++;
      assert.equal(fsck(dir), '');
    }
    assert.ok(runs >= 3, `${runs} runs`);
    assert.equal(counts(dir).packs, runs);
    assert.equal(state(dir), before);
  }
});

test('from the pack limit on, git gc makes one pack of all', () => {
  const dir = graph();
  for (let i = 0; i < 4; i++) { write(dir, 30, 5); assert.equal(packGraph(dir, ISO, { loose: 1, packs: 100 })?.how, 'pack'); }
  assert.equal(counts(dir).packs, 4);
  const before = state(dir);
  assert.equal(packGraph(dir, ISO, { loose: 1000, packs: 5 }), null, 'under both limits');
  const said: string[] = [];
  assert.deepEqual(packGraph(dir, ISO, { loose: 1000, packs: 4, say: (f) => said.push(f.how) }), { how: 'gc', loose: 0, packs: 4, packed: 0 });
  assert.deepEqual(said, ['gc']);
  assert.deepEqual(counts(dir), { loose: 0, packs: 1 });
  assert.equal(fsck(dir), '');
  assert.equal(state(dir), before);
});

test('after every one of 60 commits the loose objects stay under the limit and the packs at the limit', () => {
  const dir = graph(), LOOSE = 120, PACKS = 4;
  let most = { loose: 0, packs: 0 }, gcs = 0;
  for (let i = 0; i < 60; i++) {
    write(dir, 15, 10);
    for (let r = packGraph(dir, ISO, { loose: LOOSE, packs: PACKS }); r !== null; r = packGraph(dir, ISO, { loose: LOOSE, packs: PACKS })) if (r.how === 'gc') gcs++;
    const n = counts(dir);
    assert.ok(n.loose < LOOSE && n.packs < PACKS, `commit ${i + 1}: ${JSON.stringify(n)}`);
    most = { loose: Math.max(most.loose, n.loose), packs: Math.max(most.packs, n.packs) };
  }
  assert.ok(gcs >= 2, `git gc ran ${gcs} times`);
  assert.equal(fsck(dir), '');
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '60');
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('objects no commit names are left alone: not packed, not removed, and no run is announced for them', () => {
  const dir = graph(); write(dir, 5);
  packGraph(dir, ISO, { loose: 1 });
  const ids = Array.from({ length: 30 }, (_, i) => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: `unreferenced ${i}\n`, encoding: 'utf8' }).trim());
  let said = 0;
  assert.equal(packGraph(dir, ISO, { loose: 10, say: () => { said++; } }), null);
  assert.equal(said, 0);
  assert.equal(counts(dir).loose, 30);
  for (const id of ids) assert.equal(git(dir, 'cat-file', '-t', id), 'blob');
});

test('a graph directory that is not its own repository is never packed, and its parent repository is not touched', () => {
  const root = tmp(), dir = path.join(root, '.plangraph');
  git(root, 'init', '-q'); fs.mkdirSync(dir);
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `f${i}`), `${i}\n`);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  const n = counts(root);
  assert.equal(graphObjects(dir), null);
  assert.equal(packGraph(dir, ISO, { loose: 1, packs: 0 }), null);
  assert.deepEqual(counts(root), n);
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ../.git\n'); // a .git that is a file is not the graph's own repository either
  assert.equal(packGraph(dir, ISO, { loose: 1, packs: 0 }), null);
  assert.deepEqual(counts(root), n);
});

test('a git that cannot list the objects packs nothing and announces nothing', () => {
  const dir = graph(); write(dir, 50);
  const tree = git(dir, 'rev-parse', 'HEAD^{tree}'), file = path.join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
  fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'not an object');
  const n = counts(dir);
  let said = 0;
  assert.equal(packGraph(dir, ISO, { loose: 1, say: () => { said++; } }), null);
  assert.equal(said, 0);
  assert.deepEqual(counts(dir), n);
});

test('a git gc that leaves the packs at the limit is not run again for a day; one that helps leaves no mark', () => {
  const dir = graph(), pack = path.join(dir, '.git', 'objects', 'pack'), mark = path.join(dir, '.git', 'plangraph-gc');
  for (let i = 0; i < 4; i++) { write(dir, 5); assert.equal(packGraph(dir, ISO, { loose: 1, packs: 100 })?.how, 'pack'); }
  const keeps = fs.readdirSync(pack).filter((f) => f.endsWith('.pack')).map((f) => path.join(pack, f.replace(/pack$/, 'keep')));
  for (const f of keeps) fs.writeFileSync(f, ''); // git gc never touches a pack that has a .keep file
  let said = 0;
  const run = () => packGraph(dir, ISO, { loose: 1000, packs: 4, say: () => { said++; } });
  assert.equal(run()?.how, 'gc');
  assert.ok(counts(dir).packs >= 4, 'it did not help');
  write(dir, 1);
  assert.equal(run(), null, 'the next writing command does not run it again');
  assert.equal(said, 1, 'and announces nothing');
  assert.equal(packGraph(dir, ISO, { loose: 1, packs: 4 })?.how, 'pack', 'loose objects are packed as before');
  const old = new Date(Date.now() - 25 * 3_600_000); fs.utimesSync(mark, old, old);
  for (const f of keeps) fs.rmSync(f);
  assert.equal(run()?.how, 'gc', 'a day later it is tried again');
  assert.deepEqual(counts(dir), { loose: 0, packs: 1 });
  assert.equal(fs.existsSync(mark), false);
  assert.equal(fsck(dir), '');
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('the temp files of a killed packing go after an hour; a fresh one, another name and a link stay', async () => {
  const dir = graph(), pack = path.join(dir, '.git', 'objects', 'pack');
  write(dir, 3);
  const list = (): string[] => fs.readdirSync(pack).sort(), age = (f: string): void => { const at = new Date(Date.now() - 2 * 3_600_000); fs.utimesSync(path.join(pack, f), at, at); };
  // a real one: git writes a pack it reads from a pipe, and is killed half way
  const child = spawn('git', ['index-pack', '--stdin'], { cwd: dir, env: { ...process.env, ...ISO }, stdio: ['pipe', 'ignore', 'ignore'] }), gone = new Promise((resolve) => { child.once('close', resolve); });
  child.stdin.on('error', () => {});
  child.stdin.write(Buffer.concat([Buffer.from('PACK'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 9])]));
  for (const end = Date.now() + 20_000; list().length === 0 && Date.now() < end;) await new Promise((r) => { setTimeout(r, 20); });
  child.kill('SIGKILL'); await gone;
  const [left] = list();
  assert.match(left ?? '', /^tmp_pack_[A-Za-z0-9]{6}$/, 'the name git gives it');
  assert.equal(packGraph(dir, ISO), null);
  assert.deepEqual(list(), [left], 'a fresh one may belong to a running git');
  for (const f of ['tmp_idx_aB3dE6', 'tmp_rev_aB3dE6', 'tmp_mine_aB3dE6', 'tmp_pack_aB3dE6.keep', 'tmp_pack_toolong1']) fs.writeFileSync(path.join(pack, f), 'x');
  fs.mkdirSync(path.join(pack, 'tmp_pack_folder'));
  for (const f of list()) age(f);
  assert.equal(packGraph(dir, ISO), null, 'under the limits: nothing to pack, and the sweep is not a packing');
  assert.deepEqual(list(), ['tmp_mine_aB3dE6', 'tmp_pack_aB3dE6.keep', 'tmp_pack_folder', 'tmp_pack_toolong1']);
  assert.equal(fsck(dir), '');
});
