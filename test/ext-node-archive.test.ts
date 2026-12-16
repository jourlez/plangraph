// record archive marks an extension node archived (valid_to, archived_reason) and --undo restores it exactly; the node and its other fields stay.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { storeProblems } from '../lib/store2/check.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';
const fieldsOf = (d: string) => readStoreAt(path.join(d, '.plangraph')).readExtNodes().find((n) => n.id === 'acme')?.fields;

test('archive sets valid_to and archived_reason; the node stays and the store is valid', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme'])).code, 0);
  const r = await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'client left']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^archived x-client\.stakeholder:acme \d{4}-\d{2}-\d{2}: client left$/m);
  const f = fieldsOf(d);
  assert.match(String(f?.valid_to), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(f?.archived_reason, 'client left');
  assert.equal(f?.name, 'Acme');
  assert.deepEqual(storeProblems(path.join(d, '.plangraph')).filter((p) => !p.warning), []);
});

test('archiving twice is unchanged; --undo restores the node exactly', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x']);
  assert.match(out(await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x'])), /unchanged/);
  const u = await run(d, ['record', 'archive', NODE, 'acme', '--undo']);
  assert.equal(u.code, 0, out(u));
  assert.match(out(u), /^restored x-client\.stakeholder:acme$/m);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});

test('archive of a missing node, a missing reason and --dry-run', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'archive', NODE, 'nope', '--reason', 'x'])).code, 2);
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  assert.equal((await run(d, ['record', 'archive', NODE, 'acme'])).code, 2);
  const dry = await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x', '--dry-run']);
  assert.equal(dry.code, 0, out(dry));
  assert.match(out(dry), /^would archive /m);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});
