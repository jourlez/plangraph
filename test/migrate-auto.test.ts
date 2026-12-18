// lib/migrate/auto.ts: an older graph inside the migratable range is converted in place with a copy as the restore point and nothing else touched;
// anything else is left to the caller.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migratable, migrateIfOlder } from '../lib/migrate/auto.ts';
import { TOOL_VERSION } from '../lib/version.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const graph = (version: number | null): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-auto-')); made.push(d);
  if (version !== null) fs.writeFileSync(path.join(d, 'format.json'), `{"format_version":${version},"min_reader":${version},"storage":"entity"}\n`);
  fs.mkdirSync(path.join(d, 'schedules')); fs.writeFileSync(path.join(d, 'schedules', 'CURRENT'), 'v1-aaaaaaaa\n');
  fs.mkdirSync(path.join(d, 'nodes', 'person'), { recursive: true }); fs.writeFileSync(path.join(d, 'nodes', 'person', 'ana.pg'), 'id "ana"\n');
  return d;
};
/** The source-of-truth files: the derived index, cache/ and .txn are rebuilt by a migration and are not compared. */
const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, encoding: 'utf8' }).filter((f) => f !== 'format.json' && !/^(\.txn|cache|plangraph\.sqlite)/.test(f)).sort();

test('migratable is true only for a format inside the range the registry converts', () => {
  assert.equal(migratable(graph(3)), true);
  assert.equal(migratable(graph(4)), true, 'format 4 is converted by the step 4 to 5');
  assert.equal(migratable(graph(5)), false, 'current');
  assert.equal(migratable(graph(2)), false, 'below the oldest step');
  assert.equal(migratable(graph(9)), false, 'newer');
  assert.equal(migratable(graph(null)), false, 'no format.json');
  assert.equal(migratable(path.join(os.tmpdir(), 'pg-auto-missing-dir')), false);
});

test('a format 3 graph is migrated to 5 in place: every file stays, the restore point holds the old format.json', async () => {
  const d = graph(3), before = tree(d);
  const m = await migrateIfOlder(d);
  assert.deepEqual([m?.from, m?.to], [3, 5]);
  assert.match(m?.backup ?? '', /^copy .*format-3-/);
  assert.deepEqual(tree(d), before, 'no file was added or removed');
  assert.equal(fs.readFileSync(path.join(d, 'schedules', 'CURRENT'), 'utf8'), 'v1-aaaaaaaa\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'format.json'), 'utf8')), { format_version: 5, min_reader: 5, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  const saved = (m?.backup ?? '').replace(/^copy /, '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, 'format.json'), 'utf8')).format_version, 3);
  assert.equal(await migrateIfOlder(d), null, 'a second call has nothing to do');
});

test('a current, a too old, a newer and a missing graph are left alone', async () => {
  for (const v of [5, 2, 9, null]) { const d = graph(v), f = path.join(d, 'format.json'), was = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; assert.equal(await migrateIfOlder(d), null, String(v)); assert.equal(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null, was); }
});
