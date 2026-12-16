// record delete removes an extension node (its file and its own links) and refuses while another row links to it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { readTree } from './helpers/plan-dir.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { storeProblems } from '../lib/store2/check.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';
const extFiles = (d: string): string[] => Object.keys(readTree(path.join(d, '.plangraph'))).filter((k) => k.startsWith('nodes/ext/'));

test('delete removes the node file and leaves a valid store', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  assert.equal(extFiles(d).length, 1);
  const r = await run(d, ['record', 'delete', NODE, 'acme']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^deleted x-client\.stakeholder:acme \(1 file\)$/m);
  assert.equal(extFiles(d).length, 0);
  assert.deepEqual(readStoreAt(path.join(d, '.plangraph')).readExtNodes(), []);
  assert.deepEqual(storeProblems(path.join(d, '.plangraph')).filter((p) => !p.warning), []);
});

test('delete refuses while another node links to it, and --dry-run changes nothing', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  await run(d, ['record', 'node', NODE, 'beta', '--set', 'name=Beta', '--link', `relates_to=pg:${NODE}/acme`]);
  const r = await run(d, ['record', 'delete', NODE, 'acme']);
  assert.equal(r.code, 2, out(r));
  assert.match(out(r), /still linked from/);
  assert.equal(extFiles(d).length, 2);
  const dry = await run(d, ['record', 'delete', NODE, 'beta', '--dry-run']);
  assert.equal(dry.code, 0, out(dry));
  assert.match(out(dry), /^would delete /m);
  assert.equal(extFiles(d).length, 2);
});

test('delete leaves no empty hash folder behind', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  assert.equal((await run(d, ['record', 'delete', NODE, 'acme'])).code, 0);
  assert.deepEqual(fs.readdirSync(path.join(d, '.plangraph', 'nodes', 'ext')), []);
});

test('delete of a missing node is a usage error', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'delete', NODE, 'nope'])).code, 2);
});
