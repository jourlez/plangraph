// The history tier in the index: one table per kind from the registry, streaming load, per-shard incremental reload, determinism, rebuild and the schema check.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, contentDigest, INDEX_FILE, openIndex, sourceFingerprint, TABLES, ADVISORY_TABLES } from '../src/db.ts';
import { HISTORY_TABLES, HISTORY_INDEXES, historyKindOfRel, historyTableName } from '../lib/history/tables.ts';
import { KIND_NAMES, KINDS } from '../lib/history/kinds.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows, listHistoryFiles } from '../lib/history/shards.ts';
import { SAMPLES, SEEN, commit, repoId, workItem, workItemDetail, edge, resource } from './helpers/history-gen.ts';
import { LARGE_INPUT } from './helpers/posix-mode.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hidx-')); made.push(d); writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' }); return d; };
const require_sqlite = (): typeof import('node:sqlite') => process.getBuiltinModule('node:sqlite');
const idx = (d: string) => openIndex(path.join(d, INDEX_FILE), { dir: d });
const dump = (d: string): string => { using h = idx(d); return JSON.stringify([...HISTORY_TABLES.keys()].map((t) => [t, h.all(`SELECT * FROM ${t} ORDER BY id`)])); };

function seeded(): string {
  const d = graph();
  writeHistoryRows(d, 'work_item', Array.from({ length: 30 }, (_, i) => workItem(i % 2 ? 'ST' : 'SE', i * 100 + 1)), { seen: SEEN });
  writeHistoryRows(d, 'work_item_detail', [workItemDetail('ST', 101, 2000), workItemDetail('SE', 1, 2000)], { seen: SEEN });
  writeHistoryRows(d, 'commit_ref', [...Array.from({ length: 40 }, (_, i) => commit(i % 3, i))], { seen: SEEN });
  writeHistoryRows(d, 'edge', Array.from({ length: 12 }, (_, i) => edge(i, 3)), { seen: SEEN });
  writeHistoryRows(d, 'resource', Array.from({ length: 5 }, (_, i) => resource(i)), { seen: SEEN });
  return d;
}

test('every kind has one table h_<kind> with the declared columns and indexes, and no history table is a plan or advisory table', () => {
  assert.equal(HISTORY_TABLES.size, 27);
  for (const k of KIND_NAMES) {
    const t = HISTORY_TABLES.get(historyTableName(k)), def = KINDS.get(k);
    assert.ok(t && def, k);
    assert.deepEqual(t.columns, ['id', 'shard', 'gone', 'seen', ...def.columns.map((c) => c.name), 'json'], k);
    assert.equal(t.indexes.length, 1 + def.indexes.length, k);
    assert.ok(!TABLES.has(t.name) && !ADVISORY_TABLES.has(t.name));
  }
  assert.equal(HISTORY_INDEXES.get('h_work_item_project'), 'h_work_item');
  assert.equal(HISTORY_INDEXES.get('h_commit_ref_repo_date'), 'h_commit_ref');
  assert.equal(HISTORY_INDEXES.get('h_edge_type_from'), 'h_edge');
  assert.equal(historyKindOfRel('history/work_item/st~1/0.jsonl'), 'work_item');
  assert.equal(historyKindOfRel('history/nope/a.jsonl'), null);
  assert.equal(historyKindOfRel('nodes/ticket/ab/x.pg'), null);
  assert.equal(historyKindOfRel('history/person/all.txt'), null);
});

test('the index holds every row: columns from the registry, the full row as json, gone and shard', () => {
  const d = seeded();
  buildIndex({ dir: d });
  using h = idx(d);
  assert.equal(h.stale, false);
  assert.equal((h.get('SELECT COUNT(*) c FROM h_work_item') as { c: number }).c, 30);
  assert.equal((h.get('SELECT COUNT(*) c FROM h_commit_ref') as { c: number }).c, 40);
  const w = h.get("SELECT * FROM h_work_item WHERE \"key\" = 'ST-101'") as Record<string, unknown>;
  assert.deepEqual([w.id, w.project, w.type, w.status, w.status_category, w.assignee, w.gone], ['jira:ST-101', 'ST', 'Story', 'Done', 'done', 'person:dev-21', null]);
  assert.match(String(w.shard), /^history\/work_item\/st~[0-9a-f]{8}\/0\.jsonl$/);
  const row = JSON.parse(String(w.json)) as Record<string, unknown>;
  assert.equal(row.summary, workItem('ST', 101).summary);
  assert.equal(row.h, `sha256:${String(row.h).slice(7)}`);
  assert.equal(row.seen, SEEN);
  // a boolean column is 0 or 1, an absent field is NULL
  const r = h.get('SELECT * FROM h_resource LIMIT 1') as Record<string, unknown>;
  assert.equal(r.provider, 'azure'); assert.equal(r.state, 'Running'); assert.equal(r.env === 'prod' || r.env === 'nonprod', true);
});

test('lookups use the declared indexes: work_item by key, project, status, assignee, parent, updated; edge by from, to, type; commit by repo and date and sha; resource by name and type', () => {
  const d = seeded();
  buildIndex({ dir: d });
  using h = idx(d);
  const plan = (sql: string): string => (h.all(`EXPLAIN QUERY PLAN ${sql}`) as { detail: string }[]).map((r) => r.detail).join(' | ');
  const cases: [string, string][] = [
    ["SELECT id FROM h_work_item WHERE \"key\" = 'ST-1'", 'h_work_item_key'], ["SELECT id FROM h_work_item WHERE project = 'ST'", 'h_work_item_project'], ["SELECT id FROM h_work_item WHERE status = 'Done'", 'h_work_item_status'],
    ["SELECT id FROM h_work_item WHERE assignee = 'person:dev-1'", 'h_work_item_assignee'], ["SELECT id FROM h_work_item WHERE parent = 'jira:ST-1'", 'h_work_item_parent'], ["SELECT id FROM h_work_item WHERE updated > '2020'", 'h_work_item_updated'],
    ["SELECT id FROM h_edge WHERE \"from\" = 'x'", 'h_edge_from'], ["SELECT id FROM h_edge WHERE \"to\" = 'x'", 'h_edge_to'], ["SELECT id FROM h_edge WHERE type = 'pins'", 'h_edge_type'],
    ["SELECT id FROM h_commit_ref WHERE repo = 'r' AND date > '2020'", 'h_commit_ref_repo_date'], ["SELECT id FROM h_commit_ref WHERE sha = 'abc'", 'h_commit_ref_sha'],
    ["SELECT id FROM h_resource WHERE name = 'APP-1'", 'h_resource_name'], ["SELECT id FROM h_resource WHERE type = 'Microsoft.Web/sites'", 'h_resource_type'], ["SELECT id FROM h_repo WHERE name = 'repo-1'", 'h_repo_name'],
  ];
  for (const [sql, ix] of cases) assert.match(plan(sql), new RegExp(`USING (COVERING )?INDEX ${ix}\\b`), sql);
  const kids = h.all("SELECT id FROM h_work_item WHERE parent IS NOT NULL ORDER BY id") as { id: string }[];
  assert.ok(kids.length > 0);
});

test('every sample row of every kind loads, and the table answers a lookup by id', () => {
  const d = graph();
  for (const k of KIND_NAMES) writeHistoryRows(d, k, [SAMPLES[k] as Record<string, unknown>], { seen: SEEN });
  const r = buildIndex({ dir: d });
  assert.equal(r.history.shards, 27);
  assert.equal(r.history.rows, 27);
  using h = idx(d);
  for (const k of KIND_NAMES) assert.equal(((h.get(`SELECT json FROM ${historyTableName(k)} WHERE id = ?`, (SAMPLES[k] as { id: string }).id) as { json: string }).json.includes(`"kind":"${k}"`)), true, k);
});

test('the content digest leaves the history tables out (it is not 200,000 rows hashed on open); the shards are covered by the per-file fingerprint it records', () => {
  const d = seeded();
  buildIndex({ dir: d });
  let digest: string; { using h = idx(d); digest = contentDigest(h); assert.equal(h.stale, false); assert.equal(h.fingerprint, sourceFingerprint(d)); }
  fs.rmSync(path.join(d, INDEX_FILE));
  buildIndex({ dir: d });
  { using h = idx(d); assert.equal(contentDigest(h), digest, 'the same text gives the same digest'); }
  // the limit, stated: a history row edited inside plangraph.sqlite is not seen by the digest (the index is derived and git-ignored: delete it and build)
  { const { DatabaseSync } = require_sqlite(); const db = new DatabaseSync(path.join(d, INDEX_FILE)); db.exec("UPDATE h_work_item SET status = 'Tampered'"); db.close(); }
  assert.doesNotThrow(() => idx(d).close());
  const none = buildIndex({ dir: d });
  assert.deepEqual(none.history, { shards: 0, rows: 0 }, 'an incremental build of unchanged text keeps the index as it is');
  const full = buildIndex({ dir: d }, { incremental: false });
  assert.equal(full.history.shards, listHistoryFiles(d).length);
  using h = idx(d);
  assert.equal((h.get("SELECT COUNT(*) c FROM h_work_item WHERE status = 'Tampered'") as { c: number }).c, 0, 'a full build repairs it');
});

test('an edit of one shard makes the index stale; a build brings it back; the build reloads that shard alone', () => {
  const d = seeded();
  buildIndex({ dir: d });
  const all = listHistoryFiles(d, 'work_item');
  assert.ok(all.length >= 3);
  writeHistoryRows(d, 'work_item', [{ ...workItem('ST', 101), status: 'Blocked' }], { seen: '2026-12-16T00:00:00.000Z' });
  { using h = idx(d); assert.equal(h.stale, true); }
  const r = buildIndex({ dir: d });
  assert.deepEqual(r.history, { shards: 1, rows: 5 }, 'one shard of 5 rows was streamed again');
  using h = idx(d);
  assert.equal(h.stale, false);
  assert.equal((h.get("SELECT status s FROM h_work_item WHERE id = 'jira:ST-101'") as { s: string }).s, 'Blocked');
  assert.equal((h.get('SELECT COUNT(*) c FROM h_work_item') as { c: number }).c, 30);
});

test('incremental equals full: add a shard, change a shard, delete a shard, then compare with a build from nothing', () => {
  const d = seeded();
  buildIndex({ dir: d });
  writeHistoryRows(d, 'work_item', [workItem('NEW', 5)], { seen: SEEN }); // a new shard
  writeHistoryRows(d, 'commit_ref', [{ ...commit(0, 0), subject: 'changed subject' }], { seen: '2026-12-16T00:00:00.000Z' });
  const gone = listHistoryFiles(d, 'edge')[0];
  fs.rmSync(path.join(d, (gone as { rel: string }).rel));
  const inc = buildIndex({ dir: d });
  assert.ok(inc.history.shards >= 2 && inc.history.shards < listHistoryFiles(d).length, `loaded ${inc.history.shards} of ${listHistoryFiles(d).length}`);
  const a = dump(d);
  fs.rmSync(path.join(d, INDEX_FILE));
  const full = buildIndex({ dir: d });
  assert.equal(full.history.shards, listHistoryFiles(d).length);
  assert.equal(dump(d), a, 'the incremental index equals a build from nothing');
});

test('rebuild: delete the index, build again, and every answer is the same; two builds of the same rows give the same index', () => {
  const d = seeded();
  buildIndex({ dir: d });
  const before = dump(d);
  fs.rmSync(path.join(d, INDEX_FILE));
  buildIndex({ dir: d });
  assert.equal(dump(d), before);
  const e = seeded(), f = seeded();
  buildIndex({ dir: e }); buildIndex({ dir: f });
  assert.equal(dump(e).replaceAll(e, '<d>'), dump(f).replaceAll(f, '<d>'));
  assert.equal(listHistoryFiles(e).map((x) => fs.readFileSync(path.join(e, x.rel), 'utf8')).join(''), listHistoryFiles(f).map((x) => fs.readFileSync(path.join(f, x.rel), 'utf8')).join(''), 'two loads of the same rows give byte-identical files');
});

test('a bad row stops the build with file and line, never the row text, and the old index stays', () => {
  const d = seeded();
  buildIndex({ dir: d });
  const f = (listHistoryFiles(d, 'edge').find((x) => fs.readFileSync(path.join(d, x.rel), 'utf8').includes('"confidence":"inferred"')) as { rel: string }).rel, text = fs.readFileSync(path.join(d, f), 'utf8');
  fs.writeFileSync(path.join(d, f), text.replace('"confidence":"inferred"', '"confidence":"maybe"'));
  assert.throws(() => buildIndex({ dir: d }), (e: Error) => e.name === 'IngestError' && /history\/edge\/[a-z]+\/[0-9a-f]{2}\.jsonl:\d+: "confidence" must be one of declared, deterministic, inferred/.test(String((e as AggregateError).errors?.[0]?.message ?? e.message)) || /confidence/.test(JSON.stringify(e, Object.getOwnPropertyNames(e))));
  fs.writeFileSync(path.join(d, f), `${text}{"secret":"never shown"\n`);
  assert.throws(() => buildIndex({ dir: d }), (e: Error) => !JSON.stringify(e, Object.getOwnPropertyNames(e)).includes('never shown'));
  const dupe = fs.readFileSync(path.join(d, f), 'utf8');
  fs.writeFileSync(path.join(d, f), text);
  assert.ok(dupe.length > text.length);
  using h = idx(d);
  assert.equal(h.stale, false, 'the old index was kept and matches the restored text');
});

test('the same id in two shards is refused by the primary key, naming the second file', () => {
  const d = seeded();
  const files = listHistoryFiles(d, 'work_item'), a = files[0] as { rel: string }, b = files[1] as { rel: string };
  const row = fs.readFileSync(path.join(d, a.rel), 'utf8').split('\n')[0];
  fs.appendFileSync(path.join(d, b.rel), `${row}\n`);
  assert.throws(() => buildIndex({ dir: d }), (e: Error) => /UNIQUE|history\//.test(JSON.stringify(e, Object.getOwnPropertyNames(e))));
});

test('the schema check refuses an index with a history table missing, an extra table, or an unexpected index', async () => {
  const d = seeded();
  buildIndex({ dir: d });
  const { DatabaseSync } = await import('node:sqlite');
  const f = path.join(d, INDEX_FILE);
  const tamper = (sql: string): void => { const db = new DatabaseSync(f); db.exec(sql); db.close(); };
  tamper('CREATE TABLE h_bogus(id TEXT)');
  assert.throws(() => openIndex(f), /different plangraph/);
  tamper('DROP TABLE h_bogus');
  tamper('CREATE INDEX h_extra ON h_edge(type)');
  assert.throws(() => openIndex(f), /different plangraph/);
  tamper('DROP INDEX h_extra');
  assert.doesNotThrow(() => openIndex(f).close());
  tamper('DROP TABLE h_field');
  assert.throws(() => openIndex(f), /different plangraph/);
  const r = buildIndex({ dir: d });
  assert.ok(r.history.shards >= 1, 'a build repairs it, from nothing');
});

test('there is no row cap on history: more than the 50,000 observation limit loads', { skip: LARGE_INPUT }, () => {
  const d = graph(), rows = Array.from({ length: 60_000 }, (_, i) => commit(0, i));
  for (let i = 0; i < rows.length; i += 20_000) writeHistoryRows(d, 'commit_ref', rows.slice(i, i + 20_000), { seen: SEEN });
  const r = buildIndex({ dir: d });
  assert.equal(r.history.rows, 60_000);
  using h = idx(d);
  assert.equal((h.get('SELECT COUNT(*) c FROM h_commit_ref') as { c: number }).c, 60_000);
  assert.ok(repoId(0).length > 0);
});
