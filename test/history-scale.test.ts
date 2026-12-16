// The history tier at a smaller scale, always on: the acceptance shape of the 3.0 design divided by 40 (200 work items with 10 KB details, 3,250 commits,
// 250 edges, 4 repos, 6 resources). It checks what the full-size timing test (test/history-scale-timing.test.ts) measures, without a clock: every row loads,
// an unchanged build streams nothing, a one-shard change streams that shard alone, the shards stay under the size limit, and the index answers the lookups.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { MAX_SHARD_BYTES } from '../lib/history/kinds.ts';
import { listHistoryFiles, writeHistoryRows } from '../lib/history/shards.ts';
import { checkHistory } from '../lib/history/check.ts';
import { chunks, scaled, SEEN } from './helpers/history-gen.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test('a scaled acceptance dataset writes, checks clean, builds, rebuilds incrementally and answers lookups', () => {
  const shape = scaled(40), d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hscale-')); dirs.push(d);
  writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const want: Record<string, number> = {};
  let firstWorkItem: Record<string, unknown> | undefined;
  for (const [kind, rows] of chunks(shape, 1000)) { writeHistoryRows(d, kind, rows, { seen: SEEN }); want[kind] = (want[kind] ?? 0) + rows.length; if (kind === 'work_item' && !firstWorkItem) firstWorkItem = rows[0]; }
  assert.deepEqual(want, { repo: shape.repos, work_item: shape.workItems, work_item_detail: shape.workItems, commit_ref: Math.floor(shape.commits / shape.repos) * shape.repos, edge: shape.edges, resource: shape.resources });
  const files = listHistoryFiles(d);
  assert.ok(files.every((f) => f.bytes < MAX_SHARD_BYTES), 'every shard is under the limit');
  assert.deepEqual(checkHistory(d), []);
  const full = buildIndex({ dir: d });
  assert.equal(full.history.shards, files.length);
  assert.equal(full.history.rows, Object.values(want).reduce((a, b) => a + b, 0));
  assert.deepEqual(buildIndex({ dir: d }).history, { shards: 0, rows: 0 }, 'an unchanged build streams nothing');
  writeHistoryRows(d, 'work_item', [{ ...(firstWorkItem as Record<string, unknown>), status: 'Blocked' }], { seen: '2026-12-16T00:00:00.000Z' });
  const inc = buildIndex({ dir: d });
  assert.equal(inc.history.shards, 1, 'one changed shard is streamed again, no other');
  using h = openIndex(path.join(d, INDEX_FILE), { dir: d });
  assert.equal(h.stale, false);
  const n = (sql: string): number => (h.get(sql) as { c: number }).c;
  assert.equal(n('SELECT COUNT(*) c FROM h_work_item'), shape.workItems);
  assert.equal(n("SELECT COUNT(*) c FROM h_work_item WHERE status = 'Blocked'"), 1);
  assert.equal(n('SELECT COUNT(*) c FROM h_commit_ref'), want.commit_ref);
  assert.equal(n('SELECT COUNT(*) c FROM h_edge'), shape.edges);
  assert.ok(n("SELECT COUNT(*) c FROM h_work_item_detail WHERE length(json) > 9000") > 0, 'the detail rows are about 10 KB');
});
