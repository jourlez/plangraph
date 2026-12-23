// Bounded history reads (lib/history/lookup.ts) and the write path (writeHistoryRows `locate`): every answer equals what a whole-kind read gives, from the index and
// from the streamed shards alike, on the same data: right after a build (every shard answered by the index) and after changes the index has not seen (a changed shard,
// a new shard, a deleted shard, a duplicate id in two shards, a symbolic link, a damaged shard). markGone rewrites only the shards that hold the ids; a rerun writes nothing.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildIndex, INDEX_FILE } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { listHistoryFiles, readHistory, scanHistory, shardOfRow, writeHistoryRows, HistoryError } from '../lib/history/shards.ts';
import type { Row } from '../lib/history/kinds.ts';
import { historyLookup } from '../lib/history/lookup.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { applyRenames } from '../lib/sources/rewrite.ts';
import { SAMPLES, SEEN, commit, edge, repo, repoId } from './helpers/history-gen.ts';

const LATER = '2026-12-16T00:00:00.000Z', LAST = '2026-12-17T00:00:00.000Z';
const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hlook-'))); made.push(d); return d; };
const KINDS = ['commit_ref', 'doc', 'edge', 'repo', 'person'] as const;
const doc = (r: number, i: number): Row => ({ ...(SAMPLES.doc as Row), id: `${repoId(r)}:docs/n-${i}.md`, repo: repoId(r), path: `docs/n-${i}.md`, title: `Note ${i}` });
const owns = (p: number, r: number): Row => ({ ...edge(0, 3), id: `owns|person:dev-${p}|${repoId(r)}`, type: 'owns', from: `person:dev-${p}`, to: repoId(r) });
const person = (i: number): Row => ({ ...(SAMPLES.person as Row), id: `person:dev-${i}`, display_name: `Dev ${i}`, src: { system: i % 2 ? 'plangraph' : 'jira' } });

/** Every file under history/ an hour old (outside the racy window of the build that follows), as an earlier commit leaves them. */
function age(dir: string): void {
  const t = new Date(Date.now() - 3_600_000);
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) fs.utimesSync(p, t, t); } };
  walk(path.join(dir, 'history'));
}
/** commit_ref, doc, edge, repo and person rows over 3 repositories, some gone, aged and indexed. */
function world(): string {
  const d = tmp();
  writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  writeHistoryRows(d, 'commit_ref', Array.from({ length: 90 }, (_, i) => commit(i % 3, i)), { seen: SEEN });
  writeHistoryRows(d, 'doc', Array.from({ length: 30 }, (_, i) => doc(i % 3, i)), { seen: SEEN });
  writeHistoryRows(d, 'edge', [...Array.from({ length: 24 }, (_, i) => edge(i, 3)), owns(1, 0), owns(2, 0), owns(1, 1)], { seen: SEEN });
  writeHistoryRows(d, 'repo', [repo(0), repo(1), repo(2)], { seen: SEEN });
  writeHistoryRows(d, 'person', Array.from({ length: 6 }, (_, i) => person(i)), { seen: SEEN });
  writeHistoryRows(d, 'commit_ref', [], { seen: LATER, gone: [commit(0, 0).id as string, commit(1, 4).id as string] });
  writeHistoryRows(d, 'doc', [], { seen: LATER, gone: [doc(2, 2).id as string] });
  age(d);
  buildIndex({ dir: d });
  return d;
}
/** Changes the index has not seen: a changed shard, a new shard, a shard deleted, a copy of a shard under another name with one row gone in the copy, a symbolic link. */
function drift(d: string): { dupId: string } {
  writeHistoryRows(d, 'commit_ref', [commit(0, 90)], { seen: LAST }); // a new row: its shard changes or is new
  writeHistoryRows(d, 'commit_ref', [commit(5, 1)], { seen: LAST }); // a new repository: a new shard
  writeHistoryRows(d, 'doc', [], { seen: LAST, gone: [doc(0, 3).id as string] });
  const docs = listHistoryFiles(d, 'doc');
  fs.rmSync(path.join(d, (docs.at(-1) as { rel: string }).rel)); // deleted
  const src = listHistoryFiles(d, 'commit_ref')[0] as { rel: string }, lines = fs.readFileSync(path.join(d, src.rel), 'utf8').trim().split('\n');
  const first = JSON.parse(lines[0] as string) as Row, dupId = first.id as string;
  lines[0] = JSON.stringify({ ...first, gone: LAST });
  fs.mkdirSync(path.join(d, 'history/commit_ref/zz-copy'), { recursive: true });
  fs.writeFileSync(path.join(d, 'history/commit_ref/zz-copy/a.jsonl'), `${lines.join('\n')}\n`); // the same ids again, the first one gone here
  fs.symlinkSync(path.join(d, src.rel), path.join(d, 'history/commit_ref/zz-copy/link.jsonl')); // never listed, never read
  return { dupId };
}

// ---- the whole-kind answers the lookup must equal (what the sink and the run computed before)
const latest = (d: string, kind: string): Map<string, Row> => new Map(readHistory(d, kind).map((r) => [r.id as string, r]));
const refLive = (d: string, kind: string, prefix: string): string[] => [...latest(d, kind).values()].filter((r) => !r.gone && (r.id as string).startsWith(prefix)).map((r) => r.id as string).sort();
const refRows = (d: string, kind: string, ids: string[]): Map<string, Row> => { const m = latest(d, kind); return new Map(ids.filter((i) => m.has(i)).map((i) => [i, m.get(i) as Row])); };
function refLocate(d: string, kind: string, ids: string[]): Map<string, string> { const out = new Map<string, string>(); scanHistory(d, kind, (r, rel) => { if (ids.includes(r.id as string) && !out.has(r.id as string)) out.set(r.id as string, rel); }); return out; }
function refBySystem(d: string, kind: string): Map<string, { count: number; seen: string }> {
  const by = new Map<string, { count: number; seen: string }>();
  for (const r of readHistory(d, kind)) {
    if (r.gone !== undefined && r.gone !== null) continue;
    const system = (r.src as { system: string }).system, e = by.get(system) ?? { count: 0, seen: '' };
    e.count++; if (typeof r.seen === 'string' && r.seen > e.seen) e.seen = r.seen;
    by.set(system, e);
  }
  return by;
}
const sorted = <V>(m: Map<string, V>): Array<[string, V]> => [...m].sort(([a], [b]) => (a < b ? -1 : 1));
function sameAsWholeKind(d: string, label: string): void {
  for (const useIndex of [true, false]) {
    const look = historyLookup(d, { useIndex }), tag = `${label}, ${useIndex ? 'index' : 'stream'}`;
    for (const kind of KINDS) {
      const all = readHistory(d, kind).map((r) => r.id as string), some = [...new Set([...all.filter((_, i) => i % 3 === 0), 'no:such-id', `${repoId(9)}@0`])];
      for (const prefix of ['', `${repoId(0)}@`, `${repoId(1)}:`, 'pins|', 'person:dev-1', 'zzz']) assert.deepEqual(look.liveIds(kind, prefix), refLive(d, kind, prefix), `${tag}: liveIds ${kind} ${prefix}`);
      assert.deepEqual(sorted(look.rows(kind, some)), sorted(refRows(d, kind, some)), `${tag}: rows ${kind}`);
      assert.deepEqual(sorted(look.locate(kind, some)), sorted(refLocate(d, kind, some)), `${tag}: locate ${kind}`);
      assert.deepEqual(sorted(look.liveBySystem(kind)), sorted(refBySystem(d, kind)), `${tag}: liveBySystem ${kind}`);
    }
  }
}

test('right after a build, and after changes the index has not seen, every lookup equals the whole-kind read, from the index and from the shards', () => {
  const d = world();
  sameAsWholeKind(d, 'fresh');
  const { dupId } = drift(d);
  assert.ok(readHistory(d, 'commit_ref').filter((r) => r.id === dupId).length === 2, 'the duplicate is there');
  assert.ok(!historyLookup(d).liveIds('commit_ref', '').includes(dupId), 'the last shard by path decides: gone in the copy');
  assert.equal(historyLookup(d).locate('commit_ref', [dupId]).get(dupId), listHistoryFiles(d, 'commit_ref')[0]?.rel, 'the first shard by path holds it for markGone');
  sameAsWholeKind(d, 'drifted');
});

test('a shard the index holds unchanged is answered from the index; once the file changes, from the file', () => {
  const d = world(), id = commit(1, 1).id as string;
  { const db = new DatabaseSync(path.join(d, INDEX_FILE)); db.prepare('UPDATE h_commit_ref SET gone = ? WHERE id = ?').run(LATER, id); db.close(); } // the index alone says gone
  assert.ok(!historyLookup(d).liveIds('commit_ref', `${repoId(1)}@`).includes(id), 'served from the index');
  assert.ok(historyLookup(d, { useIndex: false }).liveIds('commit_ref', `${repoId(1)}@`).includes(id));
  writeHistoryRows(d, 'commit_ref', [commit(1, 1), commit(1, 91)], { seen: LAST }); // its shard (or a neighbour) changes on disk
  const rel = shardOfRow('commit_ref', commit(1, 1));
  fs.appendFileSync(path.join(d, rel), ''); fs.utimesSync(path.join(d, rel), new Date(), new Date()); // the shard of the row is no longer what the index recorded
  assert.ok(historyLookup(d).liveIds('commit_ref', `${repoId(1)}@`).includes(id), 'streamed from the changed file');
});

test('a damaged shard is refused as readHistory refuses it, from either path; an index that is unusable is not read', () => {
  const d = world(), rel = (listHistoryFiles(d, 'commit_ref')[2] as { rel: string }).rel;
  fs.appendFileSync(path.join(d, rel), '{not json\n');
  const code = (f: () => unknown): string => { try { f(); return 'none'; } catch (e) { assert.ok(e instanceof HistoryError); return e.code; } };
  const want = code(() => readHistory(d, 'commit_ref'));
  assert.equal(want, 'BAD_LINE');
  for (const useIndex of [true, false]) {
    const look = historyLookup(d, { useIndex });
    assert.equal(code(() => look.liveIds('commit_ref', '')), want);
    assert.equal(code(() => look.liveBySystem('commit_ref')), want);
    assert.equal(code(() => look.rows('commit_ref', ['x'])), want);
  }
  assert.throws(() => historyLookup(d).liveIds('nope', ''), /unknown history kind/);
  const e = world();
  fs.writeFileSync(path.join(e, `${INDEX_FILE}-journal`), 'x'); // a journal beside the index: never opened, the shards are streamed
  assert.deepEqual(historyLookup(e).liveIds('doc', ''), refLive(e, 'doc', ''));
});

test('markGone rewrites only the shards that hold the ids, the same bytes with and without the index; unknown ids are missing', async () => {
  const a = world(), b = tmp();
  fs.cpSync(a, b, { recursive: true }); fs.rmSync(path.join(b, INDEX_FILE));
  const ids = [commit(2, 5).id as string, commit(0, 30).id as string, 'no:such'], holders = [...new Set(ids.slice(0, 2).map((i) => shardOfRow('commit_ref', readHistory(a, 'commit_ref').find((r) => r.id === i) as Row)))].sort();
  const stat = (d: string): Map<string, string> => new Map(listHistoryFiles(d).map((f) => { const s = fs.statSync(path.join(d, f.rel)); return [f.rel, `${s.ino}:${s.mtimeMs}`]; }));
  const before = stat(a);
  const ra = writeHistoryRows(a, 'commit_ref', [], { seen: LAST, gone: ids, locate: (k, w) => historyLookup(a).locate(k, w) });
  const rb = writeHistoryRows(b, 'commit_ref', [], { seen: LAST, gone: ids }); // the default: every shard read, only the holders written
  assert.deepEqual(ra, rb);
  assert.deepEqual(ra, { added: 0, changed: 0, unchanged: 0, gone: 2, missing: 1, trimmed: 0, shards: holders });
  const now = stat(a);
  for (const [rel, s] of before) if (!holders.includes(rel)) assert.equal(now.get(rel), s, `${rel} untouched`);
  for (const f of listHistoryFiles(a)) assert.equal(fs.readFileSync(path.join(a, f.rel), 'utf8'), fs.readFileSync(path.join(b, f.rel), 'utf8'), f.rel);
  // through the sink, with the index: a row already gone keeps its date, a second mark changes nothing
  assert.equal(await historySink(a).markGone('commit_ref', ids, '2026-12-18T00:00:00.000Z'), 0);
  assert.throws(() => writeHistoryRows(a, 'commit_ref', [], { seen: LAST, gone: [commit(1, 1).id as string], locate: () => new Map([[commit(1, 1).id as string, 'history/doc/x.jsonl']]) }), /not a shard file of the kind/);
});

test('a rerun with the same rows writes no file, and an id both loaded and marked gone stays live', () => {
  const d = world(), stat = (): string => JSON.stringify(listHistoryFiles(d).map((f) => { const s = fs.statSync(path.join(d, f.rel)); return [f.rel, s.ino, s.mtimeMs, s.size]; }));
  const before = stat();
  const rows = Array.from({ length: 90 }, (_, i) => commit(i % 3, i)).filter((r) => r.id !== commit(0, 0).id && r.id !== commit(1, 4).id); // the gone ones would come back
  assert.deepEqual(writeHistoryRows(d, 'commit_ref', rows, { seen: LAST }).shards, []);
  assert.deepEqual(writeHistoryRows(d, 'doc', [], { seen: LAST, gone: [doc(2, 2).id as string] }).shards, []); // already gone: nothing to write
  assert.equal(stat(), before);
  const r = writeHistoryRows(d, 'commit_ref', [commit(2, 2)], { seen: LAST, gone: [commit(2, 2).id as string], locate: (k, w) => historyLookup(d).locate(k, w) });
  assert.equal(r.gone, 0);
  assert.ok(historyLookup(d).liveIds('commit_ref', `${repoId(2)}@`).includes(commit(2, 2).id as string));
});

test('the sink and the rename pass give the same rows with and without the index', async () => {
  const a = world(), b = tmp();
  fs.cpSync(a, b, { recursive: true }); fs.rmSync(path.join(b, INDEX_FILE));
  for (const d of [a, b]) {
    const sink = historySink(d), replace = historySink(d, { mergeKinds: [] });
    await sink.put('repo', [{ kind: 'repo', id: repoId(1), src: { system: 'git' }, x: { 'git.extra': 1 } } as never], { seen: LAST, source: 'git', unit: 'r', complete: false }); // merged over the stored row
    await sink.put('edge', [{ ...edge(1, 3), confidence_history: undefined } as never], { seen: LAST, source: 'git', unit: 'r', complete: false }); // the stored history is kept
    assert.deepEqual(await sink.existingIds('commit_ref', `${repoId(0)}@`), refLive(d, 'commit_ref', `${repoId(0)}@`));
    assert.deepEqual(await applyRenames(d, replace, new Map([['person:dev-1', 'person:dev-2'], ['person:dev-4', 'person:dev-5']]), LAST), { rows: 7, edges: 2 });
    assert.equal(latest(d, 'edge').get(`owns|person:dev-1|${repoId(0)}`)?.gone, LAST);
  }
  for (const f of listHistoryFiles(b)) assert.equal(fs.readFileSync(path.join(a, f.rel), 'utf8'), fs.readFileSync(path.join(b, f.rel), 'utf8'), f.rel);
  assert.deepEqual(listHistoryFiles(a).map((f) => f.rel), listHistoryFiles(b).map((f) => f.rel));
});
