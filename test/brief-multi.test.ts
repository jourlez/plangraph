// status --module with several owners, open tickets, merged pull requests and documents: every ordering of the brief (the comparators only run with two or more items).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';

const modules = [{ id: 'mod:web', name: 'web', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: ['person:ana'], tickets: ['sp:w/1', 'sp:w/2', 'sp:w/3', 'sp:w/4'] }];
const tickets = [
  { key: 'sp:w/1', sp: 3, owner: 'Ana', sprint: 1, files: ['apps/web/a.ts'], tracker: { xid: 'ECO-1', status: 'Done' } },
  { key: 'sp:w/2', sp: 5, owner: 'Ana', sprint: 3, files: ['apps/web/b.ts'], tracker: { xid: 'ECO-2', status: 'To Do' } },
  { key: 'sp:w/3', sp: 2, owner: 'Ben', sprint: 2, files: ['apps/web/c.ts'], tracker: { xid: 'ECO-3', status: 'To Do' } },
  { key: 'sp:w/4', sp: 2, owner: 'Ben', sprint: 2, files: ['apps/web/d.ts'], tracker: { xid: 'ECO-4', status: 'To Do' } },
];
const doc = (xid: string, title: string, seen: string) => JSON.stringify({ sys: 'confluence:t', xid, type: 'x-confluence.page', seen, fields: { title, keys: 'ECO-1' }, links: [], fp: '0123456789abcdef' });

test('the module brief orders owners, next tickets, pull requests and documents deterministically', async () => {
  const w = await makeWorld({ modulesJsonl: modules, tickets, commits: [{ subject: 'ECO-1 start', files: ['apps/web/a.ts'] }],
    prs: [{ number: 41, title: 'first', merged: true, files: ['apps/web/a.ts'], head: 'ECO-1-a' }, { number: 42, title: 'second', merged: true, files: ['apps/web/b.ts'], head: 'ECO-2-b' }, { number: 43, title: 'third', merged: true, files: ['apps/web/c.ts'], head: 'ECO-3-c' }] });
  await w.run(['ingest', 'modules']);
  const f = path.join(w.dir, 'cache', 'github.jsonl'), dates = ['2026-12-03', '2026-12-05', '2026-12-05'];
  let n = 0;
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => l.replace('"fields":{', `"fields":{"keys":"ECO-${n + 1}","merged_at":"${dates[n++]}",`)).join('\n') + '\n');
  fs.writeFileSync(path.join(w.dir, 'cache', 'confluence.jsonl'), `${doc('100', 'Old design', '2026-12-01')}\n${doc('200', 'New design', '2026-12-06')}\n${doc('150', 'Same day a', '2026-12-06')}\n`);
  await w.run(['maintain', 'build']);
  const r = await w.run(['status', '--module', 'web', '--json']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const d = (JSON.parse(r.out.join('\n')) as { data: { owners: string[]; nextTickets: Array<{ key: string; sprint: number }>; pullRequests: Array<{ number: number; mergedAt: string }>; documents: Array<{ id: string; fetched: string }> } }).data;
  assert.deepEqual(d.nextTickets, [{ key: 'sp:w/3', sprint: 2 }, { key: 'sp:w/4', sprint: 2 }, { key: 'sp:w/2', sprint: 3 }], 'open leaves by sprint, then key');
  assert.deepEqual(d.pullRequests.map((p) => p.number), [43, 42, 41], 'newest merge first, the higher number first on one day');
  assert.deepEqual(d.documents.map((x) => x.id), ['150', '200', '100'], 'newest fetch first, the smaller id first on one day');
  assert.ok(d.owners.includes('Ana (50% of tickets)'), 'two owners with two tickets each: the name that sorts first leads');
});
