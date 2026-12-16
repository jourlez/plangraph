// setup reset wipes the plan content and derived files of the graph directory after confirmation; format.json and config.json stay unless --config.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';

test('without --yes on a non-terminal nothing is removed', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  const r = await run(d, ['setup', 'reset']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /kept .*pass --yes/);
  assert.ok(fs.existsSync(path.join(dir, 'nodes')));
});

test('--yes removes the plan content and derived files and keeps format and config', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  writeHistoryRows(dir, 'person', [{ v: 1, kind: 'person', id: 'person:a', src: { system: 'plangraph' }, display_name: 'A', aliases: [] }], { seen: '2026-12-15T00:00:00.000Z' });
  await run(d, ['maintain', 'build']);
  assert.ok(fs.existsSync(path.join(dir, 'history')));
  const r = await run(d, ['setup', 'reset', '--yes']);
  assert.equal(r.code, 0, out(r));
  for (const gone of ['nodes', 'events', 'runs', 'schedules', 'history', 'meta.jsonl', 'cache']) assert.equal(fs.existsSync(path.join(dir, gone)), false, gone);
  assert.equal(fs.readdirSync(dir).some((n) => n.startsWith('plangraph.sqlite')), false);
  assert.ok(fs.existsSync(path.join(dir, 'format.json')));
  assert.ok(fs.existsSync(path.join(dir, 'config.json')));
});

test('--config also removes config.json; a second reset is a no-op; init works afterwards', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'reset', '--yes', '--config'])).code, 0);
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
  const again = await run(d, ['setup', 'reset', '--yes']);
  assert.equal(again.code, 0, out(again));
  assert.match(out(again), /nothing to remove/);
  const init = await run(d, ['setup', 'init']);
  assert.equal(init.code, 0, out(init));
  assert.equal((await run(d, ['maintain', 'build'])).code, 0); // a reset graph behaves like a fresh one: the index is built first
  assert.equal((await run(d, ['check'])).code, 0);
});
