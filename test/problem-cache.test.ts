// The problem cache (lib/store2/problem-cache.ts): `status` and `check` reuse the node and history scans of the last `maintain build` only while every file under nodes/ and history/ is exactly as it
// was, and the batch files are always read live. The one property that matters: with or without the cache the answer is the same, and a changed file is never answered from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { buildProblemCache, problemFiles, storeProblems } from '../lib/store2/check.ts';
import { readProblemCache, writeProblemCache } from '../lib/store2/problem-cache.ts';

const CACHE = (dir: string): string => path.join(dir, 'cache', 'store-problems.json');
const files = (dir: string, rel: string): string[] => { const out: string[] = []; const w = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) w(p); else out.push(p); } }; if (fs.existsSync(path.join(dir, rel))) w(path.join(dir, rel)); return out; };
// a file changed in the last 2 seconds is too new to trust (its ctime cannot be back-dated), so the tests wait that window out before they build a cache
const backdate = async (_dir: string): Promise<void> => { await new Promise((r) => setTimeout(r, 2100)); };
const world = async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, jira_status: 'To Do' }, { key: 'sp:w/2', sp: 2, jira_status: 'To Do' }] });
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  const gi = path.join(w.dir, '.gitignore'); if (!fs.existsSync(gi) || !/^cache\/?$/m.test(fs.readFileSync(gi, 'utf8'))) fs.appendFileSync(gi, 'cache/\n');
  fs.rmSync(CACHE(w.dir), { force: true }); // the world's own build already wrote one
  const nodeFile = files(w.dir, 'nodes').find((f) => f.endsWith('.pg')) as string;
  return { w, dir: w.dir, nodeFile };
};
const damage = (f: string): void => fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8')}<<<<<<< ours\n`);

test('with a valid cache the answer equals the live scan, on a store with a damaged node file', async () => {
  const { dir, nodeFile } = await world();
  damage(nodeFile); await backdate(dir);
  const live = { sp: storeProblems(dir), pf: problemFiles(dir) };
  assert.ok(live.sp.length > 0 && live.pf > 0, 'the fixture has a problem to cache');
  assert.equal(buildProblemCache(dir), live.pf, 'the build returns the count problemFiles gives');
  assert.ok(fs.existsSync(CACHE(dir)), 'the cache is written');
  assert.ok(readProblemCache(dir) !== null, 'and trusted while nothing changed');
  assert.deepEqual(storeProblems(dir), live.sp);
  assert.equal(problemFiles(dir), live.pf);
});

test('a changed node file is never answered from the cache', async () => {
  const { dir, nodeFile } = await world();
  await backdate(dir); buildProblemCache(dir);
  assert.equal(problemFiles(dir), 0);
  damage(nodeFile); // a new size and mtime: the key moves
  assert.equal(readProblemCache(dir), null);
  assert.equal(problemFiles(dir), 1, 'the damage is found now');
  assert.ok(storeProblems(dir).some((v) => v.code === 'CONFLICT_MARKERS'));
});

test('an added or removed file moves the key too', async () => {
  const { dir, nodeFile } = await world();
  await backdate(dir); buildProblemCache(dir);
  const extra = path.join(path.dirname(nodeFile), 'zz-stray.pg'); fs.writeFileSync(extra, 'not a node\n');
  assert.equal(readProblemCache(dir), null, 'a new file');
  fs.rmSync(extra); await backdate(dir); buildProblemCache(dir);
  const t = path.join(dir, 'history'); fs.mkdirSync(t, { recursive: true }); fs.writeFileSync(path.join(t, 'new.jsonl'), '');
  assert.equal(readProblemCache(dir), null, 'a new history file');
});

test('a file touched within 2 seconds of the write is too new to trust', async () => {
  const { dir, nodeFile } = await world();
  // touched now, not when the fixture was made: on a slow runner that is already more than 2 seconds ago
  const soon = new Date(Date.now() + 60_000); fs.utimesSync(nodeFile, soon, soon);
  buildProblemCache(dir); // no backdating
  assert.equal(readProblemCache(dir), null);
});

test('the batch files are always read live: damage there is seen with a valid cache', async () => {
  const { dir } = await world();
  await backdate(dir); buildProblemCache(dir);
  assert.ok(readProblemCache(dir) !== null);
  fs.mkdirSync(path.join(dir, 'events', '2026-12'), { recursive: true });
  const ev = path.join(dir, 'events', '2026-12', 'broken.jsonl'); fs.writeFileSync(ev, '<<<<<<< ours\n{"a":1}\n');
  assert.ok(readProblemCache(dir) !== null, 'events/ is not part of the cache key');
  assert.ok(storeProblems(dir).some((v) => v.path.endsWith('broken.jsonl') && v.code === 'CONFLICT_MARKERS'), 'the batch problem is reported');
});

test('a corrupt, altered, old or symlinked cache is ignored', async () => {
  const { dir } = await world();
  await backdate(dir); buildProblemCache(dir);
  const raw = fs.readFileSync(CACHE(dir), 'utf8');
  fs.writeFileSync(CACHE(dir), '{not json'); assert.equal(readProblemCache(dir), null);
  fs.writeFileSync(CACHE(dir), raw.replace('"v":1', '"v":2')); assert.equal(readProblemCache(dir), null);
  fs.writeFileSync(CACHE(dir), raw.replace(/"key":"[0-9a-f]+"/, '"key":"00"')); assert.equal(readProblemCache(dir), null);
  fs.writeFileSync(CACHE(dir), JSON.stringify({ v: 1, key: 'x', node: 'no', hist: [], damaged: [] })); assert.equal(readProblemCache(dir), null);
  const real = path.join(dir, 'elsewhere.json'); fs.writeFileSync(real, raw); fs.rmSync(CACHE(dir)); fs.symlinkSync(real, CACHE(dir));
  assert.equal(readProblemCache(dir), null, 'a symlink is never followed');
});

test('the cache is not written without cache/ in .gitignore, nor when a file changes during the scan', async () => {
  const { dir, nodeFile } = await world();
  await backdate(dir);
  const gi = path.join(dir, '.gitignore'), keep = fs.readFileSync(gi, 'utf8');
  fs.writeFileSync(gi, 'something-else\n'); buildProblemCache(dir); assert.ok(!fs.existsSync(CACHE(dir)), 'no cache/ ignore rule: nothing is written');
  fs.writeFileSync(gi, keep);
  const got = writeProblemCache(dir, () => { damage(nodeFile); return { node: [], hist: [], damaged: [] }; });
  assert.deepEqual(got, { node: [], hist: [], damaged: [] }, 'the scans are still returned');
  assert.ok(!fs.existsSync(CACHE(dir)), 'a file changed while scanning: the scan may not describe it, so nothing is kept');
});
