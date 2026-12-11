// A text write keeps the index fresh: the shell refreshes it per changed node file after a command that writes text, buildIndex applies a changed
// node as a row patch (reading that file only), and the patched index equals a full build by content digest and by solver input.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { countPgOpens, planWorld, opensDuring, cleanupWorlds } from './helpers/open-count.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { rawCache } from '../lib/store2/nodes.ts';
import { buildIndex, syncIndexAfterWrite } from '../src/db.ts';

after(cleanupWorlds);
const solverInput = (dir: string): Record<string, string> => {
  const d = path.join(dir, 'cache', 'solver-input'), o: Record<string, string> = {};
  for (const f of fs.readdirSync(d).sort()) o[f] = fs.readFileSync(path.join(d, f), 'utf8');
  return o;
};
const editTicket = (dir: string, key: string, patch: Record<string, unknown>): void => {
  const store = readStoreAt(dir);
  store.addRows('ticket', [{ ...(store.readKind('ticket', { defaults: false }).find((r) => r.key === key) as Record<string, unknown>), ...patch }]);
};

test('flow link leaves the index fresh: the next read answers, nothing is stale', () => {
  const w = planWorld(40);
  const l = countPgOpens(w.root, ['flow', 'link', 'T-3', 'jira', 'ABC-3']);
  assert.equal(l.code, 0, l.stderr);
  assert.doesNotMatch(l.stderr, /STALE/);
  const s = countPgOpens(w.root, ['status', '--json']);
  assert.equal(s.code, 0, s.stderr);
  const env = JSON.parse(s.stdout) as { fresh: { fp: string; built: string } | null };
  assert.ok(env.fresh && env.fresh.fp === env.fresh.built, JSON.stringify(env.fresh));
  const t = countPgOpens(w.root, ['status', '--sprint', '1']);
  assert.equal(t.code, 0); assert.ok(t.opens <= 1, String(t.opens)); // the file just written is racy (within RACY_MS of the index): the freshness check re-hashes that one file
});

test('syncIndexAfterWrite: synced with an index, none without one', () => {
  const w = planWorld(30);
  assert.equal(syncIndexAfterWrite(w.dir), 'synced');
  fs.rmSync(path.join(w.dir, 'plangraph.sqlite'));
  assert.equal(syncIndexAfterWrite(w.dir), 'none');
  assert.equal(fs.existsSync(path.join(w.dir, 'plangraph.sqlite')), false);
});

test('buildIndex after one edited ticket patches that node: fewer than 50 opens on 300 tickets, same digest and solver input as a full build', () => {
  const w = planWorld(300);
  editTicket(w.dir, 'T-17', { sp: 13, summary: 'edited' });
  rawCache.clear();
  let r!: ReturnType<typeof buildIndex>;
  const opens = opensDuring(() => { r = buildIndex({ dir: w.dir }); });
  assert.ok(opens < 50, `buildIndex opened ${opens} node files`);
  assert.equal(r.patched, 1);
  assert.deepEqual(r.rebuilt, []);
  const patchedInput = solverInput(w.dir);
  const full = buildIndex({ dir: w.dir }, { file: path.join(w.dir, 'full.sqlite'), incremental: false });
  assert.equal(r.digest, full.digest);
  assert.deepEqual(solverInput(w.dir), patchedInput);
});

test('a patched index equals a full build after an added edge, a removed ticket and a new link', () => {
  const w = planWorld(60);
  const store = readStoreAt(w.dir);
  store.addRows('edge', [{ consumer: 'T-40', producer: 'T-5', kind: 'plan_need', note: '' }]);
  store.removeRows('ticket', [{ key: 'T-41' }]);
  store.addRows('link', [{ from: 'T-42', from_type: 'ticket', rel: 'relates_to', to: 'T-6', to_type: 'ticket' }]);
  rawCache.clear();
  const r = buildIndex({ dir: w.dir });
  assert.ok(r.patched >= 3, String(r.patched));
  const full = buildIndex({ dir: w.dir }, { file: path.join(w.dir, 'full.sqlite'), incremental: false });
  assert.equal(r.digest, full.digest);
});

test('a deleted node file is patched out by its recorded id', () => {
  const w = planWorld(60);
  const store = readStoreAt(w.dir);
  store.removeRows('ticket', [{ key: 'T-10' }]);
  store.removeRows('edge', [{ consumer: 'T-10', producer: 'T-2' }]);
  rawCache.clear();
  const r = buildIndex({ dir: w.dir });
  const full = buildIndex({ dir: w.dir }, { file: path.join(w.dir, 'full.sqlite'), incremental: false });
  assert.equal(r.digest, full.digest);
  assert.equal(r.counts.ticket, 59);
});

test('a damaged node file falls back to the whole-table rebuild and the build still succeeds', () => {
  const w = planWorld(30);
  const file = fs.readdirSync(path.join(w.dir, 'nodes/ticket')).flatMap((h) => fs.readdirSync(path.join(w.dir, 'nodes/ticket', h)).map((f) => path.join(w.dir, 'nodes/ticket', h, f)))[0] as string;
  fs.writeFileSync(file, 'not a node file\n');
  const r = buildIndex({ dir: w.dir });
  assert.equal(r.patched, 0);
  assert.ok(r.rebuilt.includes('ticket'));
});

test('more changed node files than the patch limit rebuild the tables whole', () => {
  const w = planWorld(30);
  const store = readStoreAt(w.dir);
  store.writeKind('ticket', store.readKind('ticket', { defaults: false }).map((t) => ({ ...t, sp: 2 })));
  const r = buildIndex({ dir: w.dir }, { patchMax: 5 } as never);
  assert.equal(r.patched, 0);
  assert.ok(r.rebuilt.includes('ticket'));
});
