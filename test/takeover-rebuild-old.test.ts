// An older graph is migrated, never rebuilt: format 3 is converted in place by `plangraph maintain migrate` and keeps every file (a command that meets it says so and does nothing, since the 5 to 6 step removes stored data). Only a format
// below the oldest migratable one (2 and 1) is refused by other commands and rebuilt from its sources by setup takeover.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, made } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';
import { TOOL_VERSION } from '../lib/version.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const text = (r: { out: string[] }): string => r.out.join('\n');

/** A format `version` graph directory with one file in a directory a wipe removes (runs/), so a rebuild shows and a migration does not. */
const plant = (dir: string, version: number): string => {
  fs.writeFileSync(path.join(dir, 'format.json'), `{"format_version":${version},"min_reader":${version},"storage":"entity"}\n`);
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  const file = path.join(dir, 'runs', 'keep-me.txt');
  fs.writeFileSync(file, 'hand-made content that no document holds\n');
  return file;
};

test('a format 3 graph is not migrated by an ordinary command (the 5 to 6 step removes stored data): the command is refused, nothing is removed, and `maintain migrate` converts it in place', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const sched = plant(dir, 3), before = fs.readFileSync(sched, 'utf8');
  const r = await run(d, ['status']);
  assert.equal(r.code, 2, text(r) + r.err.join('\n'));
  assert.match(r.err.join('\n'), /data format 3 is older than the format 6 this plangraph reads; run plangraph maintain migrate \(it keeps every file\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')).format_version, 3, 'a refused command changes nothing');
  assert.equal(fs.readFileSync(sched, 'utf8'), before, 'the file is byte-identical');
  const m = await run(d, ['maintain', 'migrate', '--backup', path.join(d, 'restore-copy')]); // the graph is not committed in this fixture: a copy of the changed files is the safety net
  assert.equal(m.code, 0, text(m) + m.err.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')), { format_version: 6, min_reader: 6, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  assert.equal(fs.readFileSync(sched, 'utf8'), before, 'migrate kept the file');
  assert.equal((await run(d, ['status'])).code, 0, 'the migrated graph reads');
});

test('takeover does not rebuild or silently migrate a format 3 graph (the 5 to 6 step removes stored data): it refuses and keeps every file; `maintain migrate` is the way', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const sched = plant(dir, 3), before = fs.readFileSync(sched, 'utf8');
  const r = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.notEqual(r.code, 0, text(r) + r.err.join('\n'));
  assert.match(text(r) + r.err.join('\n'), /this graph needs a migration that removes stored data, so takeover will not run it and will not rebuild the graph/);
  assert.doesNotMatch(text(r), /rebuilt the graph from its sources/);
  assert.equal(fs.existsSync(sched), true, 'the file is still there');
  assert.equal(fs.readFileSync(sched, 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')).format_version, 3);
});

test('a format 2 graph is refused by other commands and rebuilt by takeover (no migration path below format 3)', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const sched = plant(dir, 2);
  fs.mkdirSync(path.join(dir, 'nodes', 'ticket'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nodes', 'ticket', 'STALE-1.json'), '{"id":"STALE-1"}\n');
  const refused = await run(d, ['status']);
  assert.equal(refused.code, 2); assert.match(text(refused) + refused.err.join('\n'), /cannot migrate it: rebuild it from its sources with plangraph setup takeover/);
  assert.equal(fs.existsSync(sched), true, 'a refused command removes nothing');
  const r = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(r.code, 0, text(r) + r.err.join('\n'));
  assert.match(text(r), /data format 2 is older than the format 6: rebuilt the graph from its sources/);
  assert.ok(!fs.existsSync(path.join(dir, 'nodes', 'ticket', 'STALE-1.json')), 'the old content is gone');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')).format_version, 6);
  assert.equal((await run(d, ['status'])).code, 0);
});

test('takeover still refuses a graph newer than the tool', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":9,"min_reader":9,"storage":"entity"}\n');
  assert.equal((await run(d, ['setup', 'takeover', '--no-fetch'])).code, 2);
});

test('doctor on an older graph names the real remedy: migrate for format 3, takeover below it, never maintain fmt', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":2,"min_reader":2,"storage":"entity"}\n');
  const two = await run(d, ['setup', 'doctor']), all2 = text(two);
  assert.match(all2, /^data format v2; tool supports v6$/m);
  assert.match(all2, /rebuild it from its sources with plangraph setup takeover/);
  assert.doesNotMatch(all2, /maintain fmt|readable here/);
  assert.equal(two.code, 1);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":3,"min_reader":3,"storage":"entity"}\n');
  const three = await run(d, ['setup', 'doctor']), all3 = text(three);
  assert.match(all3, /^data format v3; tool supports v6$/m);
  assert.match(all3, /run plangraph maintain migrate/);
});
