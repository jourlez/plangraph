// plangraph ingest source with several units: --unit is repeatable, the units named load in one run, and one that no source has is reported beside the ones that loaded.
// Git clones on disk are the only source (test/ingest-source-kit.ts).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, idOf, reposOf, space } from './ingest-source-kit.ts';
import type { Json } from './ingest-source-kit.ts';
import './helpers/account-home.ts';

after(cleanup);

test('--unit is repeatable: the repositories named load in one run, the others are not read', async () => {
  const s = await space(3);
  const r = await s.run(['ingest', 'source', 'git', '--unit', idOf(2), '--unit', idOf(0), '--unit', idOf(2), '--json']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual((r.data.sources as Json[]).map((x) => [x.source, x.units.map((u: Json) => u.id)]), [['git', [idOf(0), idOf(2)]]]);
  assert.deepEqual(r.data.missing_units, []);
  assert.deepEqual(reposOf(s), [idOf(0), idOf(2)]);
  assert.equal(s.live('source_run').length, 1, 'one run, one row in the run log');
  assert.deepEqual(s.live('person').map((p) => p.display_name).sort(), ['Ana Torres', 'Cy Lindqvist', 'Test Author']);
  assert.equal(s.calls.some((c) => path.basename(c.dir) === 'repo-1' && c.args[0] !== 'config'), false, 'the clone that was not named is asked its name and nothing else');
  assert.deepEqual(Object.keys(s.marks()).filter((k) => k.startsWith('git:')).sort(), [`git:${idOf(0)}`, `git:${idOf(2)}`]);
});

test('a later run for repositories already seen starts git only in their clones', async () => {
  const s = await space(4);
  assert.equal((await s.run(['ingest', 'source', 'git'])).code, 0);
  s.calls.length = 0;
  const r = await s.run(['ingest', 'source', 'git', '--unit', idOf(1), '--unit', idOf(3), '--json']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual((r.data.sources as Json[])[0]?.units.map((u: Json) => u.id), [idOf(1), idOf(3)]);
  assert.deepEqual([...new Set(s.calls.map((c) => path.basename(c.dir)))].sort(), ['repo-1', 'repo-3']);
  s.calls.length = 0;
  const dry = await s.run(['ingest', 'source', 'git', '--unit', idOf(2), '--dry-run', '--json']);
  assert.deepEqual(dry.data.planned, [{ source: 'git', units: [idOf(2)] }]);
  assert.deepEqual([...new Set(s.calls.map((c) => path.basename(c.dir)))], ['repo-2']);
});

test('a unit that is not there beside one that is: the one found loads, the other is named, and the run exits 1; none found is still a usage error that writes nothing', async () => {
  const s = await space(2);
  const r = await s.run(['ingest', 'source', 'git', '--unit', idOf(1), '--unit', 'local/nope']);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes('no unit local/nope in git: run with --dry-run to list the units'), r.out.join('\n'));
  assert.deepEqual(reposOf(s), [idOf(1)]);
  const j = await s.run(['ingest', 'source', 'git', '--unit', idOf(1), '--unit', 'local/nope', '--json']);
  assert.deepEqual(j.data.missing_units, ['local/nope']);
  const none = await s.run(['ingest', 'source', 'git', '--unit', 'local/nope', '--unit', 'local/also']);
  assert.equal(none.code, 2);
  assert.match(none.err.join('\n'), /no unit local\/nope, local\/also in git: run with --dry-run to list the units/);
  assert.equal((await s.run(['ingest', 'source', 'git', '--unit', idOf(0), '--unit', 'bad\tid'])).code, 2);
});

test('without the cache folder a run of one unit keeps the people of the others, and so does the next one', async () => {
  const s = await space(3), names = (): string[] => s.live('person').map((p) => p.display_name).sort(), everyone = ['Ana Torres', 'Ben Okafor', 'Cy Lindqvist', 'Test Author'];
  assert.equal((await s.run(['ingest', 'source', 'git'])).code, 0);
  assert.deepEqual(names(), everyone);
  fs.rmSync(path.join(s.dir, 'cache'), { recursive: true, force: true });
  const r = await s.run(['ingest', 'source', 'git', '--unit', idOf(0)]);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(names(), everyone);
  assert.match(r.out.join('\n'), /plangraph ingest source all --full/);
  assert.equal((await s.run(['ingest', 'source', 'git', '--unit', idOf(1)])).code, 0);
  assert.deepEqual(names(), everyone);
  const full = await s.run(['ingest', 'source', 'all', '--full']);
  assert.equal(full.code, 0, full.err.join('\n'));
  assert.doesNotMatch(full.out.join('\n'), /ingest source all --full/);
  assert.deepEqual(names(), everyone);
});
