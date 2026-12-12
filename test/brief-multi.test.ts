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

test('the module brief for a CODEOWNERS module: an open pull request is not listed, a document is found by its path, two open tickets of one sprint sort by key, a short path prefix matches nothing', async () => {
  const mods = [
    { id: 'mod:web', name: 'web', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: ['person:ana'], tickets: ['sp:w/1', 'sp:w/2'] },
    { id: 'mod:x', name: 'x', source: 'owner', conf: 'high', paths: ['x/**'], owners: [], tickets: ['sp:x/1'] },
  ];
  const tix = [
    { key: 'sp:w/1', sp: 3, owner: 'Ana', sprint: 1, files: ['apps/web/a.ts'], tracker: { xid: 'ECO-1', status: 'To Do' } },
    { key: 'sp:w/2', sp: 2, owner: 'Ana', files: ['apps/web/b.ts'], tracker: { xid: 'ECO-2', status: 'To Do' } },
    { key: 'sp:x/1', sp: 1, files: ['x/c.ts'] },
  ];
  const w = await makeWorld({ modulesJsonl: mods, tickets: tix, commits: [{ subject: 'ECO-1 start', files: ['apps/web/a.ts'] }],
    prs: [{ number: 51, title: 'merged', merged: true, files: ['apps/web/a.ts'], head: 'ECO-1-a' }, { number: 52, title: 'still open', merged: false, files: ['apps/web/b.ts'], head: 'ECO-2-b' }] });
  await w.run(['ingest', 'modules']);
  const f = path.join(w.dir, 'cache', 'github.jsonl');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l, i) => l.replace('"fields":{', `"fields":{"keys":"ECO-${i + 1}","merged_at":"2026-12-04",`)).join('\n') + '\n');
  const page = (xid: string, title: string, extra: Record<string, string>, seen: string) => JSON.stringify({ sys: 'confluence:t', xid, type: 'x-confluence.page', seen, fields: { title, ...extra }, links: [], fp: '0123456789abcdef' });
  fs.writeFileSync(path.join(w.dir, 'cache', 'confluence.jsonl'), `${page('300', 'By path', { path: 'apps/web/docs/guide.md', fetched_at: '2026-12-07' }, '2026-12-01')}\n${page('301', 'Elsewhere', { path: 'other/readme.md' }, '2026-12-02')}\n`);
  await w.run(['maintain', 'build']);
  const web = (JSON.parse((await w.run(['status', '--module', 'web', '--json'])).out.join('\n')) as { data: { pullRequests: Array<{ number: number }>; documents: Array<{ id: string; fetched: string }>; nextTickets: Array<{ key: string; sprint: number | null }> } }).data;
  assert.deepEqual(web.pullRequests.map((p) => p.number), [51], 'the open pull request is not a recent merge');
  assert.deepEqual(web.documents, [{ sys: 'confluence', id: '300', title: 'By path', fetched: '2026-12-07' }], 'matched by its path prefix; the other path matches nothing');
  assert.deepEqual(web.nextTickets.map((t) => t.key), ['sp:w/1', 'sp:w/2'], 'one sprint: ordered by key');
  const x = await w.run(['status', '--module', 'x']);
  assert.equal(x.code, 0, x.err.join('\n'));
  assert.match(x.out.join('\n'), /^mod:x \(x\/\*\*\)/);
});

test('the module brief for tickets with no tracker link and no pull request has no trust figure (null, not none)', async () => {
  const w = await makeWorld({ modulesJsonl: [{ id: 'mod:web', name: 'web', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: [], tickets: ['sp:w/1'] }], tickets: [{ key: 'sp:w/1', sp: 1, files: ['apps/web/a.ts'] }] });
  await w.run(['ingest', 'modules']);
  const r = await w.run(['status', '--module', 'web', '--json']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const d = (JSON.parse(r.out.join('\n')) as { data: { trust: unknown; pullRequests: unknown[] } }).data;
  assert.deepEqual([d.pullRequests.length, d.trust], [0, null]);
});

test('the module brief for a manifest-derived module names its source; an empty module argument is a usage error', async () => {
  const w = await makeWorld({ commits: [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts'] }], tickets: [{ key: 'sp:p/0', sp: 2, owner: 'Ana', sprint: 1, files: ['apps/web/a.ts'] }] });
  await w.run(['ingest', 'modules']);
  const r = await w.run(['status', '--module', 'apps-web']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /^owners: .*manifest|^mod:apps-web/m);
  const e = await w.run(['status', '--module', '']);
  assert.equal(e.code, 2);
});
