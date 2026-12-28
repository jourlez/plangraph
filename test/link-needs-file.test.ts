// record link needs --from FILE [--dry-run]: many plan links added or removed by one command and one index update; nothing is written when one entry is wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { openStore, readStoreAt } from '../lib/planstore.ts';
import { EntityStore } from '../lib/store2/entitystore.ts';

const W = () => makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, owner: 'Ana', sprint: 1 }, { key: 'sp:w/2', sp: 2, owner: 'Ana', sprint: 2 }, { key: 'sp:w/3', sp: 1, owner: 'Ana', sprint: 3 }, { key: 'sp:w/4', sp: 1, owner: 'Ana', sprint: 1 }] });
const links = (root: string, rows: unknown): string => { const f = path.join(root, 'links.json'); fs.writeFileSync(f, JSON.stringify(rows)); return f; };
const edges = (dir: string): string[] => readStoreAt(dir).readKind('edge', { defaults: false }).map((e) => `${String(e.consumer)}>${String(e.producer)}:${String(e.kind)}:${String(e.note ?? '')}:${String(e.lag ?? '')}`).sort();

test('every link of the file is recorded by one command, with its reason and its gap, and the index answers at once', async () => {
  const w = await W();
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1', why: 'the export reads its table' }, { consumer: 'sp:w/3', producer: 'sp:w/2', lag: 2 }])]);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /links file: 2 entries: 2 to add, 0 to remove, 0 lag changes, 0 already recorded; written/);
  assert.deepEqual(edges(w.dir), ['sp:w/2>sp:w/1:manual:the export reads its table:', 'sp:w/3>sp:w/2:manual:added by hand:2']);
  assert.match(await w.text(['ticket', 'sp:w/2']), /needs \(1\): sp:w\/1/, 'no maintain build was needed');
});

test('a file may remove links, change a gap and repeat a link that is already there', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1' }, { consumer: 'sp:w/3', producer: 'sp:w/2' }, { consumer: 'sp:w/3', producer: 'sp:w/4' }])]);
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1', remove: true }, { consumer: 'sp:w/3', producer: 'sp:w/2', lag: 3 }, { consumer: 'sp:w/3', producer: 'sp:w/4' }])]);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /3 entries: 0 to add, 1 to remove, 1 lag change, 1 already recorded; written/);
  assert.deepEqual(edges(w.dir), ['sp:w/3>sp:w/2:manual:added by hand:3', 'sp:w/3>sp:w/4:manual:added by hand:']);
  const t = readStoreAt(w.dir).readKind('ticket', { defaults: false }).find((x) => x.key === 'sp:w/2') as { unlinked?: string[] };
  assert.deepEqual(t.unlinked, ['sp:w/1'], 'the removal is kept on the consumer, as the one-link form does');
  await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1' }])]);
  assert.equal((readStoreAt(w.dir).readKind('ticket', { defaults: false }).find((x) => x.key === 'sp:w/2') as { unlinked?: string[] }).unlinked, undefined, 'adding it again clears the removal');
});

test('one wrong entry: nothing is written and every wrong entry is listed with its reason', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1']);
  const before = edges(w.dir);
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [
    { consumer: 'sp:w/3', producer: 'sp:w/2' }, // fine
    { consumer: 'sp:w/3', producer: 'sp:w/9' }, { consumer: 'sp:w/3', producer: 'sp:w/3' }, { consumer: 'sp:w/3', producer: 'sp:w/2' }, 'text',
    { consumer: 'sp:w/4', producer: 'sp:w/1', reason: 'x' }, { consumer: 'sp:w/4', producer: 'sp:w/1', lag: 0 }, { consumer: 'sp:w/4', producer: 'sp:w/3', remove: true },
    { consumer: 'sp:w/1', producer: 'sp:w/3' }, // sp:w/3 needs sp:w/2 needs sp:w/1: a loop
    { consumer: 'sp:w/4', producer: 'sp:w/2', remove: true, why: 'x' }, { consumer: 7, producer: 'sp:w/1' },
  ])]);
  assert.equal(r.code, 2);
  const out = r.out.join('\n');
  for (const want of [/entry 2: no such ticket: sp:w\/9/, /entry 3: sp:w\/3 cannot need itself/, /entry 4: sp:w\/3 needs sp:w\/2 is listed twice/, /entry 5: not an object/, /entry 6: unknown field reason/, /entry 7: lag is a whole number/, /entry 8: no link to remove/,
    /entry 9: sp:w\/1 needs sp:w\/3 would close a loop/, /entry 10: an entry that removes a link takes no why and no lag/, /entry 11: consumer and producer must be ticket keys/]) assert.match(out, want);
  assert.doesNotMatch(out, /entry 1:/);
  assert.match(r.err.join('\n'), /10 of 11 entries are wrong; nothing was written/);
  assert.deepEqual(edges(w.dir), before);
});

test('--dry-run writes nothing and names the ordering rule a new link breaks in the current schedule; the write names it too', async () => {
  const w = await W();
  const f = links(w.root, [{ consumer: 'sp:w/1', producer: 'sp:w/3' }]); // sp:w/1 is in sprint 1, sp:w/3 in sprint 3
  const dry = await w.run(['record', 'link', 'needs', '--from', f, '--dry-run']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.match(dry.out.join('\n'), /breaks: HANDOFF sp:w\/1: /);
  assert.match(dry.out.join('\n'), /1 to add, 0 to remove, 0 lag changes, 0 already recorded; 1 ordering rule broken in the current schedule; dry run, nothing written/);
  assert.deepEqual(edges(w.dir), []);
  const real = await w.run(['record', 'link', 'needs', '--from', f]);
  assert.equal(real.code, 0);
  assert.match(real.out.join('\n'), /written; 1 ordering rule broken in the current schedule: run plangraph check/);
  assert.equal((await w.run(['check'])).code, 1, 'check then fails on the handoff');
});

test('the file form takes no other argument, --dry-run belongs to it, and a file that is not a JSON array is refused', async () => {
  const w = await W(), f = links(w.root, []);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--from', f])).code, 2);
  assert.equal((await w.run(['record', 'link', 'needs', '--from', f, '--remove'])).code, 2);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--dry-run'])).code, 2);
  assert.equal((await w.run(['record', 'link', 'needs', '--from', links(w.root, { consumer: 'sp:w/2' })])).code, 2);
  fs.writeFileSync(f, 'not json');
  assert.equal((await w.run(['record', 'link', 'needs', '--from', f])).code, 2);
  const empty = await w.run(['record', 'link', 'needs', '--from', links(w.root, [])]);
  assert.equal(empty.code, 0);
  assert.match(empty.out.join('\n'), /0 entries: 0 to add/);
});

test('a producer that is Done only in the tracker breaks no ordering rule, as plangraph check says', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3, sprint: 1 }, { key: 'sp:w/3', sp: 1, sprint: 3, tracker: { xid: 'W-3', status: 'Done' } }] });
  const f = links(w.root, [{ consumer: 'sp:w/1', producer: 'sp:w/3' }]);
  const dry = await w.run(['record', 'link', 'needs', '--from', f, '--dry-run']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.doesNotMatch(dry.out.join('\n'), /breaks:/);
  assert.match(dry.out.join('\n'), /0 ordering rules broken/);
  assert.equal((await w.run(['record', 'link', 'needs', '--from', f])).code, 0);
  assert.doesNotMatch(await w.text(['check']), /HANDOFF/);
  const t = readStoreAt(w.dir).readKind('ticket', { defaults: false }).find((x) => x.key === 'sp:w/3') as Record<string, unknown>;
  assert.equal(t.jira_status, undefined, 'the derived status is never written');
});

test('a link added by another process between the read and the write of a links file is kept', async (t) => {
  const w = await W();
  const real = EntityStore.prototype.readKind;
  let added = false;
  t.mock.method(EntityStore.prototype, 'readKind', function (this: EntityStore, ...a: Parameters<EntityStore['readKind']>) {
    if (a[0] === 'schedule' && !added) { added = true; openStore({ dir: w.dir, root: w.root }).addRows('edge', [{ consumer: 'sp:w/4', producer: 'sp:w/1', kind: 'manual', note: 'other process' }]); } // read after the edges, before the write
    return real.apply(this, a);
  });
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1' }])]);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(added);
  assert.deepEqual(edges(w.dir), ['sp:w/2>sp:w/1:manual:added by hand:', 'sp:w/4>sp:w/1:manual:other process:']);
});

test('restating a link that is there and also marked as removed clears the mark, as the one-link form does', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1']);
  const store = openStore({ dir: w.dir, root: w.root });
  store.writeKind('ticket', store.readValidated('ticket', {}).map((t) => (t.key === 'sp:w/2' ? { ...t, unlinked: ['sp:w/1'] } : t)));
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1' }])]);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /0 to add, 0 to remove, 0 lag changes, 1 already recorded; written/);
  assert.equal((readStoreAt(w.dir).readKind('ticket', { defaults: false }).find((x) => x.key === 'sp:w/2') as { unlinked?: string[] }).unlinked, undefined);
});

test('a file that changes nothing says so and reports written false: every link already recorded, or no entry', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1']);
  for (const [rows, head] of [[[{ consumer: 'sp:w/2', producer: 'sp:w/1' }], '1 entries: 0 to add, 0 to remove, 0 lag changes, 1 already recorded'], [[], '0 entries: 0 to add, 0 to remove, 0 lag changes, 0 already recorded']] as const) {
    const f = links(w.root, rows), r = await w.run(['record', 'link', 'needs', '--from', f]);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(r.out.join('\n'), `links file: ${head}; nothing to write`);
    const j = await w.run(['record', 'link', 'needs', '--from', f, '--json']);
    assert.match(j.out.join('\n'), /"written": ?false/);
  }
});

test('restating a link of a loop the plan already holds is not refused', async () => {
  const w = await W();
  openStore({ dir: w.dir, root: w.root }).addRows('edge', [{ consumer: 'sp:w/1', producer: 'sp:w/2', kind: 'manual', note: 'a' }, { consumer: 'sp:w/2', producer: 'sp:w/1', kind: 'manual', note: 'b' }]);
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/1', producer: 'sp:w/2' }, { consumer: 'sp:w/2', producer: 'sp:w/1', lag: 2 }])]);
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.deepEqual(edges(w.dir), ['sp:w/1>sp:w/2:manual:a:', 'sp:w/2>sp:w/1:manual:b:2']);
});

test('the reason of a link that is already there is kept, also when its gap changes', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--why', 'first reason']);
  await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1', why: 'second reason' }])]);
  assert.deepEqual(edges(w.dir), ['sp:w/2>sp:w/1:manual:first reason:']);
  await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1', why: 'third reason', lag: 2 }])]);
  assert.deepEqual(edges(w.dir), ['sp:w/2>sp:w/1:manual:first reason:2']);
});

test('a file of more than 5000 entries is refused', async () => {
  const w = await W();
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, Array.from({ length: 5001 }, () => ({ consumer: 'sp:w/2', producer: 'sp:w/1' })))]);
  assert.equal(r.code, 2);
  assert.match(r.err.join('\n'), /5001 entries, the limit is 5000/);
  assert.deepEqual(edges(w.dir), []);
});

test('a loop made only of new entries is refused at the entry that closes it', async () => {
  const w = await W();
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/2', producer: 'sp:w/1' }, { consumer: 'sp:w/3', producer: 'sp:w/2' }, { consumer: 'sp:w/1', producer: 'sp:w/3' }])]);
  assert.equal(r.code, 2);
  assert.match(r.out.join('\n'), /^entry 3: sp:w\/1 needs sp:w\/3 would close a loop/);
  assert.deepEqual(edges(w.dir), []);
});

test('one file may remove a link and add its reverse', async () => {
  const w = await W();
  await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1']);
  const r = await w.run(['record', 'link', 'needs', '--from', links(w.root, [{ consumer: 'sp:w/1', producer: 'sp:w/2' }, { consumer: 'sp:w/2', producer: 'sp:w/1', remove: true }])]);
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.deepEqual(edges(w.dir), ['sp:w/1>sp:w/2:manual:added by hand:']);
});
