// lib/modules/evidence.ts: ticket keys in commits with the files they changed; and ingest modules using commits and pull request files as evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitFacts, filesByKey, readCommitFacts } from '../lib/modules/evidence.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import { makeWorld } from './helpers/world.ts';

const RS = '\x1e', US = '\x1f', GS = '\x1d';
const rec = (sha: string, subject: string, body: string, files: string[]): string => `${RS}${sha}${US}2026-12-01T00:00:00+00:00${US}${subject}${US}${body}${GS}\n\n${files.join('\n')}\n`;

test('commitFacts: keys of subject and body, capped; files per commit', () => {
  const log = rec('a'.repeat(40), 'feat(ECO-12): x', '', ['apps/web/a.ts']) + rec('b'.repeat(40), 'fix: no key', '', ['x.ts']) + rec('c'.repeat(40), 'ECO-1 ECO-2 both', 'and ECO-1 again', ['packages/core/b.ts'])
    + rec('d'.repeat(40), 'many', 'A-1 B-2 C-3 D-4 E-5 F-6 G-7', ['y.ts']);
  const f = commitFacts(log);
  assert.deepEqual(f.map((c) => c.keys), [['ECO-12'], [], ['ECO-1', 'ECO-2'], ['A-1', 'B-2', 'C-3', 'D-4', 'E-5']]);
  assert.deepEqual(f[0]?.files, ['apps/web/a.ts']);
  assert.equal(f[0]?.sha, 'a'.repeat(40));
  assert.deepEqual([...filesByKey(f)].find(([k]) => k === 'ECO-12'), ['ECO-12', ['apps/web/a.ts']]);
});

test('filesByKey skips a commit over the file limit; a hostile subject is cut and never throws', () => {
  const big = Array.from({ length: 61 }, (_, i) => `f${i}.ts`);
  const f = commitFacts(rec('a'.repeat(40), 'ECO-9 mass rename', '', big) + rec('b'.repeat(40), `ECO-8 ${'x'.repeat(10000)}\u0000`, '', ['ok.ts']));
  const m = filesByKey(f);
  assert.equal(m.has('ECO-9'), false);
  assert.deepEqual(m.get('ECO-8'), ['ok.ts']);
  assert.ok((f[1]?.subject.length ?? 0) <= 200);
  assert.doesNotMatch(f[1]?.subject ?? '', /\u0000/);
  assert.equal(filesByKey(commitFacts(rec('a'.repeat(40), 'ECO-9 x', '', big)), 100).has('ECO-9'), true);
});

test('readCommitFacts reads a real repository; a folder that is not one gives nothing', () => {
  const r = makeRepo();
  try {
    r.commit({ files: { 'a.txt': '1' }, message: 'plain' });
    r.commit({ files: { 'apps/web/b.ts': '2' }, message: 'ECO-5 add b' });
    const f = readCommitFacts({ root: r.dir });
    assert.equal(f.filter((c) => c.keys.length).length, 1);
    assert.deepEqual(f.find((c) => c.keys.includes('ECO-5'))?.files, ['apps/web/b.ts']);
  } finally { r.cleanup(); }
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-'));
  try { assert.deepEqual(readCommitFacts({ root: plain }), []); } finally { fs.rmSync(plain, { recursive: true, force: true }); }
});

const base = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];

test('ingest modules: a ticket with no declared files lands in the module of the commit that carries its key', async () => {
  const w = await makeWorld({
    commits: [...base, { subject: 'ECO-5 fix core', files: ['packages/core/c.ts'] }],
    tickets: [{ key: 'sp:p/0', tracker: { xid: 'ECO-5', status: 'To Do' } }, { key: 'sp:p/1', tracker: { xid: 'ECO-6', status: 'To Do' } }],
  });
  const r = await w.run(['ingest', 'modules']);
  assert.equal(r.code, 0, r.err.join(' '));
  const links = fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8');
  assert.match(links, /"key":"sp:p\/0","module":"mod:packages-core","conf":"high","why":"commits"/);
  assert.match(links, /"key":"sp:p\/1","module":"","conf":"unknown"/);
});

test('ingest modules: merged pull request files outrank commits and declared files; an open pull request counts for nothing', async () => {
  const w = await makeWorld({
    commits: [...base, { subject: 'ECO-5 fix core', files: ['packages/core/c.ts'] }],
    prs: [{ number: 1, title: 'ECO-5 move', merged: true, files: ['apps/web/a.ts', 'apps/web/d.ts'] }, { number: 2, title: 'ECO-6 later', merged: false, files: ['apps/web/e.ts'] }],
    tickets: [{ key: 'sp:p/0', files: ['packages/core/b.ts'], tracker: { xid: 'ECO-5', status: 'To Do' } }, { key: 'sp:p/1', tracker: { xid: 'ECO-6', status: 'To Do' } }],
  });
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  const links = fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8');
  assert.match(links, /"key":"sp:p\/0","module":"mod:apps-web","conf":"high","why":"PR files"/);
  assert.match(links, /"key":"sp:p\/1","module":"","conf":"unknown"/);
});
