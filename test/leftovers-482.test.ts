// The leftovers fixed in 4.8.2: the lock's stat on Windows, Azure DevOps repository ids, what `plan` calls access denied, marks written under other settings,
// observation caches of any size and setting names that differ only in case.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { adoSource } from '../lib/sources/ado/index.ts';
import { repoIdOf } from '../lib/sources/ado/map.ts';
import { AzError } from '../lib/fetch/az.ts';
import { settingsMarks, watermarkStore } from '../lib/sources/state.ts';
import { buildIndex, openIndex, sourceFingerprint } from '../src/db.ts';
import { newestObservations } from '../lib/status-derive.ts';
import { readCacheRows } from '../lib/jsonl.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { find } from '../lib/history/query-find.ts';
import { settingTwins, edgesAt } from '../lib/history/query-core.ts';
import { ASOF, ORG, PROJECT, adoWorld, ctxFor } from './helpers/ado-world.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-482-')); dirs.push(d); return d; };
const refused = (code: string) => Object.assign(new Error(code), { code });

// ---------- 1: the stat of the lock file on Windows ----------
const DEAD = 2 ** 22 + 12345;
const oldLock = (): string => {
  const p = path.join(tmp(), 'lock');
  fs.writeFileSync(p, JSON.stringify({ pid: DEAD, token: 'dead' }));
  fs.utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  return p;
};
/** A stat that refuses the calls named in `at` (1 is the first) with `code`. */
const statRefusing = (code: string, at: (n: number) => boolean, calls = { n: 0 }): typeof fs.lstatSync => ((p: string) => { if (at(++calls.n)) throw refused(code); return fs.lstatSync(p); }) as typeof fs.lstatSync;

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`on Windows a ${code} from the stat of a lock is contention: retried by the caller and under the steal guard`, () => {
    for (const at of [(n: number) => n === 1, (n: number) => n === 2]) { // the first stat is the caller's, the second the one under the guard
      const p = oldLock();
      const held = acquireLock(p, { retries: 5, waitMs: 1, staleMs: 10, platform: 'win32', lstat: statRefusing(code, at) });
      assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).pid, process.pid);
      held[Symbol.dispose]();
      assert.deepEqual(fs.readdirSync(path.dirname(p)), []);
    }
  });
}

test('a stat refusal that never clears is thrown as itself, and other platforms throw it at once', () => {
  for (const at of [(_n: number) => true, (n: number) => n % 2 === 0]) {
    const calls = { n: 0 };
    assert.throws(() => acquireLock(oldLock(), { retries: 3, waitMs: 1, staleMs: 10, platform: 'win32', lstat: statRefusing('EPERM', at, calls) }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
    assert.ok(calls.n >= 4);
  }
  const calls = { n: 0 };
  assert.throws(() => acquireLock(oldLock(), { retries: 3, waitMs: 1, platform: 'linux', lstat: statRefusing('EPERM', () => true, calls) }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.equal(calls.n, 1);
});

// ---------- 2: one repository, one row ----------
test('an Azure DevOps repository id is lower case, as the id read off a clone', () => {
  assert.equal(repoIdOf('Acme', 'Platform', 'Acme-API'), 'azure-devops/acme/platform/acme-api');
});

test('rows written under the capitalised spelling are marked gone, and the pull requests are read whole to replace them', async () => {
  const w = adoWorld(), sink = memorySink(), ORG2 = ORG.toUpperCase();
  const get = ((url: string, ...rest: unknown[]) => (w.get as (u: string, ...r: unknown[]) => unknown)(url.replace(`/${ORG2}/`, `/${ORG}/`), ...rest)) as typeof w.get;
  const src = adoSource({ org: ORG2, get, watermark: () => ASOF });
  const live = sink.existingIds.bind(sink);
  sink.existingIds = async (kind, prefix, lane) => (await live(kind, prefix, lane)).filter((id) => !sink.gone(kind).includes(id)); // as the real sink: live rows only
  const oldRepo = `azure-devops/${ORG2}/${PROJECT}/acme-api`;
  const seed = (kind: string, id: string) => sink.put(kind, [{ v: 1, kind, id, src: { system: 'azure-devops' } }], { seen: ASOF, source: 'ado', unit: 'seed', complete: false });
  await seed('repo', oldRepo);
  await seed('pull_request', `${oldRepo}#99999`);
  await seed('edge', `references|${oldRepo}#99999|jira:X-1`);
  await src.plan(ctxFor());
  const project = await src.load({ id: `project:${PROJECT}`, label: 'p' }, sink, ctxFor());
  assert.equal(project.complete, true);
  assert.ok(sink.gone('repo').includes(oldRepo));
  const prs = await src.load({ id: `prs:${PROJECT}/acme-api`, label: 'r' }, sink, ctxFor());
  assert.equal((prs as { mode?: string }).mode, 'full', 'a stored watermark is not used while old rows are live');
  assert.deepEqual(sink.gone('pull_request'), [`${oldRepo}#99999`]);
  assert.deepEqual(sink.gone('edge'), [`references|${oldRepo}#99999|jira:X-1`]);
  const again = await src.load({ id: `prs:${PROJECT}/acme-api`, label: 'r' }, sink, ctxFor());
  assert.equal((again as { mode?: string }).mode, 'delta', 'once they are gone the watermark counts again');
});

// ---------- 3: what plan calls access denied ----------
test('plan says a network or server failure as itself, and only a refusal as access denied', async () => {
  const planWith = (e: Error) => adoSource({ org: 'o', get: (async () => { throw e; }) as never }).plan(ctxFor());
  await assert.rejects(planWith(new AzError('network', 'down')), /the project list: network: down/);
  await assert.rejects(planWith(new AzError('http', 'server error', 500)), /the project list: http 500/);
  await assert.rejects(planWith(new Error('odd')), /the project list: unexpected error: odd/);
  for (const e of [new AzError('auth', 'no', 401), new AzError('forbidden', 'no', 403), new AzError('not_found', 'no', 404)]) assert.deepEqual((await planWith(e)).map((u) => u.id), ['denied:o']);
});

// ---------- 5: marks and settings ----------
test('a mark written under other settings is not answered; one without a stamp is adopted unless strict', () => {
  const base = watermarkStore({ v: 1, marks: { 'jira:a:p': 'then' } }, { full: false });
  assert.equal(settingsMarks(base, 'jira:', ['one']).peek('jira:a:p'), 'then', 'a mark from before the stamps is adopted');
  assert.equal(settingsMarks(base, 'jira:', ['two']).get('jira:a:p'), undefined);
  assert.equal(settingsMarks(base, 'jira:', ['one']).get('jira:a:p'), 'then');
  const two = settingsMarks(base, 'jira:', ['two']);
  two.set('jira:a:p', 'now');
  assert.equal(two.get('jira:a:p'), 'now');
  assert.equal(two.hit('jira:a:p'), true);
  assert.ok(two.changed());
  const docs = watermarkStore({ v: 1, marks: { 'docs:r': 'abc', 'docs-clone:r': 'dir' } }, { full: false }), strict = settingsMarks(docs, 'docs:', [1], { strict: true });
  assert.equal(strict.get('docs:r'), undefined);
  assert.equal(strict.get('docs-clone:r'), 'dir', 'only the keys of the prefix are stamped');
  assert.equal(strict.get('docs:absent'), undefined);
});

// ---------- 6: a cache of any size ----------
test('the index build, its fingerprint and the status readers take an observation cache over 64 MiB', () => {
  const dir = tmp();
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  fs.mkdirSync(path.join(dir, 'cache'));
  const file = path.join(dir, 'cache', 'jira.jsonl'), blank = `${' '.repeat(1_000_000)}\n`;
  const row = (xid: string, status: string): string => `${JSON.stringify({ sys: 'jira:acme', xid, type: 'x-jira.issue', fields: { status }, links: [], fp: '0'.repeat(16), seen: '2026-01-01' })}\n`;
  fs.writeFileSync(file, `﻿${row('A-1', 'Done')}`);
  for (let i = 0; i < 68; i++) fs.appendFileSync(file, blank);
  fs.appendFileSync(file, row('A-2', 'Open'));
  assert.equal(readCacheRows(file).length, 2);
  assert.equal(readCacheRows(path.join(dir, 'cache', 'none.jsonl')).length, 0);
  assert.equal(newestObservations(dir, []).size, 2);
  const built = buildIndex({ dir });
  assert.equal(built.counts.obs, 2);
  const before = sourceFingerprint(dir);
  fs.appendFileSync(file, row('A-3', 'Open'));
  assert.notEqual(sourceFingerprint(dir), before, 'a change past 64 MiB changes the fingerprint');
  assert.equal(buildIndex({ dir }).counts.obs, 3);
});

// ---------- 7: setting names that differ only in case ----------
test('spellings of one setting that .NET reads are one: a hit, and one set of edges; elsewhere they stay two', () => {
  const dir = tmp();
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  type R = Record<string, unknown>;
  const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
  const setting = (name: string): R => draft('setting', { id: `setting:${name}`, name });
  const edge = (type: string, repo: string, name: string, ref: string): R => draft('edge', { id: `${type}|${repo}|setting:${name}`, type, from: repo, to: `setting:${name}`, confidence: 'deterministic', evidence: [{ kind: 'file', ref }], confidence_history: [] });
  writeHistoryRows(dir, 'setting', ['Smtp:Host', 'SMTP:Host', 'api_url', 'API_URL'].map(setting) as never, { seen: SEEN });
  writeHistoryRows(dir, 'edge', [
    edge('declares', 'github/acme/a', 'Smtp:Host', 'src/appsettings.Development.json'), edge('reads', 'github/acme/b', 'SMTP:Host', 'run.sh.txt'),
    edge('reads', 'github/acme/c', 'api_url', 'src/a.ts'), edge('reads', 'github/acme/d', 'API_URL', 'main.go'),
  ] as never, { seen: SEEN });
  buildIndex({ dir });
  using db = openIndex(path.join(dir, 'plangraph.sqlite'));
  assert.deepEqual(settingTwins(db, 'setting:Smtp:Host'), ['setting:SMTP:Host', 'setting:Smtp:Host']);
  assert.deepEqual(settingTwins(db, 'setting:smtp:host'), ['setting:SMTP:Host', 'setting:Smtp:Host']);
  assert.deepEqual(settingTwins(db, 'setting:api_url'), ['setting:api_url']);
  assert.deepEqual(settingTwins(db, 'setting:none'), ['setting:none']);
  assert.deepEqual(edgesAt(db, 'to', 'setting:SMTP:Host', undefined, 10).map((e) => e.from), ['github/acme/a', 'github/acme/b']);
  assert.deepEqual(edgesAt(db, 'to', 'setting:api_url', undefined, 10).map((e) => e.from), ['github/acme/c']);
  const hits = find(db, 'smtp:host').hits.filter((h) => h.kind === 'setting');
  assert.deepEqual(hits.map((h) => [h.id, h.also]), [['setting:SMTP:Host', ['setting:Smtp:Host']]]);
  assert.equal(find(db, 'api_url').hits.filter((h) => h.kind === 'setting').length, 2);
});
