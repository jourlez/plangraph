// A build on top of a usable index updates that index in place, in one transaction: no new index file is written, the rows of every history shard that did not change are
// never rewritten, and the result equals a full rebuild of the same text, table by table and row by row. A failed update rolls back and keeps the old index.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { planWorld, cleanupWorlds, opensDuring } from './helpers/open-count.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { rawCache } from '../lib/store2/nodes.ts';
import { IngestError } from '../lib/jsonl.ts';
import { buildIndex, openIndex, stampContent, IndexHandle, INDEX_FILE, TABLES, ADVISORY_TABLES } from '../src/db.ts';
import { HISTORY_TABLES } from '../lib/history/tables.ts';
import { listHistoryFiles, writeHistoryRows } from '../lib/history/shards.ts';
import { SEEN, commit, workItem } from './helpers/history-gen.ts';
import { PROOF_TYPE, proofId, writeProofs } from '../lib/proof.ts';
import type { Proof } from '../lib/proof.ts';

after(cleanupWorlds);
const ALL = [...TABLES.keys(), ...ADVISORY_TABLES, 'index_meta', ...HISTORY_TABLES.keys()];
/** Every table of an index file, each as its sorted rows (row order is not part of the contract). */
const dump = (file: string): Record<string, string[]> => {
  const db = new DatabaseSync(file, { readOnly: true }), out: Record<string, string[]> = {};
  try { for (const n of ALL) out[n] = db.prepare(`SELECT * FROM ${n}`).all().map((r) => JSON.stringify(r)).sort(); } finally { db.close(); }
  return out;
};
/** A plan of 40 tickets with history rows in three kinds, its index built. */
function world(): { dir: string; file: string } {
  const w = planWorld(40);
  writeHistoryRows(w.dir, 'work_item', Array.from({ length: 30 }, (_, i) => workItem(i % 2 ? 'ST' : 'SE', i * 100 + 1)), { seen: SEEN });
  writeHistoryRows(w.dir, 'commit_ref', Array.from({ length: 40 }, (_, i) => commit(i % 3, i)), { seen: SEEN });
  buildIndex({ dir: w.dir });
  return { dir: w.dir, file: path.join(w.dir, INDEX_FILE) };
}
/** Runs a build and asserts that it wrote no new index file: no temp file was created and the index is the same file as before. */
function inPlace(w: { dir: string; file: string }, opts: { patchMax?: number } = {}): ReturnType<typeof buildIndex> {
  rawCache.clear();
  const ino = fs.statSync(w.file).ino, real = fs.openSync, temps: string[] = [];
  (fs as { openSync: unknown }).openSync = (p: unknown, ...rest: unknown[]) => { if (typeof p === 'string' && p.startsWith(w.file + '.tmp-')) temps.push(p); return (real as (...a: unknown[]) => number)(p, ...rest); };
  let r: ReturnType<typeof buildIndex>;
  try { r = buildIndex({ dir: w.dir }, opts); } finally { (fs as { openSync: unknown }).openSync = real; }
  assert.deepEqual(temps, [], 'no temp index file');
  assert.equal(fs.statSync(w.file).ino, ino, 'the index is the same file');
  assert.deepEqual(fs.readdirSync(w.dir).filter((f) => f.startsWith(INDEX_FILE) && f !== INDEX_FILE), [], 'no journal or temp file is left beside the index');
  return r;
}
/** The index must equal a full rebuild of the same directory: every plan, advisory and history table, row for row. */
function sameAsFull(w: { dir: string; file: string }): void {
  const full = path.join(w.dir, 'cache', 'full.sqlite');
  buildIndex({ dir: w.dir }, { file: full, incremental: false });
  try { assert.deepEqual(dump(w.file), dump(full)); } finally { fs.rmSync(full, { force: true }); }
  using h = openIndex(w.file, { dir: w.dir });
  assert.equal(h.stale, false);
}

test('one added link updates the index in place and equals a full rebuild', () => {
  const w = world();
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-30', producer: 'T-4', kind: 'manual', note: 'by hand' }]);
  const r = inPlace(w);
  assert.equal(r.patched, 1);
  assert.deepEqual(r.rebuilt, []);
  assert.deepEqual(r.history, { shards: 0, rows: 0 }, 'no history shard is read');
  sameAsFull(w);
});

test('a removed link, a moved task and a removed ticket: each build is in place and equals a full rebuild', () => {
  const w = world(), store = readStoreAt(w.dir);
  const edge = store.readKind('edge', { defaults: false })[0] as { consumer: string; producer: string };
  store.removeRows('edge', [{ consumer: edge.consumer, producer: edge.producer }]);
  inPlace(w); sameAsFull(w);
  store.writeKind('schedule', store.readKind('schedule', { defaults: false }).map((r, i) => (i ? r : { ...r, sprint: Number(r.sprint) + 1 })));
  assert.deepEqual(inPlace(w).rebuilt, ['schedule']); sameAsFull(w);
  store.removeRows('ticket', [{ key: 'T-39' }]);
  inPlace(w); sameAsFull(w);
});

test('a requirement node (an advisory table) and a cache file: in place, equal to a full rebuild', () => {
  const w = world();
  readStoreAt(w.dir).addRows('requirement', [{ id: 'R-a1b2c3', text: 'the export keeps every column' }]);
  inPlace(w); sameAsFull(w);
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'jira.jsonl'), '{"sys":"jira","xid":"A-1","type":"ticket","fields":{},"links":[],"fp":"0123456789abcdef","seen":"2026-01-01"}\n');
  assert.deepEqual(inPlace(w).rebuilt, ['obs']); sameAsFull(w);
});

test('a plan change and a history change in one build: the changed shard alone is reloaded, in place', () => {
  const w = world();
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-31', producer: 'T-5', kind: 'manual', note: '' }]);
  writeHistoryRows(w.dir, 'work_item', [{ ...workItem('ST', 101), status: 'Blocked' }], { seen: '2026-12-16T00:00:00.000Z' });
  const r = inPlace(w);
  assert.equal(r.patched, 1);
  assert.equal(r.history.shards, 1);
  assert.ok(r.history.rows > 0 && r.history.rows < 30, String(r.history.rows));
  sameAsFull(w);
});

test('only file times changed (a copied graph): the index is kept, its source list is refreshed in place', () => {
  const w = world(), t = new Date(Date.now() - 7200_000);
  for (const f of listHistoryFiles(w.dir)) fs.utimesSync(path.join(w.dir, f.rel), t, t);
  const r = inPlace(w);
  assert.deepEqual([r.rebuilt, r.patched, r.history], [[], 0, { shards: 0, rows: 0 }]);
  sameAsFull(w);
});

test('a failure inside the update rolls back: the old index answers as before and no journal is left', () => {
  const w = world(), before = dump(w.file);
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-32', producer: 'T-6', kind: 'manual', note: '' }]);
  const shard = path.join(w.dir, (listHistoryFiles(w.dir, 'work_item')[0] as { rel: string }).rel);
  fs.appendFileSync(shard, 'not a json line\n'); // read inside the transaction, after the plan rows were replaced
  rawCache.clear();
  assert.throws(() => buildIndex({ dir: w.dir }), IngestError);
  assert.deepEqual(dump(w.file), before, 'every table is as it was');
  assert.deepEqual(fs.readdirSync(w.dir).filter((f) => f.startsWith(INDEX_FILE) && f !== INDEX_FILE), []);
  { using h = openIndex(w.file, { dir: w.dir }); assert.equal(h.stale, true, 'the text moved on, the index did not'); }
});

test('an update that cannot be applied in place for a reason other than bad data is answered by a full build', () => {
  const w = world();
  { const db = new DatabaseSync(w.file); db.exec('DROP TABLE requirement; CREATE TABLE requirement(other TEXT)'); db.close(); } // an advisory table of another shape: openIndex accepts it
  readStoreAt(w.dir).addRows('requirement', [{ id: 'R-a1b2c3', text: 'x' }]);
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-33', producer: 'T-7', kind: 'manual', note: '' }]);
  rawCache.clear();
  const r = buildIndex({ dir: w.dir });
  assert.deepEqual(r.rebuilt, [...TABLES.keys()], 'a full build');
  sameAsFull(w);
});

/** [impl_status, jira_status] of one ticket in the index. */
const statusOf = (file: string, key: string): unknown[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Object.values(db.prepare('SELECT impl_status, jira_status FROM ticket WHERE "key" = ?').get(key) as object); } finally { db.close(); }
};
/** Marks T-1 done in the plan text. */
const markDone = (dir: string, more: Record<string, string> = {}): void => {
  const store = readStoreAt(dir);
  store.writeKind('ticket', store.readKind('ticket', { defaults: false }).map((r) => (r.key === 'T-1' ? { ...r, impl_status: 'done', ...more } : r)));
};

test('a reopening the tracker overtakes: the in-place update restores the done marker it had cleared', () => {
  const w = world();
  markDone(w.dir, { reopened: 'reason (2026-01-05)' });
  readStoreAt(w.dir).addRows('xref', [{ type: 'ticket', id: 'T-1', sys: 'jira', xid: 'A-1' }]);
  inPlace(w);
  assert.deepEqual(statusOf(w.file, 'T-1'), [null, 'To Do'], 'the reopening stands');
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'jira.jsonl'), '{"sys":"jira","xid":"A-1","type":"ticket","fields":{"status":"In Progress","updated":"2026-02-01"},"links":[],"fp":"0123456789abcdef","seen":"2026-02-01"}\n');
  assert.deepEqual(inPlace(w).rebuilt, ['obs']);
  assert.deepEqual(statusOf(w.file, 'T-1'), ['done', 'Done']);
  sameAsFull(w);
});

test('a plan write on a graph with a reopened ticket reads that ticket, not every ticket file', () => {
  const w = world();
  markDone(w.dir, { reopened: 'reason (2026-01-05)' });
  inPlace(w);
  assert.deepEqual(statusOf(w.file, 'T-1'), [null, 'To Do'], 'the reopening stands');
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-30', producer: 'T-4', kind: 'manual', note: '' }]);
  const opens = opensDuring(() => { inPlace(w); });
  assert.ok(opens < 10, `${opens} node files opened for one added link (40 tickets)`);
  sameAsFull(w);
});

test('a reopening undone by a proof alone: the in-place update restores the done marker it had cleared', () => {
  const w = world();
  markDone(w.dir);
  writeProofs(readStoreAt(w.dir), [{ task: 'T-1', kind: 'reopened', at: '2026-01-05T00:00:00.000Z', reason: 'not found' }]);
  inPlace(w);
  assert.deepEqual(statusOf(w.file, 'T-1'), [null, 'To Do'], 'the reopening stands');
  writeProofs(readStoreAt(w.dir), [{ task: 'T-1', kind: 'reopen_undone', at: '2026-01-06T00:00:00.000Z', reason: 'reopening removed' }]);
  inPlace(w);
  assert.deepEqual(statusOf(w.file, 'T-1'), ['done', 'Done']);
  sameAsFull(w);
});

test('a reopening proof that disappears (a branch switch, a revert): the in-place update restores the done marker it had cleared', () => {
  for (const opts of [{}, { patchMax: 0 }]) { // as row patches, and as whole tables (more changed files than the patch limit)
    const w = world(), p: Proof = { task: 'T-1', kind: 'reopened', at: '2026-01-05T00:00:00.000Z', reason: 'not found' };
    markDone(w.dir);
    writeProofs(readStoreAt(w.dir), [p]);
    inPlace(w);
    assert.deepEqual(statusOf(w.file, 'T-1'), [null, 'To Do'], 'the reopening stands');
    assert.equal(readStoreAt(w.dir).removeExtNode(PROOF_TYPE, proofId(p)), 1);
    inPlace(w, opts);
    assert.deepEqual(statusOf(w.file, 'T-1'), ['done', 'Done'], JSON.stringify(opts));
    sameAsFull(w);
  }
});

test('an index whose mode was widened is private again after an in-place update', { skip: process.platform === 'win32' && 'Windows has no file modes' }, () => {
  const w = world();
  fs.chmodSync(w.file, 0o644);
  readStoreAt(w.dir).addRows('edge', [{ consumer: 'T-30', producer: 'T-4', kind: 'manual', note: '' }]);
  inPlace(w);
  assert.equal(fs.statSync(w.file).mode & 0o777, 0o600);
});

test('a reader that meets the journal of a running build waits for it; a journal with no build running is refused at once', async () => {
  const w = world(), journal = `${w.file}-journal`, lock = path.join(w.dir, '.txn', 'index-build.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(journal, 'x');
  let t0 = Date.now();
  assert.throws(() => openIndex(w.file, { dir: w.dir }), /journal file beside it/);
  assert.ok(Date.now() - t0 < 500, 'no build is running: no wait');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 't' }));
  // the build commits 300 ms from now: its journal goes first, then its lock
  const done = spawn(process.execPath, ['-e', `setTimeout(() => { require('node:fs').rmSync(${JSON.stringify(journal)}); require('node:fs').rmSync(${JSON.stringify(lock)}); }, 300)`], { stdio: 'ignore' });
  t0 = Date.now();
  { using h = openIndex(w.file, { dir: w.dir }); assert.equal(h.stale, false); }
  assert.ok(Date.now() - t0 >= 200, 'the reader waited for the commit');
  await new Promise((resolve) => done.on('close', resolve));
  // a build that never commits: the reader gives up after the waits and refuses, as for a leftover journal
  fs.writeFileSync(journal, 'x'); fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 't' }));
  try { assert.throws(() => openIndex(w.file, { dir: w.dir }), /journal file beside it/); } finally { fs.rmSync(journal); fs.rmSync(lock); }
});

test('a journal beside a lock whose owner is not alive (a killed build) is refused at once', () => {
  const w = world(), journal = `${w.file}-journal`, lock = path.join(w.dir, '.txn', 'index-build.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(journal, 'x');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  for (const content of [JSON.stringify({ pid: dead, token: 't' }), '', '{not json']) {
    fs.writeFileSync(lock, content);
    const t0 = Date.now();
    assert.throws(() => openIndex(w.file, { dir: w.dir }), /journal file beside it/);
    assert.ok(Date.now() - t0 < 500, `no wait for ${JSON.stringify(content)}`);
  }
});

test('a build that commits between the journal check and the lock check: the reader looks again', () => {
  const w = world(), journal = `${w.file}-journal`, lock = path.join(w.dir, '.txn', 'index-build.lock'), real = fs.lstatSync;
  fs.writeFileSync(journal, 'x');
  (fs as { lstatSync: unknown }).lstatSync = (p: unknown, ...rest: unknown[]) => { if (p === lock) fs.rmSync(journal, { force: true }); return (real as (...a: unknown[]) => fs.Stats)(p, ...rest); };
  try { using h = openIndex(w.file, { dir: w.dir }); assert.equal(h.stale, false); } finally { (fs as { lstatSync: unknown }).lstatSync = real; }
});

test('a commit between the read of the stored digest and the hash of the tables: the reader answers from one state, and holds no lock once open', () => {
  const w = world(), real = DatabaseSync.prototype.prepare;
  /** What a build does to a reader: one transaction that changes a row and the digest with it. Returns the error of the commit, or null. */
  const commitChange = (): string | null => {
    using h = new IndexHandle(new DatabaseSync(w.file));
    try { h.exec("BEGIN IMMEDIATE; UPDATE ticket SET summary = 'changed' WHERE \"key\" = 'T-1'"); stampContent(h); h.exec('COMMIT'); return null; } catch (e) { return (e as Error).message; }
  };
  let tried = 0, during: string | null = null;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string, ...rest: []) {
    if (sql.startsWith('SELECT json_array(') && tried++ === 0) during = commitChange();
    return real.call(this, sql, ...rest);
  };
  try {
    using h = openIndex(w.file, { dir: w.dir });
    DatabaseSync.prototype.prepare = real;
    assert.ok(tried > 0, 'the commit was tried between the two reads');
    assert.match(String(during), /locked/, 'the writer waits for the checks to end');
    assert.equal(h.stale, false);
    assert.equal(commitChange(), null, 'an open handle does not block a writer');
    assert.equal((h.get('SELECT summary FROM ticket WHERE "key" = ?', 'T-1') as { summary: string }).summary, 'changed');
  } finally { DatabaseSync.prototype.prepare = real; }
});
