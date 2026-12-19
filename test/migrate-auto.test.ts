// lib/migrate/auto.ts: an older graph inside the migratable range is converted in place with a copy as the restore point and nothing else touched;
// anything else is left to the caller.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migratable, migrateIfOlder, needsManualMigration } from '../lib/migrate/auto.ts';
import { STEPS } from '../lib/migrate/steps.ts';
import type { MigrationStep } from '../lib/migrate/steps.ts';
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
/** The registry as it was at format 5: the two steps that rewrite no file (the real 5 to 6 step removes data, so it is never automatic). */
const PRE6 = { steps: STEPS.slice(0, 2), latest: 5 };
/** The source-of-truth files: the derived index, cache/ and .txn are rebuilt by a migration and are not compared. */
const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, encoding: 'utf8' }).filter((f) => f !== 'format.json' && !/^(\.txn|cache|plangraph\.sqlite)/.test(f)).sort();

test('migratable is true only for a format inside the range the registry converts', () => {
  assert.equal(migratable(graph(3), PRE6), true);
  assert.equal(migratable(graph(4), PRE6), true, 'format 4 is converted by the step 4 to 5');
  assert.equal(migratable(graph(5), PRE6), false, 'current');
  assert.equal(migratable(graph(2), PRE6), false, 'below the oldest step');
  assert.equal(migratable(graph(9), PRE6), false, 'newer');
  assert.equal(migratable(graph(null), PRE6), false, 'no format.json');
  assert.equal(migratable(path.join(os.tmpdir(), 'pg-auto-missing-dir'), PRE6), false);
  for (const v of [3, 4, 5]) { assert.equal(migratable(graph(v)), false, `the real registry: format ${v} has the 5 to 6 step on its way, which removes data`); assert.equal(needsManualMigration(graph(v)), true, String(v)); }
  assert.equal(needsManualMigration(graph(6)), false, 'current');
});

test('a format 3 graph is migrated to 5 in place: every file stays, the restore point holds the old format.json', async () => {
  const d = graph(3), before = tree(d);
  const m = await migrateIfOlder(d, PRE6);
  assert.deepEqual([m?.from, m?.to], [3, 5]);
  assert.match(m?.backup ?? '', /^copy .*format-3-/);
  assert.deepEqual(tree(d), before, 'no file was added or removed');
  assert.equal(fs.readFileSync(path.join(d, 'schedules', 'CURRENT'), 'utf8'), 'v1-aaaaaaaa\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'format.json'), 'utf8')), { format_version: 5, min_reader: 5, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  const saved = (m?.backup ?? '').replace(/^copy /, '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, 'format.json'), 'utf8')).format_version, 3);
  assert.equal(await migrateIfOlder(d, PRE6), null, 'a second call has nothing to do');
  assert.equal(await migrateIfOlder(graph(3)), null, 'the real registry never migrates a format 3 graph unattended');
});

test('a current, a too old, a newer and a missing graph are left alone', async () => {
  for (const v of [6, 2, 9, null]) { const d = graph(v), f = path.join(d, 'format.json'), was = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; assert.equal(await migrateIfOlder(d), null, String(v)); assert.equal(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null, was); }
});

// A step that removes data is never run unattended: the first command that meets the older graph leaves it alone and says to run `maintain migrate`.
const DROP: MigrationStep = { from: 5, to: 6, id: 'drop-field', summary: 'removes a stored field', dropsData: true, select: (r) => r.endsWith('.pg'), transform: (_r, t) => t.replace(/^extra .*\n/gm, '') };
const KEEP: MigrationStep = { from: 5, to: 6, id: 'keep-field', summary: 'adds a field', select: () => false, transform: (_r, t) => t };

test('auto-migration never runs a step with dropsData: nothing changes, no restore point is made, and the owner is pointed at maintain migrate', async () => {
  const d = graph(5), f = path.join(d, 'nodes', 'person', 'ana.pg'); fs.writeFileSync(f, 'id "ana"\nextra "x"\n');
  const before = tree(d), fmt = fs.readFileSync(path.join(d, 'format.json'), 'utf8');
  const o = { steps: [DROP], latest: 6 };
  assert.equal(migratable(d, o), false, 'not migratable unattended');
  assert.equal(needsManualMigration(d, o), true);
  assert.equal(await migrateIfOlder(d, o), null);
  assert.deepEqual(tree(d), before);
  assert.equal(fs.readFileSync(f, 'utf8'), 'id "ana"\nextra "x"\n');
  assert.equal(fs.readFileSync(path.join(d, 'format.json'), 'utf8'), fmt);
});

test('a chain that holds a dropsData step anywhere is refused as a whole; a chain without one is still migrated', async () => {
  const d = graph(4);
  const mid: MigrationStep = { from: 4, to: 5, id: 'noop', summary: 'nothing', select: () => false, transform: (_r, t) => t };
  assert.equal(needsManualMigration(d, { steps: [mid, DROP], latest: 6 }), true);
  assert.equal(needsManualMigration(d, { steps: [mid, KEEP], latest: 6 }), false);
  assert.equal(migratable(d, { steps: [mid, KEEP], latest: 6 }), true);
  assert.equal(needsManualMigration(graph(5), { steps: [mid, DROP], latest: 5 }), false, 'a graph already at the latest needs nothing');
  assert.equal(needsManualMigration(graph(null), { steps: [DROP], latest: 6 }), false);
});
