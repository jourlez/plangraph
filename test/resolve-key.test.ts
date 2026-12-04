// resolveKey: one answer for a plan key or a tracker key, over a small in-memory index.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { IndexHandle } from '../src/db.ts';
import { resolveKey } from '../src/commands/resolve-key.ts';

function ctxOf(older = false, extraXref: Array<[string, string]> = []) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE ticket(key TEXT PRIMARY KEY);
    CREATE TABLE schedule(version TEXT, key TEXT, owner TEXT, sprint INTEGER);
    CREATE TABLE xref(type TEXT, id TEXT, sys TEXT, xid TEXT);
    CREATE TABLE obs(sys TEXT, xid TEXT, "type" TEXT, fields TEXT);`);
  for (const k of ['sp:p/1', 'sp:p/2', 'sp:p/3', 'sp:p/4']) db.prepare('INSERT INTO ticket VALUES (?)').run(k);
  db.prepare("INSERT INTO schedule VALUES ('current','sp:p/1','Ana',1)").run();
  db.prepare("INSERT INTO xref VALUES ('ticket','sp:p/3','jira','ABC-3')").run();
  for (const [id, xid] of extraXref) db.prepare("INSERT INTO xref VALUES ('ticket',?,'jira:acme',?)").run(id, xid);
  db.prepare("INSERT INTO obs VALUES ('jira:acme','ABC-9','ticket', NULL)").run();
  const h = new IndexHandle(db); h.older = older;
  return { db: () => h } as never;
}

test('a plan key resolves via plan, placed when a current schedule row exists', () => {
  const c = ctxOf();
  assert.deepEqual(resolveKey(c, 'sp:p/1'), { key: 'sp:p/1', via: 'plan', placed: true, asked: 'sp:p/1', fetched: [], facts: '' });
  assert.deepEqual(resolveKey(c, 'sp:p/2'), { key: 'sp:p/2', via: 'plan', placed: false, asked: 'sp:p/2', fetched: [], facts: '' });
});

test('a tracker key resolves to the plan ticket that tracks it', () => {
  const r = resolveKey(ctxOf(), 'ABC-3');
  assert.deepEqual([r.key, r.via, r.placed, r.asked], ['sp:p/3', 'tracker', false, 'ABC-3']);
});

test('a fetched key with no link names the systems; an unknown key names none', () => {
  assert.deepEqual(resolveKey(ctxOf(), 'ABC-9'), { key: null, via: null, placed: false, asked: 'ABC-9', fetched: ['jira:acme'], facts: '' });
  assert.deepEqual(resolveKey(ctxOf(), 'NOPE-1'), { key: null, via: null, placed: false, asked: 'NOPE-1', fetched: [], facts: '' });
});

test('two xrefs on one key: the lowest plan key wins', () => {
  const r = resolveKey(ctxOf(false, [['sp:p/4', 'DUP-1'], ['sp:p/2', 'DUP-1']]), 'DUP-1');
  assert.deepEqual([r.key, r.via], ['sp:p/2', 'tracker']);
});

test('an older index answers via null without throwing', () => {
  const r = resolveKey(ctxOf(true), 'ABC-3');
  assert.deepEqual([r.key, r.via, r.fetched], [null, null, []]);
});
