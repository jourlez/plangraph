// record archive and record delete at their edges: every refusal with its message, --undo on a node that was never archived, --dry-run of a restore, a replaced reason,
// a link to the node itself (which does not block its delete) and a node that many others link to (the refusal names ten and counts the rest).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { readStoreAt } from '../lib/planstore.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';
const fieldsOf = (d: string, id = 'acme') => readStoreAt(path.join(d, '.plangraph')).readExtNodes().find((n) => n.id === id)?.fields;
async function withNode(): Promise<string> {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme'])).code, 0);
  return d;
}

test('archive refuses a type that is not x-<sys>.<kind>, an empty or line-broken id, a blank reason and a reason that is too long or holds a control character', async () => {
  const d = await withNode();
  for (const bad of ['stakeholder', 'X-client.stakeholder', 'x-client', 'x-client.Stakeholder']) {
    const r = await run(d, ['record', 'archive', bad, 'acme', '--reason', 'x']);
    assert.equal(r.code, 2, bad);
    assert.match(out(r), /TYPE is x-<sys>\.<kind>, lower-case/);
  }
  for (const id of ['', 'a\nb', 'a\u0000b']) {
    const r = await run(d, ['record', 'archive', NODE, id, '--reason', 'x']);
    assert.equal(r.code, 2, JSON.stringify(id));
    assert.match(out(r), /ID is 1 to 200 characters with no control or line-break character/);
  }
  assert.match(out(await run(d, ['record', 'archive', NODE, 'acme', '--reason', '   '])), /give --reason TEXT/);
  for (const reason of ['y'.repeat(2001), 'bad\u0007reason', 'line\nbreak']) {
    const r = await run(d, ['record', 'archive', NODE, 'acme', '--reason', reason]);
    assert.equal(r.code, 2);
    assert.match(out(r), /the reason is longer than 2000 characters or holds a control character/);
  }
  assert.match(out(await run(d, ['record', 'archive', NODE, 'acme', '--undo', '--reason', 'y'.repeat(2001)])), /the reason is longer than 2000/, 'a reason is checked even when it is not needed');
  assert.deepEqual(fieldsOf(d), { name: 'Acme' }, 'no refusal changed the node');
});

test('archive --undo of a node that is not archived changes nothing; --undo --dry-run says what it would restore; an unknown node is refused', async () => {
  const d = await withNode();
  const none = await run(d, ['record', 'archive', NODE, 'acme', '--undo']);
  assert.equal(none.code, 0, out(none));
  assert.match(out(none), /^unchanged x-client\.stakeholder:acme$/m);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
  assert.equal((await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'gone'])).code, 0);
  const dry = await run(d, ['record', 'archive', NODE, 'acme', '--undo', '--dry-run']);
  assert.match(out(dry), /^would restore x-client\.stakeholder:acme$/m);
  assert.equal(typeof fieldsOf(d)?.valid_to, 'string', 'the dry run left the node archived');
  const missing = await run(d, ['record', 'archive', NODE, 'nope', '--undo']);
  assert.equal(missing.code, 2);
  assert.match(out(missing), /unknown extension node x-client\.stakeholder:nope/);
});

test('archiving an archived node with another reason replaces the reason; --dry-run of that says it would archive', async () => {
  const d = await withNode();
  await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'first']);
  const dry = await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'second', '--dry-run']);
  assert.match(out(dry), /^would archive x-client\.stakeholder:acme \d{4}-\d{2}-\d{2}: second$/m);
  assert.equal(fieldsOf(d)?.archived_reason, 'first');
  assert.equal((await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'second'])).code, 0);
  assert.equal(fieldsOf(d)?.archived_reason, 'second');
});

test('delete refuses a type or id that is not valid, before it looks at the store', async () => {
  const d = await withNode();
  const type = await run(d, ['record', 'delete', 'client', 'acme']);
  assert.equal(type.code, 2);
  assert.match(out(type), /TYPE is x-<sys>\.<kind>, lower-case/);
  for (const id of ['', 'a\nb']) {
    const r = await run(d, ['record', 'delete', NODE, id]);
    assert.equal(r.code, 2, JSON.stringify(id));
    assert.match(out(r), /ID is 1 to 200 characters/);
  }
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});

test('a node that links to itself can still be deleted, and its own link goes with it', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'loop', '--set', 'name=Loop', '--link', `relates_to=pg:${NODE}/loop`])).code, 0);
  const r = await run(d, ['record', 'delete', NODE, 'loop']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^deleted x-client\.stakeholder:loop \(\d+ files?\)$/m);
  assert.equal(fieldsOf(d, 'loop'), undefined);
});

test('delete names the first ten rows that link to a node and counts the others', async () => {
  const d = await withNode();
  for (let i = 0; i < 12; i++) assert.equal((await run(d, ['record', 'node', NODE, `n${String(i).padStart(2, '0')}`, '--set', `name=N${i}`, '--link', `relates_to=pg:${NODE}/acme`])).code, 0);
  const r = await run(d, ['record', 'delete', NODE, 'acme']);
  assert.equal(r.code, 2);
  assert.match(out(r), /is still linked from .*, and 2 more: remove those links first, or archive it with plangraph record archive/);
  assert.equal(out(r).match(/x-client\.stakeholder:n\d\d/g)?.length, 10);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});
