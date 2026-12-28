// The acceptance dataset of the plangraph 3.0 design (section 11) at full size: about 8,000 work items with 10 KB detail rows, 130,000 commit rows, 10,000 edges, 171 repos
// and 250 resources (156,381 rows in 562 shards, 176 MB of JSON Lines, the largest shard 3.0 MB). Wall-clock bounds exist only here and only under CI_SLOW=1 (like test/hardening-perf-timing.test.ts).
// Measured on the development machine (Windows 11, Node 26, local SSD), three runs, 2026-12-15:
//   write the dataset through writeHistoryRows   10.3 to 11.4 s (the generator's own time is not counted: it is the writer's time)
//   full index build (156,381 rows)              3.07 to 3.45 s, 283 MB index, peak RSS of the building process 207 to 218 MB (75 MB of it before the build)
//   incremental build after one shard changed    0.11 s (999 rows streamed again, patched in place)
//   build after one plan link changed            0.4 s (measured 2026-12-28 on Linux: the index is updated in place and no history row is rewritten; 2.2 s before that change, when the whole index was copied)
//   build with nothing changed                   0.04 s
//   open with fingerprint check                  0.03 s
// Each bound is 10x the measurement or more (the rule of the hardening test), because a CI runner is slower and noisier than the machine measured on.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { MAX_SHARD_BYTES } from '../lib/history/kinds.ts';
import { listHistoryFiles, writeHistoryRows } from '../lib/history/shards.ts';
import { chunks, ACCEPTANCE, SEEN } from './helpers/history-gen.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { rawCache } from '../lib/store2/nodes.ts';

const SLOW = process.env.CI_SLOW === '1';
const skip = SLOW ? false : 'set CI_SLOW=1 to run the timing assertions';
// write on macOS: the dataset is over 11,000 shard files and each is fsynced (durability is part of the write contract); macOS forces the drive cache on every fsync, so the
// same write takes 360 to 390 s there against under 90 s on Linux (measured 2026-12-22: 77 s of a 90 s profile was fsync). The CI runners are Linux.
const BOUND = { write: process.platform === 'darwin' ? 600_000 : 90_000, build: 30_000, incremental: 5_000, planWrite: 5_000, noop: 2_000, open: 1_000, peakRssMb: 800 }; // milliseconds, and megabytes for the build's peak RSS
let dir = '', first: Record<string, unknown> | undefined;
const ms = (t: number): number => performance.now() - t;

before(() => {
  if (!SLOW) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hscale-big-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const t = performance.now();
  for (const [kind, rows] of chunks(ACCEPTANCE)) { writeHistoryRows(dir, kind, rows, { seen: SEEN }); if (kind === 'work_item' && !first) first = rows[0]; }
  const w = ms(t);
  console.log(`history scale: wrote the dataset in ${Math.round(w)} ms (bound ${BOUND.write})`);
  assert.ok(w < BOUND.write, `write took ${Math.round(w)} ms`);
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

test('the dataset has the acceptance shape and every shard is under the limit', { skip }, () => {
  const files = listHistoryFiles(dir);
  assert.ok(files.length >= 150 && files.every((f) => f.bytes < MAX_SHARD_BYTES), `${files.length} shards, largest ${Math.max(...files.map((f) => f.bytes))} bytes`);
});

test('full build, no-op build, incremental build after one shard, open: each under its bound; the peak memory of a build is far below the data size', { skip }, () => {
  const child = `const { buildIndex } = await import(${JSON.stringify(new URL('../src/db.ts', import.meta.url).href)}); const t = performance.now(); const r = buildIndex({ dir: ${JSON.stringify(dir)} }); console.log(JSON.stringify({ ms: performance.now() - t, rows: r.history.rows, shards: r.history.shards, rss: process.resourceUsage().maxRSS / 1024 }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', maxBuffer: 1 << 20 }).trim().split('\n').pop() as string) as { ms: number; rows: number; shards: number; rss: number };
  console.log(`history scale: full build ${Math.round(out.ms)} ms (bound ${BOUND.build}), ${out.rows} rows, ${out.shards} shards, peak RSS ${Math.round(out.rss)} MB (bound ${BOUND.peakRssMb}), index ${Math.round(fs.statSync(path.join(dir, INDEX_FILE)).size / 1048576)} MB`);
  assert.ok(out.rows > 150_000 && out.ms < BOUND.build && out.rss < BOUND.peakRssMb, JSON.stringify(out));

  let t = performance.now(); const noop = buildIndex({ dir }); const noopMs = ms(t);
  assert.deepEqual(noop.history, { shards: 0, rows: 0 }); assert.ok(noopMs < BOUND.noop, `no-op ${Math.round(noopMs)} ms`);

  writeHistoryRows(dir, 'work_item', [{ ...(first as Record<string, unknown>), status: 'Blocked' }], { seen: '2026-12-16T00:00:00.000Z' });
  t = performance.now(); const inc = buildIndex({ dir }); const incMs = ms(t);
  console.log(`history scale: no-op ${Math.round(noopMs)} ms, incremental ${Math.round(incMs)} ms for ${inc.history.rows} rows in ${inc.history.shards} shard (bound ${BOUND.incremental})`);
  assert.equal(inc.history.shards, 1); assert.ok(incMs < BOUND.incremental, `incremental ${Math.round(incMs)} ms`);

  t = performance.now(); { using h = openIndex(path.join(dir, INDEX_FILE), { dir }); assert.equal(h.stale, false); }
  assert.ok(ms(t) < BOUND.open, `open ${Math.round(ms(t))} ms`);
});

test('lookups on the full index: by key, by project and status, commits of a repo after a date, edges from a repo', { skip }, () => {
  using h = openIndex(path.join(dir, INDEX_FILE), { dir });
  const t = performance.now();
  assert.equal((h.get("SELECT COUNT(*) c FROM h_work_item WHERE project = 'ST' AND status = 'Blocked'") as { c: number }).c, 1);
  assert.ok((h.get("SELECT id FROM h_work_item WHERE \"key\" = 'SE-100'") as { id: string }).id === 'jira:SE-100');
  assert.ok((h.all("SELECT id FROM h_commit_ref WHERE repo = 'azure-devops/acme/proj3/repo-3' AND date > '2021-01-01T00:00:00Z'") as unknown[]).length > 0);
  assert.ok((h.all("SELECT id FROM h_edge WHERE \"from\" = 'azure-devops/acme/proj1/repo-1'") as unknown[]).length > 0);
  assert.ok(ms(t) < 1000, `four lookups took ${Math.round(ms(t))} ms`);
});

test('a plan write on top of the full history index is applied in place and does not grow with the history', { skip }, () => {
  const store = readStoreAt(dir), file = path.join(dir, INDEX_FILE);
  store.addRows('ticket', [{ key: 'T-1', summary: 'one', sp: 1 }, { key: 'T-2', summary: 'two', sp: 1 }]);
  rawCache.clear(); buildIndex({ dir });
  store.addRows('edge', [{ consumer: 'T-2', producer: 'T-1', kind: 'manual', note: '' }]);
  rawCache.clear();
  const ino = fs.statSync(file).ino, t = performance.now(), r = buildIndex({ dir }), w = ms(t);
  console.log(`history scale: plan write ${Math.round(w)} ms (bound ${BOUND.planWrite})`);
  assert.equal(r.patched, 1);
  assert.deepEqual(r.history, { shards: 0, rows: 0 }, 'no history shard is read');
  assert.equal(fs.statSync(file).ino, ino, 'the index file is updated, not replaced');
  assert.ok(w < BOUND.planWrite, `plan write ${Math.round(w)} ms`);
  using h = openIndex(file, { dir });
  assert.equal(h.stale, false);
  assert.equal((h.get('SELECT COUNT(*) c FROM edge') as { c: number }).c, 1);
});
