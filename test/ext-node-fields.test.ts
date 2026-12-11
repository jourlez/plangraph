// Extension nodes carry fields: record node writes one file, graph prints the fields (fenced) and the links, the inbound relation is listed,
// a bad kind or field name is refused, and an update keeps the links.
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
const extFiles = (dir: string): string[] => Object.keys(readTree(dir)).filter((k) => k.startsWith('nodes/ext/'));
const NODE = 'x-client.stakeholder';

test('record node writes one file holding the fields and the link', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  const before = readTree(dir);
  const r = await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme', '--set', 'tier=gold', '--link', 'affects=T-1']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^wrote x-client\.stakeholder:acme \(2 fields, 1 link\)$/m);
  const added = Object.keys(readTree(dir)).filter((k) => !(k in before));
  assert.equal(added.length, 1);
  assert.match(added[0] as string, /^nodes\/ext\/[0-9a-f]{2}\/.+~[0-9a-f]{12}\.pg$/);
  const text = readTree(dir)[added[0] as string] as string;
  assert.match(text, /^id "pg:x-client\.stakeholder\/acme"$/m);
  assert.match(text, /^name "Acme"$/m); assert.match(text, /^tier "gold"$/m);
  assert.match(text, /^links \{"rel":"affects","to":"T-1","to_type":"ticket"\}$/m);
  assert.doesNotMatch(text, /^primary false$/m);
  assert.deepEqual(storeProblems(dir).filter((p) => !p.warning), []);
  assert.deepEqual(readStoreAt(dir).readExtNodes(), [{ type: NODE, id: 'acme', fields: { name: 'Acme', tier: 'gold' } }]);
});

test('graph prints the fields fenced and the link; the target lists the inbound relation', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme', '--link', 'affects=T-1'])).code, 0);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  const g = await run(d, ['graph', `pg:${NODE}/acme`]);
  assert.equal(g.code, 0, out(g));
  assert.match(out(g), /<untrusted/);
  assert.match(out(g), /name Acme/);
  assert.match(out(g), /affects T-1 ticket/);
  const back = await run(d, ['graph', 'T-1', '--reverse', '--rel', 'affects']);
  assert.equal(back.code, 0, out(back));
  assert.match(out(back), /acme/);
});

test('a second record node updates the fields and keeps the link and the file', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme', '--link', 'affects=T-1']);
  const r = await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme Corp', '--set', 'risk=low']);
  assert.equal(r.code, 0, out(r));
  assert.equal(extFiles(dir).length, 1);
  assert.deepEqual(readStoreAt(dir).readExtNodes()[0]?.fields, { name: 'Acme Corp', risk: 'low' });
  assert.equal(readStoreAt(dir).readKind('link', { defaults: false }).filter((l) => l.from === 'acme').length, 1);
  const again = await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme Corp']);
  assert.match(out(again), /^unchanged x-client\.stakeholder:acme/m);
});

test('a kind outside x-<sys>.<kind>, a bad field name and a bad link are refused with exit 2 and nothing is written', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  const before = readTree(dir);
  for (const argv of [
    ['record', 'node', 'client', 'acme', '--set', 'name=A'], ['record', 'node', 'x-client', 'acme', '--set', 'name=A'], ['record', 'node', 'X-Client.Stakeholder', 'acme', '--set', 'name=A'],
    ['record', 'node', NODE, 'acme', '--set', 'Name=A'], ['record', 'node', NODE, 'acme', '--set', 'links=A'], ['record', 'node', NODE, 'acme', '--set', 'id=A'], ['record', 'node', NODE, 'acme', '--set', 'affects=A'],
    ['record', 'node', NODE, 'acme', '--set', 'name'], ['record', 'node', NODE, 'acme'],
    ['record', 'node', NODE, 'acme', '--link', 'affects=NOPE-9'], ['record', 'node', NODE, 'acme', '--link', 'needs=T-1'], ['record', 'node', NODE, 'acme', '--link', 'affects'],
  ]) assert.equal((await run(d, argv)).code, 2, argv.join(' '));
  assert.deepEqual(readTree(dir), before);
});

test('a link to another node type is given as a pg: URI', async () => {
  const d = await fixture();
  const r = await run(d, ['record', 'node', NODE, 'acme', '--link', 'relates_to=pg:person/ana']);
  assert.equal(r.code, 0, out(r));
  assert.equal(readStoreAt(path.join(d, '.plangraph')).readKind('link', { defaults: false }).find((l) => l.from === 'acme')?.to_type, 'person');
});

test('values are data: a control character is refused and a long value is refused', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=a\u0007b'])).code, 2);
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', `name=${'x'.repeat(2001)}`])).code, 2);
});
