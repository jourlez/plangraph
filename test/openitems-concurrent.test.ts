// Open items: a single-item write is a delta under the store lock. Eight processes registering at once keep all eight items, and one register,
// close or reopen changes one file under nodes/openitem/ (derived items stay derived until --write).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { world, run, cleanup } from './helpers/hook-world.ts';
import { readTree } from './helpers/plan-dir.ts';
import { readStoreAt } from '../lib/planstore.ts';

const BIN = path.join(import.meta.dirname, '../bin/plangraph');
type Done = { code: number | null; out: string; err: string };
const child = (argv: string[], cwd: string): Promise<Done> => new Promise((resolve) => {
  const c = spawn(process.execPath, [BIN, ...argv], { cwd, env: { PATH: process.env.PATH, HOME: path.join(cwd, '..'), LC_ALL: 'C', TZ: 'UTC', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; const timer = setTimeout(() => c.kill('SIGKILL'), 90000);
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
});
after(cleanup);

/** world() plus three findings (ABC-1, ABC-2, ABC-3: kind risk), so three open items derive; index built. */
async function withFindings(): Promise<{ root: string; dir: string }> {
  const w = world();
  readStoreAt(w.dir).writeKind('finding', [1, 2, 3].map((i) => ({ key: `ABC-${i}`, kind: 'risk', text: `risk ${i}` })));
  assert.equal((await run(w.root, ['maintain', 'build'])).code, 0);
  return w;
}
const itemFiles = (dir: string): string[] => Object.keys(readTree(dir)).filter((f) => f.startsWith('nodes/openitem/'));

test('eight parallel registers all survive', async () => {
  const w = await withFindings();
  const jobs = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => child(['record', 'open-item', '--register', 'ABC-1', `follow${i}`, '--text', `t${i}`], w.root)));
  for (const j of jobs) assert.equal(j.code, 0, j.err);
  const mine = readStoreAt(w.dir).readKind('openitem', { defaults: false }).filter((r) => r.source === 'manual');
  assert.deepEqual(mine.map((r) => r.kind).sort(), ['follow1', 'follow2', 'follow3', 'follow4', 'follow5', 'follow6', 'follow7', 'follow8']);
});

test('one register writes one file; derived items are not materialised', async () => {
  const w = await withFindings();
  assert.equal(itemFiles(w.dir).length, 0);
  const r = await run(w.root, ['record', 'open-item', '--register', 'ABC-4', 'followup', '--owner', 'ana', '--due', '2', '--text', 'call the vendor']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /^open-items\.jsonl and OPEN-ITEMS\.md written \(4 open\)$/m); // 3 derived + 1 registered
  assert.equal(itemFiles(w.dir).length, 1);
});

test('close and reopen of a derived item write that one item', async () => {
  const w = await withFindings();
  assert.equal((await run(w.root, ['record', 'open-item', '--close', 'ABC-2', 'risk', '--by', 'ana'])).code, 0);
  assert.equal(itemFiles(w.dir).length, 1);
  const closed = readStoreAt(w.dir).readKind('openitem', { defaults: false });
  assert.deepEqual(closed.map((r) => [r.key, r.kind, r.status]), [['ABC-2', 'risk', 'done']]);
  assert.equal((await run(w.root, ['record', 'open-item', '--reopen', 'ABC-2', 'risk'])).code, 0);
  assert.equal(itemFiles(w.dir).length, 1);
  assert.equal(readStoreAt(w.dir).readKind('openitem', { defaults: false })[0]?.status, 'open');
});

test('--write alone still materialises every derived item', async () => {
  const w = await withFindings();
  assert.equal((await run(w.root, ['record', 'open-item', '--write'])).code, 0);
  assert.equal(itemFiles(w.dir).length, 3);
});

test('a repeated close changes nothing and writes nothing', async () => {
  const w = await withFindings();
  await run(w.root, ['record', 'open-item', '--close', 'ABC-2', 'risk']);
  const before = readTree(w.dir);
  const again = await run(w.root, ['record', 'open-item', '--close', 'ABC-2', 'risk']);
  assert.equal(again.code, 0);
  assert.match(again.out.join('\n'), /already closed \(nothing written\)/);
  assert.deepEqual(readTree(w.dir), before);
});
