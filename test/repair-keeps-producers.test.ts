// Moving a consumer leaves what it needs where it is when another ticket can make the room; a lag on one link can be set by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.ts';
import type { World } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const world = (): Promise<World> => makeWorld({
  tickets: [{ key: 'sp:w/1', sp: 6, sprint: 2 }, { key: 'sp:w/2', sp: 6, sprint: 2 }, { key: 'sp:w/3', sp: 6, sprint: 3 }],
  config: { caps: { default: 12 }, first_sprint: 1, end_sprint: 6 },
});
const ok = async (w: World, argv: string[]): Promise<void> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.err.join('\n')}\n${r.out.join('\n')}`); };

test('repair of a consumer moves the unrelated ticket of the full cell, not the producer', async () => {
  const w = await world();
  await ok(w, ['record', 'link', 'needs', 'sp:w/3', 'sp:w/1']);
  await ok(w, ['maintain', 'build']);
  const r = await w.text(['record', 'repair', 'sp:w/3', '--sprint', '2', '--earlier', '--dry-run']);
  assert.match(r, /sp:w\/2/);
  assert.doesNotMatch(r, /sp:w\/1 Ana S2 > /);
});

test('record link needs --lag sets the gap of one link, new or existing', async () => {
  const w = await world();
  const lag = (): unknown => (openStore({ dir: w.dir, root: w.root }).readKind('edge', { defaults: false }) as Array<Record<string, unknown>>).find((e) => e.consumer === 'sp:w/3')?.lag;
  await ok(w, ['record', 'link', 'needs', 'sp:w/3', 'sp:w/1']);
  assert.equal(lag(), undefined);
  await ok(w, ['record', 'link', 'needs', 'sp:w/3', 'sp:w/1', '--lag', '1']);
  assert.equal(lag(), 1);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/3', 'sp:w/1', '--lag', '0.5'])).code, 2);
});
